"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { retryTranscript } from "./recognize";

export interface TranscriptRevision {
	raw: string;
	lang: string;
	context: string;
	apply: (text: string) => boolean;
}

export function useTranscriptRetry() {
	const [pending, setPending] = useState<TranscriptRevision>();
	const [running, setRunning] = useState(false);
	const [error, setError] = useState("");
	const [suggestion, setSuggestion] = useState("");
	const request = useRef<AbortController>(null);

	const clear = useCallback(() => {
		request.current?.abort();
		request.current = null;
		setPending(undefined);
		setRunning(false);
		setSuggestion("");
		setError("");
	}, []);
	useEffect(() => () => request.current?.abort(), []);

	const retry = async () => {
		if (!pending || request.current) return;
		const controller = new AbortController();
		request.current = controller;
		setRunning(true);
		setError("");
		try {
			const result = await retryTranscript(pending.raw, pending.lang, pending.context, controller.signal);
			if (!controller.signal.aborted && result.postprocessed && result.text.trim()) {
				setPending(undefined);
				if (!pending.apply(result.text)) setSuggestion(result.text);
			} else if (!controller.signal.aborted) setError("语音整理未成功，已保留原文。");
		} catch (error) {
			if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "语音整理失败");
		} finally {
			if (request.current === controller) {
				request.current = null;
				setRunning(false);
			}
		}
	};

	return { pending, error, retry, running, suggestion, setPending, clear };
}

export function TranscriptRetryButton({ revision, disabled }: {
	revision: ReturnType<typeof useTranscriptRetry>;
	disabled?: boolean;
}) {
	const t = useT();
	if (revision.suggestion) return <details open className="relative shrink-0 text-xs text-muted-foreground">
		<summary className="cursor-pointer px-1.5 py-1">{t("lang.speechTidyResult")}</summary>
		<p className="absolute bottom-full right-0 z-20 mb-1 max-h-40 w-[min(24rem,calc(100vw-3rem))] select-text overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-popover p-3 text-popover-foreground shadow-lg">
			{revision.suggestion}
		</p>
	</details>;
	if (!revision.pending) return null;
	return <>{revision.error && <span role="status" className="text-xs text-destructive">{revision.error}</span>}<button type="button" data-testid="speech-tidy-retry"
		title={t("lang.retrySpeechTidy")} aria-label={t("lang.retrySpeechTidy")}
		disabled={disabled || revision.running} aria-busy={revision.running}
		onClick={() => void revision.retry()}
		className="min-h-7 shrink-0 rounded px-1.5 text-xs text-muted-foreground underline-offset-2 hover:underline disabled:opacity-60">
		{t(revision.running ? "lang.speechTidying" : "lang.speechUntidied")}
	</button></>;
}
