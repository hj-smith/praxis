import { isForeignSpokenLang } from "../core/contracts/language.ts";
import { analyzeAntigravityAudio, DirectAudioError } from "./antigravity-speech.ts";
import { antigravityAvailable } from "./antigravity-config.ts";
import { edgeVoices, synthesizeEdge } from "./edge-tts.ts";
import { ensureManagedSpeechRunning } from "./speech-runtime.ts";
import type { coachRecognizedSpeech, improveTranscript } from "./speech-transcript.ts";

const SPOKEN_TIDY_TIMEOUT_MS = 2_000;

function logSpeechFailure(endpoint: string, stage: string, error: unknown) {
	const reason = error instanceof Error ? error.message : String(error);
	console.warn(`[speech] ${endpoint} ${stage}: ${reason.replace(/[\r\n]+/g, " ").slice(0, 300)}`);
}

/** Upstream path below the speech service root: "tts", "voices/design", "engines/voxcpm2/load", … */
export type SpeechEndpoint = string;

export interface SpeechProxyOptions {
	url?: string;
	fetch?: typeof globalThis.fetch;
	improveTranscript?: typeof improveTranscript;
	coachRecognizedSpeech?: typeof coachRecognizedSpeech;
	localAnalysis?: boolean;
	analyzeDirectAudio?: typeof analyzeAntigravityAudio;
	/** Override the complete upstream request/body deadline, primarily for tests. */
	timeoutMs?: number;
}

function speechFailure(error: unknown): Response {
	const reason = error instanceof Error ? error.message : String(error);
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined;
	return Response.json({ error: cause ? `${reason}: ${cause}` : reason, code: "speech_unavailable" },
		{ status: 503, headers: { "Cache-Control": "no-store" } });
}

async function edgePlayback(input: Parameters<typeof synthesizeEdge>[0]): Promise<Response> {
	const { audio, contentType } = await synthesizeEdge(input);
	return new Response(audio, { headers: { "Content-Type": contentType, "X-Engine": "edge", "Cache-Control": "no-store" } });
}

