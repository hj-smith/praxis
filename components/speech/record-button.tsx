"use client";

import { useId, useRef, useState } from "react";
import { LoaderCircleIcon, MicIcon, SquareIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useSpeechLabels } from "./labels";
import { isSpeechCancelled, useSpeech } from "./use-speech";

export interface RecordButtonProps {
	onRecorded: (audio: Blob) => void | Promise<void>;
	onError?: (error: Error) => void;
	disabled?: boolean;
	className?: string;
}

export function RecordButton({ onRecorded, onError, disabled, className }: RecordButtonProps) {
	const speechLabels = useSpeechLabels();
	const { record, stopRecording, cancelRecording, isRecording, isStartingRecording, error } = useSpeech();
	const [processing, setProcessing] = useState(false);
	const [submissionError, setSubmissionError] = useState<string | null>(null);
	const inFlight = useRef(false);
	const statusId = useId();
	const errorId = useId();
	const begin = async () => {
		if (isRecording) { stopRecording(); return; }
		if (inFlight.current) return;
		inFlight.current = true;
		setSubmissionError(null);
		try {
			const blob = await record();
			setProcessing(true);
			await onRecorded(blob);
		} catch (cause) {
			if (!isSpeechCancelled(cause)) {
				const failure = cause instanceof Error ? cause : new Error(speechLabels.recordingFailed);
				setSubmissionError(failure.message);
				onError?.(failure);
			}
		} finally {
			inFlight.current = false;
			setProcessing(false);
		}
	};
	const label = isStartingRecording ? speechLabels.requestingMicrophone : processing ? speechLabels.processingRecording : isRecording ? speechLabels.stopRecording : speechLabels.record;
	const message = submissionError ?? error;

	return (
		<span className={cn("inline-flex max-w-full flex-col items-start gap-1.5", className)}>
			<span className="flex max-w-full flex-wrap items-center gap-1.5">
				<Button type="button" variant={isRecording ? "secondary" : "outline"} size="sm" disabled={processing || isStartingRecording || (disabled && !isRecording)} aria-label={label} aria-pressed={isRecording} aria-describedby={message ? errorId : statusId} onClick={() => void begin()}>
					{isStartingRecording || processing ? <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" /> : isRecording ? <SquareIcon aria-hidden="true" className="size-4 text-destructive" /> : <MicIcon aria-hidden="true" className="size-4" />}
					{label}
				</Button>
				{(isRecording || isStartingRecording) && <Button type="button" variant="ghost" size="icon-sm" aria-label={speechLabels.cancelRecording} title={speechLabels.cancelRecording} onClick={cancelRecording}><XIcon aria-hidden="true" className="size-4" /></Button>}
			</span>
			<span id={statusId} role="status" className="sr-only">{isRecording ? speechLabels.recording : isStartingRecording ? speechLabels.requestingMicrophone : processing ? speechLabels.processingRecording : ""}</span>
			{message && <span id={errorId} role="alert" className="text-xs text-destructive">{message}</span>}
		</span>
	);
}
