"use client";

import { useId } from "react";
import { LoaderCircleIcon, SquareIcon, Volume2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useSpeechLabels } from "./labels";
import type { SpeechOptions } from "./types";
import { isSpeechCancelled, useSpeech } from "./use-speech";

export interface PlayButtonProps extends SpeechOptions {
	text: string;
	disabled?: boolean;
	className?: string;
	onError?: (error: Error) => void;
}

export function PlayButton({ text, disabled, className, onError, ...options }: PlayButtonProps) {
	const speechLabels = useSpeechLabels();
	const { speak, stopSpeaking, playback, isSpeaking, error } = useSpeech();
	const errorId = useId();
	const play = async () => {
		if (isSpeaking) { stopSpeaking(); return; }
		try { await speak(text, options); }
		catch (cause) {
			if (!isSpeechCancelled(cause)) onError?.(cause instanceof Error ? cause : new Error(speechLabels.playbackFailed));
		}
	};
	const label = playback === "loading" ? speechLabels.loading : isSpeaking ? speechLabels.stopPlayback : speechLabels.play;

	return (
		<span className={cn("inline-flex max-w-full flex-col items-start gap-1.5", className)}>
			<Button type="button" variant="outline" size="sm" disabled={disabled || !text.trim()} aria-label={label} aria-pressed={isSpeaking} aria-describedby={error ? errorId : undefined} onClick={() => void play()}>
				{playback === "loading" ? <LoaderCircleIcon aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" /> : isSpeaking ? <SquareIcon aria-hidden="true" className="size-4" /> : <Volume2Icon aria-hidden="true" className="size-4" />}
				{label}
			</Button>
			{error && <span id={errorId} role="alert" className="text-xs text-destructive">{error}</span>}
		</span>
	);
}
