"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { routeToSpeaker } from "./audio-devices";
import { defaultVoice } from "./voice-preferences";
import type { SpeechOptions, SpeechPlaybackResult } from "./types";

const LATIN_ABBREVIATIONS = new Set([
	"mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "fig", "no", "vol", "ch", "pp", "inc", "ltd", "co",
]);

const CJK_TERMINATORS = new Set(["。", "！", "？", "；"]);
const LATIN_TERMINATORS = new Set([".", "!", "?", ";"]);
const CLOSING_QUOTES = new Set(["\"", "'", "”", "’", "」", "』", "）", ")", "】", "]"]);
const SPEAKABLE_CHAR = /[\p{L}\p{N}]/u;

function cancelledError(): DOMException {
	return new DOMException("Speech operation cancelled", "AbortError");
}

function endsWithAbbreviation(buffer: string): boolean {
	const trimmed = buffer.replace(/[.]+$/, "").trimEnd();
	const match = trimmed.match(/(?:^|\s)([A-Za-z]+(?:\.[A-Za-z]+)*)$/);
	if (!match) return false;
	const word = match[1]!;
	if (LATIN_ABBREVIATIONS.has(word.toLowerCase())) return true;
	// Capitalized initials like "U.S." or "J." (not lowercase units like "0.75 s.")
	if (/^(?:[A-Z]\.)*[A-Z]$/.test(word)) return true;
	return false;
}

/**
 * Split text into speakable sentence units while respecting CJK (`。！？；`) and
 * Latin (`.!?;`) boundaries, decimal numbers (`3.14`), abbreviations (`Dr.`),
 * and trailing quotation marks.
 */
export function splitIntoSpeakableSentences(text: string, _lang?: string): string[] {
	if (!text || !text.trim()) return [];
	const normalized = text.replace(/\r\n/g, "\n");
	const results: string[] = [];
	let current = "";
	const len = normalized.length;

	const flush = () => {
		const clean = current.trim();
		if (clean && SPEAKABLE_CHAR.test(clean)) {
			results.push(clean);
		}
		current = "";
	};

	for (let i = 0; i < len; i++) {
		const ch = normalized[i]!;
		if (ch === "\n") {
			flush();
			continue;
		}
		current += ch;

		if (CJK_TERMINATORS.has(ch)) {
			while (i + 1 < len && (CJK_TERMINATORS.has(normalized[i + 1]!) || CLOSING_QUOTES.has(normalized[i + 1]!))) {
				current += normalized[++i]!;
			}
			flush();
			continue;
		}

		if (LATIN_TERMINATORS.has(ch)) {
			if (ch === ".") {
				const prev = i > 0 ? normalized[i - 1]! : "";
				const next = i + 1 < len ? normalized[i + 1]! : "";
				// Decimal point such as 3.14 or 0.75
				if (/\d/.test(prev) && /\d/.test(next)) continue;
				// Ellipsis "..." stays together until the run ends
				if (next === ".") {
					while (i + 1 < len && normalized[i + 1] === ".") {
						current += normalized[++i]!;
					}
				} else if (endsWithAbbreviation(current)) {
					continue;
				}
			}
			while (i + 1 < len && ( ch !== "." && LATIN_TERMINATORS.has(normalized[i + 1]!) || CLOSING_QUOTES.has(normalized[i + 1]!))) {
				current += normalized[++i]!;
			}
			const after = i + 1 < len ? normalized[i + 1]! : "";
			// Split when followed by whitespace, CJK characters, or end-of-text.
			if (!after || /\s/.test(after) || /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(after)) {
				flush();
			}
		}
	}

	flush();
	return results;
}

export async function speechResponseError(response: Response): Promise<Error> {
	const text = await response.text();
	if (response.headers.get("content-type")?.includes("application/json")) {
		const { detail, error } = JSON.parse(text);
		const reason = detail ?? error;
		if (reason) return new Error(typeof reason === "string" ? reason : JSON.stringify(reason));
	}
	return new Error(text || `TTS HTTP ${response.status}`);
}

// Keep VoxCPM2 requests short enough for one generation. Kokoro additionally
// splits by phoneme count, and the Edge backend splits by escaped SSML bytes.
export const LOCAL_SPEECH_CHUNK_CHARS = 240;