/** HTTP-facing service; routes own transport and this module owns the upstream boundary. */
export function createSpeechProxy(options: SpeechProxyOptions = {}) {
	return async function speechProxy(request: Request, endpoint: SpeechEndpoint): Promise<Response> {
		const controller = new AbortController();
		let recognisedResponse: Response | undefined;
		const timeoutMs = options.timeoutMs ?? (endpoint === "health" || endpoint === "voices" ? 5_000 : 300_000);
		let timer: ReturnType<typeof setTimeout>;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`Speech request timed out after ${timeoutMs} ms`));
				controller.abort();
			}, timeoutMs);
		});

		const forward = async () => {
			const headers = new Headers();
			const contentType = request.headers.get("content-type");
			if (contentType) headers.set("Content-Type", contentType);
			const method = endpoint === "health" || endpoint === "voices" ? "GET" : request.method === "DELETE" ? "DELETE" : "POST";
			let body: BodyInit | undefined;
			let tts: (Parameters<typeof synthesizeEdge>[0] & { engine?: string }) | undefined;
			let transcriptContext = "", transcriptLang = "", enhance = false, foreignAnalysis = false;
			const localAnalysis = endpoint === "analyze" && (options.localAnalysis ?? process.env.LH_SPEECH_ANALYZE_MODE === "local");
			let coaching: { native: string; expected: string } | undefined;
			const recognition = endpoint === "stt" || endpoint === "analyze";
			const signal = AbortSignal.any([request.signal, controller.signal]);
			const tidy = async (text: string, context: string, lang: string, tidySignal = signal) => {
				const improve = options.improveTranscript ?? (await import("./speech-transcript.ts")).improveTranscript;
				return improve(text, context, lang, { signal: tidySignal });
			};
			if (method === "POST" && endpoint === "stt" && contentType?.includes("application/json")) {
				const input = await request.json().catch(() => null);
				if (typeof input?.text !== "string" || !input.text.trim()) {
					return Response.json({ error: "transcript_required" }, { status: 400 });
				}
				const lang = typeof input.lang === "string" ? input.lang : "";
				const revised = await tidy(input.text, typeof input.context === "string" ? input.context.slice(0, 2000) : "", lang);
				return Response.json(revised, { headers: { "Cache-Control": "no-store" } });
			}
			if (method === "POST" && endpoint === "tts") {
				const json = await request.text();
				try {
					tts = JSON.parse(json);
				} catch {
					// Let the local service report malformed JSON as before.
				}
				if (tts?.engine === "edge" || tts?.voice?.startsWith("edge:")) return edgePlayback(tts);
				body = new TextEncoder().encode(json).buffer;
			} else if (method === "POST" && recognition && contentType?.includes("multipart/form-data")) {
				const form = await request.formData();
				transcriptContext = String(form.get("context") ?? "").slice(0, 2000);
				transcriptLang = String(form.get("lang") ?? "");
				foreignAnalysis = endpoint === "analyze" && isForeignSpokenLang(transcriptLang);
				if (foreignAnalysis) {
					form.delete("initial_prompt");
					form.delete("hotwords");
					form.delete("enhance");
					form.delete("context");
					const direct = localAnalysis ? undefined : options.analyzeDirectAudio ?? (antigravityAvailable() ? analyzeAntigravityAudio : undefined);
					if (direct) {
						const audio = form.get("audio");
						const headers = { "Cache-Control": "no-store" };
						if (!(audio instanceof File) || !audio.size) {
							return Response.json({ error: "Recording required", code: "direct_audio_failed" }, { status: 400, headers });
						}
						const expected = String(form.get("expected") ?? form.get("text") ?? "").trim() || undefined;
						const native = String(form.get("native") ?? "").trim() || undefined;
						try {
							const { verbatimTranscript, model, observations, chineseTerms, recast } =
								await direct({ audio, lang: transcriptLang, native, expected, signal });
							return Response.json({
								scoringMode: "direct-audio", engine: "antigravity:" + model,
								reference: expected ? "expected" : "transcript", transcript: verbatimTranscript,
								rawText: verbatimTranscript, postprocessed: false, lang: transcriptLang, words: [],
								pronunciation: null, observations, chineseTerms, recast, notes: [],
							}, { headers });
						} catch (error) {
							logSpeechFailure(endpoint, "direct audio", error);
							return Response.json({
								error: error instanceof Error ? error.message : String(error),
								code: error instanceof DirectAudioError ? error.code : "direct_audio_failed",
							}, { status: 503, headers });
						}
					}
				}
				if (localAnalysis) {
					coaching = { native: String(form.get("native") ?? ""), expected: String(form.get("expected") ?? form.get("text") ?? "") };
					if (coaching.expected && !form.has("text")) form.set("text", coaching.expected);
					if (/^(zh|en|ja|ko|yue)(?:[-_]|$)/i.test(transcriptLang) && !form.has("engine") && !new URL(request.url).searchParams.has("engine")) {
						form.set("engine", "sensevoice");
					}
				}
				if (endpoint === "stt" && /^zh(?:[-_]|$)/i.test(transcriptLang)
					&& !form.has("engine") && !new URL(request.url).searchParams.has("engine")) {
					form.set("engine", "sensevoice");
				}
				enhance = !foreignAnalysis && form.get("enhance") === "true";
				if (enhance) {
					const { speechTerms } = await import("./speech-transcript.ts");
					const terms = speechTerms(transcriptContext);
					form.set("initial_prompt", terms);
					form.set("hotwords", terms);
					form.set("vad_filter", "true");
				}
				body = form;
				headers.delete("Content-Type");
			} else body = method === "POST" ? await request.arrayBuffer() : undefined;
			if (!options.url && !options.fetch && (endpoint === "health" || endpoint === "stt" || endpoint === "analyze")) {
				if (endpoint === "health" && cachedHealthResponse && Date.now() - cachedHealthResponse.at < HEALTH_RESPONSE_TTL_MS) {
					return new Response(cachedHealthResponse.body, {
						status: cachedHealthResponse.status,
						headers: { "Content-Type": cachedHealthResponse.contentType, "Cache-Control": "no-store" },
					});
				}
				await ensureManagedSpeechRunning();
			}
			const base = options.url ?? process.env.LH_SPEECH_URL ?? "http://127.0.0.1:8765";
			const url = new URL(`${base.replace(/\/$/, "")}/${endpoint}`);
			url.search = new URL(request.url).search;
			if (foreignAnalysis) {
				for (const hint of ["initial_prompt", "hotwords", "enhance", "context"]) url.searchParams.delete(hint);
			}
			let upstream: Response;
			try {
				upstream = await (options.fetch ?? globalThis.fetch)(url, { method, headers, body, cache: "no-store", signal });
			} catch (error) {
				// Only a network failure before the local service responds can switch engines.
				if (signal.aborted || !(error instanceof TypeError)) throw error;
				if (endpoint === "voices") {
					return Response.json(edgeVoices(), { headers: { "Cache-Control": "no-store" } });
				}
				if (tts && (!tts.engine || tts.engine === "auto")) {
					return edgePlayback({ text: tts.text, lang: tts.lang, speed: tts.speed });
				}
				throw error;
			}
			const responseHeaders = new Headers({ "Cache-Control": "no-store" });
			for (const name of ["Content-Type", "Content-Disposition", "X-Engine", "X-Cache"]) {
				const value = upstream.headers.get(name);
				if (value) responseHeaders.set(name, value);
			}
			// Read inside the deadline: the body can stall even after the headers arrive.
			if (endpoint === "voices" && upstream.status === 200) {
				const voices = await upstream.json() as unknown[];
				return Response.json([...voices, ...edgeVoices()], { status: upstream.status, headers: responseHeaders });
			}
			const bytes = await upstream.arrayBuffer();
			if (endpoint === "health" && upstream.ok && !options.url && !options.fetch) {
				cachedHealthResponse = {
					status: upstream.status,
					contentType: responseHeaders.get("Content-Type") ?? "application/json",
					body: bytes.slice(0),
					at: Date.now(),
				};
				cachedSpeechHealth = { ok: true, at: Date.now() };
			}
			if (endpoint === "analyze" && !upstream.ok) {
				logSpeechFailure(endpoint, "upstream", `HTTP ${upstream.status} ${new TextDecoder().decode(bytes)}`);
			}
			if (upstream.ok && coaching) {
				const data = JSON.parse(new TextDecoder().decode(bytes)) as { transcript: string; lang?: string };
				recognisedResponse = Response.json({ ...data, rawText: data.transcript }, { headers: responseHeaders });
				if (!data.transcript.trim()) return recognisedResponse;
				try {
					const coach = options.coachRecognizedSpeech ?? (await import("./speech-transcript.ts")).coachRecognizedSpeech;
					const feedback = await coach(data.transcript, transcriptLang || data.lang || "", coaching.native, coaching.expected, signal);
					return Response.json({ ...data, rawText: data.transcript, ...feedback }, { headers: responseHeaders });
				} catch (error) {
					logSpeechFailure(endpoint, "local coaching", error);
					return recognisedResponse;
				}
			}
			if (upstream.ok && enhance && recognition) {
				const data = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
				const key = endpoint === "stt" ? "text" : "transcript";
				const spoken = data[key];
				if (typeof spoken === "string") {
					const reply = (text: string, rawText: string, postprocessed: boolean) => Response.json(
						{ ...data, [key]: text, rawText, postprocessed }, { headers: responseHeaders },
					);
					recognisedResponse = reply(spoken, spoken, false);
					if (!spoken.trim()) return recognisedResponse;
					const lang = typeof data.lang === "string" ? data.lang : transcriptLang;
					const started = performance.now();
					const tidyController = new AbortController();
					let tidyTimer: ReturnType<typeof setTimeout> | undefined;
					try {
						const task = tidy(spoken, transcriptContext, lang, AbortSignal.any([signal, tidyController.signal]));
						const improved = endpoint === "analyze" ? await Promise.race([task, new Promise<never>((_, reject) => {
							tidyTimer = setTimeout(() => {
								reject(new Error(`cleanup timed out after ${SPOKEN_TIDY_TIMEOUT_MS} ms`));
								tidyController.abort();
							}, SPOKEN_TIDY_TIMEOUT_MS);
						})]) : await task;
						return reply(improved.text, improved.rawText, improved.postprocessed);
					} catch (error) {
						logSpeechFailure(endpoint, "cleanup", error);
						return recognisedResponse;
					} finally {
						clearTimeout(tidyTimer);
						if (endpoint === "analyze") console.info(`[speech] analyze cleanupMs=${Math.round(performance.now() - started)}`);
					}
				}
			}
			return new Response([204, 205, 304].includes(upstream.status) ? null : bytes, {
				status: upstream.status,
				headers: responseHeaders,
			});
		};
		try {
			return await Promise.race([forward(), deadline]);
		} catch (error) {
			if (endpoint === "analyze") logSpeechFailure(endpoint, "request", error);
			return recognisedResponse ?? speechFailure(error);
		} finally {
			clearTimeout(timer!);
		}
	};
}

