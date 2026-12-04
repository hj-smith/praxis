"use client";

import { useEffect, useId, useRef, useState } from "react";
import { LoaderCircleIcon, MicIcon, SquareIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { isForeignSpokenLang, type SpokenAnswer } from "@/src/core";
import { analysisSummary, analyzeAudio, assessAudio, assessmentSummary, SpeechAnalysisError, transcribeAudio } from "./recognize";
import type { SpeechAnalysis } from "./types";
import { isMicrophoneUnavailable, isSpeechCancelled, useSpeech } from "./use-speech";
import { TranscriptRetryButton, useTranscriptRetry } from "./transcript-retry";

export interface MicrophoneInputProps {
	lang: string;
	expected?: string;
	native?: string;
	onAudioRecorded?: (audio: Blob) => void;
	/** The question on screen: recognition hints and the clean-up context. */
	context?: string;
	/** Spoken answers: one full analysis (pronunciation, clarity, fluency, intonation). */
	analyse?: boolean;
	onTranscript: (answer: SpokenAnswer, analysis?: SpeechAnalysis) => void;
	onRetryTranscript?: (previous: string, answer: SpokenAnswer, analysis?: SpeechAnalysis) => boolean;
	disabled?: boolean;
	large?: boolean;
	label?: string;
	className?: string;
	onBusyChange?: (busy: boolean) => void;
	/** Called when no microphone can be used here; the caller switches to typing. */
	onUnavailable?: () => void;
}

export function MicrophoneInput({
	lang, expected, native, onAudioRecorded, context = "", analyse = false, onTranscript, onRetryTranscript, disabled = false, large = false, label, className, onBusyChange, onUnavailable,
}: MicrophoneInputProps) {
	const t = useT();
	const { record, stopRecording, isRecording, isStartingRecording } = useSpeech();
	const [processing, setProcessing] = useState<"transcribing" | "assessing" | "analysing" | null>(null);
	const [raw, setRaw] = useState<Pick<SpokenAnswer, "transcript" | "lang">>();
	const [message, setMessage] = useState<string | null>(null);
	const [retryAudio, setRetryAudio] = useState<Blob>();
	const pendingAnalysis = useRef<AbortController | null>(null);
	const [seconds, setSeconds] = useState(0);
	const statusId = useId();
	const hintId = useId();
	const mounted = useRef(true);
	const revision = useTranscriptRetry();
	const retryDestination = useRef({ disabled, onRetryTranscript });
	retryDestination.current = { disabled, onRetryTranscript };
	const busy = isRecording || isStartingRecording || processing !== null;

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			pendingAnalysis.current?.abort();
		};
	}, []);
	useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
	useEffect(() => {
		if (isRecording) {
			const startedAt = Date.now();
			const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 250);
			return () => window.clearInterval(timer);
		}
	}, [isRecording]);

	const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
	const buttonLabel = isStartingRecording ? t("lang.answer.starting")
		: processing === "analysing" ? t("lang.answer.analysing")
		: processing === "assessing" ? t("lang.answer.assessing")
			: processing === "transcribing" ? t("lang.answer.processing")
				: isRecording ? t("lang.answer.stop") : label ?? t("lang.answer.record");

	const deliver = (answer: SpokenAnswer, metadata: { postprocessed?: boolean; rawText?: string }, analysis?: SpeechAnalysis) => {
		if (!mounted.current) return;
		onTranscript(answer, analysis);
		if (metadata.postprocessed !== false || analysis?.scoringMode === "direct-audio"
			|| (analyse && isForeignSpokenLang(lang))) return;
		revision.setPending({
			raw: metadata.rawText ?? answer.transcript,
			lang: answer.lang || lang,
			context,
			apply: (transcript) => {
				if (retryDestination.current.disabled) return false;
				const revisedAnalysis = analysis && { ...analysis, transcript, postprocessed: true };
				return retryDestination.current.onRetryTranscript?.(answer.transcript, { ...answer, transcript }, revisedAnalysis) ?? false;
			},
		});
	};

	const analyzeRecording = async (blob: Blob) => {
		setProcessing("analysing");
		setMessage(null);
		setRetryAudio(undefined);
		const controller = new AbortController();
		pendingAnalysis.current = controller;
		try {
			const analysis = await analyzeAudio(blob, lang, expected, context, { native, signal: controller.signal });
			if (!mounted.current || controller.signal.aborted) return;
			if (!analysis.transcript.trim()) {
				setMessage(t("lang.answer.emptyTranscript"));
				setRetryAudio(blob);
				return;
			}
			if (analysis.rawText && analysis.rawText !== analysis.transcript) setRaw({ transcript: analysis.rawText, lang: analysis.lang });
			const notes = analysis.analysisFailed ? undefined : analysis;
			deliver({ transcript: analysis.transcript, via: "speech", lang: analysis.lang, assessment: notes && analysisSummary(notes) }, analysis, notes);
		} catch (cause) {
			if (!mounted.current || controller.signal.aborted) return;
			setRetryAudio(blob);
			setMessage(cause instanceof SpeechAnalysisError && cause.code === "antigravity_not_signed_in"
				? t("lang.direct.signIn") : t("lang.direct.recognitionFailed"));
		} finally {
			if (pendingAnalysis.current === controller) pendingAnalysis.current = null;
			if (mounted.current && !controller.signal.aborted) setProcessing(null);
		}
	};

	const toggleRecording = async () => {
		if (isRecording) {
			stopRecording();
			return;
		}
		setMessage(null);
		setRaw(undefined);
		setRetryAudio(undefined);
		revision.clear();
		setSeconds(0);
		let blob: Blob;
		try {
			blob = await record();
		} catch (cause) {
			if (isSpeechCancelled(cause)) return;
			if (isMicrophoneUnavailable(cause) && onUnavailable) {
				onUnavailable();
				return;
			}
			setMessage(t("lang.answer.recordingFailed"));
			return;
		}
		if (!mounted.current) return;
		onAudioRecorded?.(blob);
		if (analyse) {
			await analyzeRecording(blob);
			return;
		}
		setProcessing("transcribing");
		try {
			const recognised = await transcribeAudio(blob, lang, context);
			if (recognised.rawText && recognised.rawText !== recognised.text) setRaw({ transcript: recognised.rawText, lang: recognised.lang });
			const answer: SpokenAnswer = { transcript: recognised.text, via: "speech", lang: recognised.lang };
			if (!answer.transcript.trim()) {
				setMessage(t("lang.answer.emptyTranscript"));
				return;
			}
			if (expected && !analyse && mounted.current) {
				setProcessing("assessing");
				try {
					answer.assessment = assessmentSummary(await assessAudio(blob, expected, lang));
				} catch {
					setMessage(t("lang.answer.assessmentFailed"));
				}
			}
			deliver(answer, recognised);
		} catch {
			setMessage(t("lang.answer.transcriptionFailed"));
		} finally {
			setProcessing(null);
		}
	};

	return (
		<div className={cn("flex min-w-0 flex-col gap-2", className)} data-testid="microphone-input">
			{raw && <details className="text-sm text-muted-foreground"><summary className="cursor-pointer py-2">{t("speech.rawTranscript")}</summary><p className="whitespace-pre-wrap break-words">{raw.transcript}</p><button type="button" className="lh-button mt-2" disabled={disabled || busy} onClick={() => onTranscript({ ...raw, via: "speech" })}>{t("speech.restoreRaw")}</button></details>}
			<Button
				type="button"
				variant={isRecording ? "secondary" : large ? "default" : "outline"}
				disabled={processing !== null || isStartingRecording || (disabled && !isRecording)}
				aria-pressed={isRecording}
				aria-label={buttonLabel}
				aria-describedby={large ? `${statusId} ${hintId}` : statusId}
				onClick={() => void toggleRecording()}
				onKeyDown={(event) => {
					if (event.key === " " || event.key === "Enter" || event.key === "Tab") event.stopPropagation();
				}}
				className={cn(
					"min-h-11 whitespace-normal",
					large && "min-h-16 w-full gap-3 rounded-xl px-5 py-4 text-base",
					isRecording && "border border-destructive text-destructive",
				)}
			>
				{processing || isStartingRecording
					? <LoaderCircleIcon aria-hidden className="size-5 animate-spin motion-reduce:animate-none" />
					: isRecording ? <SquareIcon aria-hidden className="size-5 fill-current" />
						: <MicIcon aria-hidden className={large ? "size-6" : "size-4"} />}
				{buttonLabel}
			</Button>
			<TranscriptRetryButton revision={revision} disabled={disabled || busy} />
			<p id={statusId} role="status" className={cn("text-sm tabular-nums", isRecording ? "text-destructive" : "sr-only")}>
				{isRecording ? t("lang.answer.recording", { time }) : busy ? buttonLabel : ""}
			</p>
			{large && <p id={hintId} className="text-xs leading-relaxed text-muted-foreground">{t("lang.answer.microphoneHint")}</p>}
			{message && <div className="flex flex-wrap items-center gap-x-2">
				<p role="alert" className="text-sm text-destructive">{message}</p>
				{retryAudio && <Button type="button" size="sm" variant="outline" className="min-h-11"
					disabled={disabled || busy} onClick={() => void analyzeRecording(retryAudio)}>{t("lang.direct.retry")}</Button>}
			</div>}
		</div>
	);
}