function speechChunks(text: string, options: SpeechOptions): string[] {
	const limit = options.engine === "edge" || options.voice?.startsWith("edge:") ? 1800 : LOCAL_SPEECH_CHUNK_CHARS;
	if (text.length <= limit) return [text];
	const sentences = splitIntoSpeakableSentences(text);
	return (sentences.length ? sentences : [text]).flatMap((sentence) => {
		const chars = Array.from(sentence);
		const clips = [];
		for (let start = 0; start < chars.length;) {
			let end = Math.min(start + limit, chars.length);
			if (end < chars.length) {
				for (let i = end - 1; i >= start + limit / 2; i--) {
					if (/\s/u.test(chars[i]!)) { end = i + 1; break; }
				}
			}
			const clip = chars.slice(start, end).join("").trim();
			if (clip) clips.push(clip);
			start = end;
		}
		return clips;
	});
}

export interface PrefetchedClip {
	blob: Blob;
	engine: string;
	cache: string | null;
}

export interface SpeechPrefetchDeps {
	fetchImpl?: typeof fetch;
	AudioImpl?: new (src?: string) => HTMLMediaElement;
	routeAudio?: (audio: HTMLMediaElement) => Promise<void>;
	createObjectUrl?: (blob: Blob) => string;
	revokeObjectUrl?: (url: string) => void;
	getDefaultVoice?: () => string;
	getDefaultLang?: () => string;
}

export interface SpeechPrefetchPlayOptions extends SpeechOptions {
	signal?: AbortSignal;
	onStateChange?: (state: "idle" | "loading" | "playing") => void;
	onSentenceStart?: (index: number, sentence: string, total: number) => void;
}

let activeQueueStop: (() => void) | null = null;

export function stopActiveSpeech() { activeQueueStop?.(); }

/**
 * Sentence-level TTS prefetch queue: synthesizes sentence `i + 1` in the
 * background via `/api/speech/tts` while sentence `i` plays, routing audio
 * through the user's selected output device and cleaning up all in-flight
 * AbortControllers and Object URLs on stop/unmount.
 */
export class SpeechPrefetchQueue {
	private readonly fetchImpl: typeof fetch;
	private readonly AudioImpl: (new (src?: string) => HTMLMediaElement) | undefined;
	private readonly routeAudio: (audio: HTMLMediaElement) => Promise<void>;
	private readonly createObjectUrl: (blob: Blob) => string;
	private readonly revokeObjectUrl: (url: string) => void;
	private readonly getDefaultVoice: () => string;
	private readonly getDefaultLang: () => string;

	private runTicket = 0;
	private controllers = new Set<AbortController>();
	private objectUrls = new Set<string>();
	private cancelCurrentAudio: (() => void) | null = null;
	private onIdle: (() => void) | undefined;
	private warmCache = new Map<string, Promise<PrefetchedClip>>();
	private warmControllers = new Map<string, AbortController>();

	constructor(deps: SpeechPrefetchDeps = {}) {
		this.fetchImpl = deps.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
		this.AudioImpl = deps.AudioImpl ?? (typeof Audio !== "undefined" ? Audio : undefined);
		this.routeAudio = deps.routeAudio ?? routeToSpeaker;
		this.createObjectUrl = deps.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
		this.revokeObjectUrl = deps.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
		this.getDefaultVoice = deps.getDefaultVoice ?? defaultVoice;
		this.getDefaultLang = deps.getDefaultLang ?? (() => (typeof navigator !== "undefined" && navigator.language ? navigator.language : "en"));
	}

	private cacheKey(sentence: string, lang: string, options: SpeechOptions): string {
		const voice = options.voice ?? (this.getDefaultVoice() || "");
		return JSON.stringify([sentence, lang, voice, options.voiceDesign ?? "", options.speed ?? 1, options.engine ?? "auto"]);
	}

