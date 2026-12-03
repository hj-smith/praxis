import { edgeVoices, synthesizeEdge } from "./edge-tts.ts";
import type { improveTranscript } from "./speech-transcript.ts";

/** Upstream path below the speech service root: "tts", "voices/design", "engines/voxcpm2/load", … */
export type SpeechEndpoint = string;

export interface SpeechProxyOptions {
	url?: string;
	fetch?: typeof globalThis.fetch;
	improveTranscript?: typeof improveTranscript;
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
			let transcriptContext = "", transcriptLang = "", enhance = false;
			const recognition = endpoint === "stt" || endpoint === "analyze";
			const signal = AbortSignal.any([request.signal, controller.signal]);
			const tidy = async (text: string, context: string, lang: string) => {
				const improve = options.improveTranscript ?? (await import("./speech-transcript.ts")).improveTranscript;
				return improve(text, context, lang, { signal });
			};
			if (method === "POST" && endpoint === "stt" && contentType?.includes("application/json")) {
				const input = await request.json().catch(() => null);
				if (typeof input?.text !== "string" || !input.text.trim()) {
					return Response.json({ error: "transcript_required" }, { status: 400 });
				}
				return Response.json(await tidy(input.text, typeof input.context === "string" ? input.context.slice(0, 2000) : "",
					typeof input.lang === "string" ? input.lang : ""),
				{ headers: { "Cache-Control": "no-store" } });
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
				// The question on screen becomes recognition hints; the reply is cleaned up below.
				const form = await request.formData();
				transcriptContext = String(form.get("context") ?? "").slice(0, 2000);
				transcriptLang = String(form.get("lang") ?? "");
				enhance = form.get("enhance") === "true";
				if (enhance) {
					const { speechTerms } = await import("./speech-transcript.ts");
					const terms = speechTerms(transcriptContext);
					form.set("initial_prompt", terms);
					form.set("hotwords", terms);
					form.set("vad_filter", "true");
					if (!form.has("engine")) form.set("engine", "whisper");
				}
				body = form;
				headers.delete("Content-Type");
			} else body = method === "POST" ? await request.arrayBuffer() : undefined;
			const base = options.url ?? process.env.LH_SPEECH_URL ?? "http://127.0.0.1:8765";
			const url = new URL(`${base.replace(/\/$/, "")}/${endpoint}`);
			url.search = new URL(request.url).search;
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
			if (upstream.ok && enhance && recognition) {
				const data = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
				const key = endpoint === "stt" ? "text" : "transcript";
				const spoken = data[key];
				if (typeof spoken === "string") {
					const improved = await tidy(spoken, transcriptContext, transcriptLang || (typeof data.lang === "string" ? data.lang : ""));
					return Response.json(
						{ ...data, [key]: improved.text, rawText: improved.rawText, postprocessed: improved.postprocessed },
						{ headers: { "Cache-Control": "no-store" } },
					);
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
			return speechFailure(error);
		} finally {
			clearTimeout(timer!);
		}
	};
}

export const proxySpeech = createSpeechProxy();
