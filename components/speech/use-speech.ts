"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSpeechLabels } from "./labels";
import type { SpeechOptions, SpeechPlaybackResult } from "./types";
import { openMicrophone, routeToSpeaker } from "./audio-devices";
import { defaultVoice } from "./voice-preferences";

function cancelled(): DOMException {
	return new DOMException("Speech operation cancelled", "AbortError");
}

/** A microphone that cannot be used at all here (blocked, missing, unsupported). */
export function microphoneUnavailable(message: string): Error {
	const error = new Error(message);
	error.name = "MicrophoneUnavailable";
	return error;
}

export function isMicrophoneUnavailable(error: unknown): boolean {
	return (error as { name?: string } | null)?.name === "MicrophoneUnavailable";
}

export function isSpeechCancelled(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

let activePlaybackStop: (() => void) | null = null;

interface RecordingSession {
	promise: Promise<Blob>;
	resolve: (blob: Blob) => void;
	reject: (error: Error) => void;
	recorder: MediaRecorder | null;
	stream: MediaStream | null;
	stopRequested: boolean;
}

/** Each hook owns its playback/recording; callers can await record() and stop or cancel separately. */
export function useSpeech() {
	const speechLabels = useSpeechLabels();
	const [playback, setPlayback] = useState<"idle" | "loading" | "playing">("idle");
	const [fallback, setFallback] = useState(false);
	const [isRecording, setIsRecording] = useState(false);
	const [isStartingRecording, setIsStartingRecording] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const mounted = useRef(true);
	const playbackId = useRef(0);
	const fetchController = useRef<AbortController | null>(null);
	const cancelPlayback = useRef<(() => void) | null>(null);
	const recording = useRef<RecordingSession | null>(null);

	const stopSpeaking = useCallback(() => {
		if (activePlaybackStop === stopSpeaking) activePlaybackStop = null;
		playbackId.current++;
		fetchController.current?.abort();
		fetchController.current = null;
		cancelPlayback.current?.();
		cancelPlayback.current = null;
		if (mounted.current) setPlayback("idle");
	}, []);

	const speak = useCallback(async (text: string, options: SpeechOptions = {}): Promise<SpeechPlaybackResult> => {
		activePlaybackStop?.();
		stopSpeaking();
		activePlaybackStop = stopSpeaking;
		setFallback(false);
		const ticket = playbackId.current;
		if (!text.trim()) return { engine: "none", cache: null, fallback: false };
		setError(null);
		setPlayback("loading");
		const controller = new AbortController();
		// The service requires lang; the browser locale is the default for speak(text).
		const lang = options.lang || navigator.language;
		fetchController.current = controller;
		const current = () => mounted.current && ticket === playbackId.current;
		try {
			try {
				const response = await fetch("/api/speech/tts", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ text, ...options, voice: options.voice ?? (defaultVoice() || undefined), lang }),
					signal: controller.signal,
				});
				if (!response.ok) throw new Error(speechLabels.playbackFailed);
				const blob = await response.blob();
				if (!current()) throw cancelled();
				const objectUrl = URL.createObjectURL(blob);
				await new Promise<void>((resolve, reject) => {
					const audio = new Audio(objectUrl);
					const clean = () => {
						audio.onended = null;
						audio.onerror = null;
						audio.pause();
						audio.removeAttribute("src");
						URL.revokeObjectURL(objectUrl);
						if (current()) cancelPlayback.current = null;
					};
					cancelPlayback.current = () => { clean(); reject(cancelled()); };
					audio.onended = () => { clean(); resolve(); };
					audio.onerror = () => { clean(); reject(new Error(speechLabels.playbackFailed)); };
					setPlayback("playing");
					void routeToSpeaker(audio)
						.then(() => audio.play())
						.catch((cause: unknown) => { clean(); reject(cause); });
				});
				return { engine: response.headers.get("X-Engine") ?? "local", cache: response.headers.get("X-Cache"), fallback: false };
			} catch (cause) {
				if (!current() || controller.signal.aborted || isSpeechCancelled(cause)) throw cancelled();
				if (!("speechSynthesis" in window) || !("SpeechSynthesisUtterance" in window)) {
					throw new Error(speechLabels.speechUnsupported);
				}
				setFallback(true);
				await new Promise<void>((resolve, reject) => {
					const utterance = new SpeechSynthesisUtterance(text);
					utterance.lang = lang;
					utterance.rate = options.speed ?? 1;
					const voices = window.speechSynthesis.getVoices();
					const voice = voices.find((candidate) => candidate.name === options.voice || candidate.voiceURI === options.voice)
						?? voices.find((candidate) => candidate.lang.toLowerCase() === lang.toLowerCase());
					if (voice) utterance.voice = voice;
					const clean = () => {
						utterance.onend = null;
						utterance.onerror = null;
						if (current()) cancelPlayback.current = null;
					};
					cancelPlayback.current = () => { clean(); window.speechSynthesis.cancel(); reject(cancelled()); };
					utterance.onend = () => { clean(); resolve(); };
					utterance.onerror = () => { clean(); reject(new Error(speechLabels.playbackFailed)); };
					setPlayback("playing");
					window.speechSynthesis.speak(utterance);
				});
				return { engine: "browser", cache: null, fallback: true };
			}
		} catch (cause) {
			if (current() && !isSpeechCancelled(cause)) {
				setError(cause instanceof Error ? cause.message : speechLabels.playbackFailed);
			}
			throw cause;
		} finally {
			if (current()) {
				fetchController.current = null;
				setPlayback("idle");
				if (activePlaybackStop === stopSpeaking) activePlaybackStop = null;
			}
		}
	}, [stopSpeaking, speechLabels]);

	const cancelRecording = useCallback(() => {
		const session = recording.current;
		if (!session) return;
		recording.current = null;
		if (session.recorder && session.recorder.state !== "inactive") session.recorder.stop();
		session.stream?.getTracks().forEach((track) => track.stop());
		session.reject(cancelled());
		if (mounted.current) {
			setIsRecording(false);
			setIsStartingRecording(false);
		}
	}, []);

	const record = useCallback((): Promise<Blob> => {
		if (recording.current) return recording.current.promise;
		if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
			setError(speechLabels.microphoneUnsupported);
			return Promise.reject(microphoneUnavailable(speechLabels.microphoneUnsupported));
		}
		activePlaybackStop?.();
		stopSpeaking();
		setError(null);
		setIsStartingRecording(true);
		let resolve!: (blob: Blob) => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<Blob>((accept, fail) => { resolve = accept; reject = fail; });
		const session: RecordingSession = { promise, resolve, reject, recorder: null, stream: null, stopRequested: false };
		recording.current = session;
		void (async () => {
			try {
				const stream = await openMicrophone();
				if (recording.current !== session || !mounted.current) {
					stream.getTracks().forEach((track) => track.stop());
					return;
				}
				session.stream = stream;
				const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
				const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
				session.recorder = recorder;
				const chunks: Blob[] = [];
				const finish = (cause?: Error) => {
					stream.getTracks().forEach((track) => track.stop());
					if (recording.current !== session) return;
					recording.current = null;
					if (mounted.current) {
						setIsRecording(false);
						setIsStartingRecording(false);
					}
					const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
					const failure = cause ?? (blob.size === 0 ? new Error(speechLabels.emptyRecording) : null);
					if (failure) {
						if (mounted.current) setError(failure.message);
						session.reject(failure);
					} else session.resolve(blob);
				};
				recorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data); };
				recorder.onstop = () => finish();
				recorder.onerror = () => {
					if (recorder.state !== "inactive") recorder.stop();
					finish(new Error(speechLabels.recordingFailed));
				};
				recorder.start();
				setIsStartingRecording(false);
				setIsRecording(true);
				if (session.stopRequested) recorder.stop();
			} catch (cause) {
				session.stream?.getTracks().forEach((track) => track.stop());
				if (recording.current !== session) return;
				recording.current = null;
				const name = (cause as { name?: string }).name ?? "";
				const unavailable = ["NotAllowedError", "SecurityError", "NotFoundError", "NotReadableError"].includes(name);
				const message = unavailable ? speechLabels.microphoneDenied : speechLabels.recordingFailed;
				if (mounted.current) {
					setError(message);
					setIsStartingRecording(false);
					setIsRecording(false);
				}
				session.reject(unavailable ? microphoneUnavailable(message) : new Error(message));
			}
		})();
		return promise;
	}, [stopSpeaking, speechLabels]);

	const stopRecording = useCallback((): Promise<Blob> | undefined => {
		const session = recording.current;
		if (!session) return;
		session.stopRequested = true;
		if (session.recorder?.state === "recording") session.recorder.stop();
		return session.promise;
	}, []);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			stopSpeaking();
			cancelRecording();
		};
	}, [stopSpeaking, cancelRecording]);

	const clearError = useCallback(() => setError(null), []);
	return { speak, stopSpeaking, record, stopRecording, cancelRecording, playback, isSpeaking: playback !== "idle", isRecording, isStartingRecording, error, clearError, fallback };
}