	/** Optional warm-ahead fetch for an upcoming sentence (e.g. next podcast segment). */
	prefetch(sentence: string, options: SpeechOptions = {}): Promise<PrefetchedClip> | null {
		if (!sentence.trim()) return null;
		const lang = options.lang || this.getDefaultLang();
		const voice = options.voice ?? (this.getDefaultVoice() || undefined);
		const clean = speechChunks(sentence.trim(), { ...options, voice })[0]!;
		const key = this.cacheKey(clean, lang, options);
		const existing = this.warmCache.get(key);
		if (existing) return existing;

		const controller = new AbortController();
		this.warmControllers.set(key, controller);
		const promise = this.fetchImpl("/api/speech/tts", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: clean,
				lang,
				...(voice ? { voice } : {}),
				...(options.voiceDesign ? { voiceDesign: options.voiceDesign } : {}),
				...(options.speed !== undefined ? { speed: options.speed } : {}),
				...(options.engine ? { engine: options.engine } : {}),
			}),
			signal: controller.signal,
		}).then(async (response) => {
			if (!response.ok) throw await speechResponseError(response);
			const blob = await response.blob();
			this.warmControllers.delete(key);
			return {
				blob,
				engine: response.headers.get("X-Engine") ?? "local",
				cache: response.headers.get("X-Cache"),
			};
		}).catch((err) => {
			this.warmControllers.delete(key);
			this.warmCache.delete(key);
			throw err;
		});

		// Prevent unhandled rejection when a background prefetch fails before consumption.
		void promise.catch(() => {});
		if (this.warmCache.size >= 8) {
			const oldest = this.warmCache.keys().next().value;
			if (oldest !== undefined) {
				this.warmControllers.get(oldest)?.abort();
				this.warmControllers.delete(oldest);
				this.warmCache.delete(oldest);
			}
		}
		this.warmCache.set(key, promise);
		return promise;
	}

	stop(): void {
		if (activeQueueStop === this.boundStop) activeQueueStop = null;
		this.runTicket++;
		for (const controller of this.controllers) controller.abort();
		this.controllers.clear();
		for (const controller of this.warmControllers.values()) controller.abort();
		this.warmControllers.clear();
		this.warmCache.clear();
		this.cancelCurrentAudio?.();
		this.cancelCurrentAudio = null;
		for (const url of this.objectUrls) {
			try { this.revokeObjectUrl(url); } catch { /* ignore */ }
		}
		this.objectUrls.clear();
		this.onIdle?.();
		this.onIdle = undefined;
	}

	private readonly boundStop = () => this.stop();

	async speak(text: string, options: SpeechPrefetchPlayOptions = {}): Promise<SpeechPlaybackResult> {
		const lang = options.lang || this.getDefaultLang();
		const sentences = splitIntoSpeakableSentences(text, lang);
		if (sentences.length === 0) return { engine: "none", cache: null, fallback: false };
		return this.speakSentences(sentences, { ...options, lang });
	}

	async speakSentences(sentences: readonly string[], options: SpeechPrefetchPlayOptions = {}): Promise<SpeechPlaybackResult> {
		const cleanSentences = sentences.map((s) => s.trim()).filter(Boolean);
		if (cleanSentences.length === 0) return { engine: "none", cache: null, fallback: false };

		activeQueueStop?.();
		this.stop();
		activeQueueStop = this.boundStop;
		this.onIdle = () => options.onStateChange?.("idle");

		const ticket = this.runTicket;
		const isCurrent = () => ticket === this.runTicket && !options.signal?.aborted;
		const onExternalAbort = () => this.stop();
		options.signal?.addEventListener("abort", onExternalAbort, { once: true });

		const lang = options.lang || this.getDefaultLang();
		const voice = options.voice ?? (this.getDefaultVoice() || undefined);
		const clips = cleanSentences.flatMap((sentence, index) => speechChunks(sentence, { ...options, voice })
			.map((text, part) => ({ text, index, first: part === 0 })));
		const inFlight = new Map<number, Promise<PrefetchedClip>>();

		const startFetch = (index: number): Promise<PrefetchedClip> => {
			const existing = inFlight.get(index);
			if (existing) return existing;
			const sentence = clips[index]!.text;
			const warmKey = this.cacheKey(sentence, lang, options);
			const warm = this.warmCache.get(warmKey);
			if (warm) {
				this.warmCache.delete(warmKey);
				this.warmControllers.delete(warmKey);
				inFlight.set(index, warm);
				return warm;
			}

			const controller = new AbortController();
			this.controllers.add(controller);
			const task = this.fetchImpl("/api/speech/tts", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					text: sentence,
					lang,
					...(voice ? { voice } : {}),
					...(options.voiceDesign ? { voiceDesign: options.voiceDesign } : {}),
					...(options.speed !== undefined ? { speed: options.speed } : {}),
					...(options.engine ? { engine: options.engine } : {}),
				}),
				signal: controller.signal,
			}).then(async (response) => {
				if (!response.ok) throw await speechResponseError(response);
				const blob = await response.blob();
				this.controllers.delete(controller);
				if (!isCurrent()) throw cancelledError();
				return {
					blob,
					engine: response.headers.get("X-Engine") ?? "local",
					cache: response.headers.get("X-Cache"),
				};
			}).catch((cause) => {
				this.controllers.delete(controller);
				throw cause;
			});

			// Guard against unhandled rejection while sentence i is still playing.
			void task.catch(() => {});
			inFlight.set(index, task);
			return task;
		};

		const playClip = async (clip: PrefetchedClip): Promise<void> => {
			if (!this.AudioImpl) throw new Error("Audio playback is unsupported in this environment");
			const objectUrl = this.createObjectUrl(clip.blob);
			this.objectUrls.add(objectUrl);
			await new Promise<void>((resolve, reject) => {
				const audio = new this.AudioImpl!(objectUrl);
				const cleanup = () => {
					audio.onended = null;
					audio.onerror = null;
					audio.pause();
					audio.removeAttribute("src");
					if (this.objectUrls.delete(objectUrl)) {
						try { this.revokeObjectUrl(objectUrl); } catch { /* ignore */ }
					}
					if (isCurrent()) this.cancelCurrentAudio = null;
				};
				this.cancelCurrentAudio = () => {
					cleanup();
					reject(cancelledError());
				};
				audio.onended = () => {
					cleanup();
					resolve();
				};
				audio.onerror = () => {
					const error = audio.error;
					cleanup();
					reject(new Error(error?.message || `Audio playback failed${error ? ` (${error.code})` : ""}`));
				};
				options.onStateChange?.("playing");
				void this.routeAudio(audio)
					.then(() => audio.play())
					.catch((err: unknown) => {
						cleanup();
						reject(err);
					});
			});
		};

		try {
			let lastEngine = "local";
			let lastCache: string | null = null;

			for (const [i, part] of clips.entries()) {
				if (!isCurrent()) throw cancelledError();
				options.onStateChange?.("loading");
				const clip = await startFetch(i);
				inFlight.delete(i);
				if (!isCurrent()) throw cancelledError();
				// Prefetch the next clip while the current one plays.
				if (i + 1 < clips.length) startFetch(i + 1);
				lastEngine = clip.engine;
				lastCache = clip.cache;
				if (part.first) options.onSentenceStart?.(part.index, cleanSentences[part.index]!, cleanSentences.length);
				await playClip(clip);
			}

			return { engine: lastEngine, cache: lastCache, fallback: false };
		} catch (error) {
			if (!isCurrent()) throw cancelledError();
			throw error;
		} finally {
			options.signal?.removeEventListener("abort", onExternalAbort);
			if (ticket === this.runTicket) this.stop();
		}
	}
}

