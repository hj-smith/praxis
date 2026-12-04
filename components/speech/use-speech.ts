"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSpeechLabels } from "./labels";
import type { SpeechOptions, SpeechPlaybackResult } from "./types";
import { openMicrophone } from "./audio-devices";
import { SpeechPrefetchQueue, stopActiveSpeech } from "./prefetch-queue";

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
	const [isRecording, setIsRecording] = useState(false);
	const [isStartingRecording, setIsStartingRecording] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const mounted = useRef(true);
	const playbackId = useRef(0);
	const queue = useRef<SpeechPrefetchQueue | null>(null);
	const recording = useRef<RecordingSession | null>(null);

	const stopSpeaking = useCallback(() => {
		playbackId.current++;
		queue.current?.stop();
	}, []);

	const speak = useCallback(async (text: string, options: SpeechOptions = {}): Promise<SpeechPlaybackResult> => {
		stopActiveSpeech();
		const ticket = ++playbackId.current;
		setError(null);
		queue.current ??= new SpeechPrefetchQueue();
		try {
			return await queue.current.speakSentences([text], {
				...options,
				onStateChange: (state) => { if (mounted.current) setPlayback(state); },
			});
		} catch (cause) {
			if (mounted.current && ticket === playbackId.current && !isSpeechCancelled(cause)) {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
			throw cause;
		}
	}, []);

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
		stopActiveSpeech();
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
				const options = mimeType ? { mimeType } : undefined;
				let recorder: MediaRecorder;
				try { recorder = new MediaRecorder(stream, { ...options, audioBitsPerSecond: 32_000 }); }
				catch { recorder = new MediaRecorder(stream, options); }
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
	}, [speechLabels]);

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
	return { speak, stopSpeaking, record, stopRecording, cancelRecording, playback, isSpeaking: playback !== "idle", isRecording, isStartingRecording, error, clearError, fallback: false };
}