export const proxySpeech = createSpeechProxy();

let cachedSpeechHealth: { ok: boolean; at: number } | undefined;
let speechHealthInflight: Promise<boolean> | undefined;
let cachedHealthResponse: { status: number; contentType: string; body: ArrayBuffer; at: number } | undefined;
const SPEECH_HEALTH_OK_TTL_MS = 60_000;
const SPEECH_HEALTH_ERR_TTL_MS = 5_000;
const HEALTH_RESPONSE_TTL_MS = 30_000;

async function probeLocalSpeechHealth(timeoutMs = 4_000): Promise<boolean> {
	const base = (process.env.LH_SPEECH_URL ?? "http://127.0.0.1:8765").replace(/\/$/, "");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await globalThis.fetch(`${base}/health`, { cache: "no-store", signal: controller.signal });
		if (!res.ok) return false;
		const text = await res.text();
		const body = (() => { try { return JSON.parse(text) as { ok?: boolean }; } catch { return null; } })();
		const ok = body?.ok !== false;
		if (ok) {
			cachedHealthResponse = {
				status: res.status,
				contentType: res.headers.get("Content-Type") ?? "application/json",
				body: new TextEncoder().encode(text).buffer,
				at: Date.now(),
			};
		}
		return ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/** Fast SSR-safe local speech health check with 60s positive / 5s negative cache
 *  so pages render `语音输入 · 本地` on frame 0 without blocking or waiting 7–10s. */
export async function isLocalSpeechHealthy(): Promise<boolean> {
	const now = Date.now();
	const ttl = cachedSpeechHealth?.ok ? SPEECH_HEALTH_OK_TTL_MS : SPEECH_HEALTH_ERR_TTL_MS;
	if (cachedSpeechHealth && now - cachedSpeechHealth.at < ttl) {
		return cachedSpeechHealth.ok;
	}
	if (cachedSpeechHealth) {
		// Stale-while-revalidate: return last truth immediately and refresh in background.
		if (!speechHealthInflight) {
			speechHealthInflight = probeLocalSpeechHealth(4_000)
				.then((ok) => { cachedSpeechHealth = { ok, at: Date.now() }; return ok; })
				.finally(() => { speechHealthInflight = undefined; });
		}
		return cachedSpeechHealth.ok;
	}
	speechHealthInflight ??= probeLocalSpeechHealth(4_000)
		.then((ok) => { cachedSpeechHealth = { ok, at: Date.now() }; return ok; })
		.finally(() => { speechHealthInflight = undefined; });
	// Bound first cold SSR wait to 300ms while letting the 4s probe finish populating cache.
	return Promise.race([
		speechHealthInflight,
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
	]);
}

// Warm local speech health asynchronously on server boot (skip during tests).
if (typeof process !== "undefined" && process.env.NODE_ENV === "production") {
	void probeLocalSpeechHealth(4_000).then((ok) => {
		cachedSpeechHealth = { ok, at: Date.now() };
	}).catch(() => {});
}