export function usePrefetchSpeech() {
	const queueRef = useRef<SpeechPrefetchQueue | null>(null);
	if (queueRef.current === null) {
		queueRef.current = new SpeechPrefetchQueue();
	}
	const [playback, setPlayback] = useState<"idle" | "loading" | "playing">("idle");
	const [sentenceIndex, setSentenceIndex] = useState<number>(0);
	const mountedRef = useRef(true);

	const stopSpeaking = useCallback(() => {
		queueRef.current?.stop();
		if (mountedRef.current) {
			setPlayback("idle");
			setSentenceIndex(0);
		}
	}, []);

	const speak = useCallback(async (text: string, options: SpeechOptions = {}): Promise<SpeechPlaybackResult> => {
		setSentenceIndex(0);
		return queueRef.current!.speak(text, {
			...options,
			onStateChange: (state) => {
				if (mountedRef.current) setPlayback(state);
			},
			onSentenceStart: (idx) => {
				if (mountedRef.current) setSentenceIndex(idx);
			},
		});
	}, []);

	const prefetch = useCallback((sentence: string, options: SpeechOptions = {}) => {
		queueRef.current?.prefetch(sentence, options);
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			queueRef.current?.stop();
		};
	}, []);

	return {
		speak,
		stopSpeaking,
		prefetch,
		playback,
		isSpeaking: playback !== "idle",
		fallback: false,
		sentenceIndex,
	};
}
