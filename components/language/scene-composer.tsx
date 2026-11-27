"use client";

import { useCallback, useId, useState } from "react";
import { KeyboardIcon, MicIcon, SendIcon } from "lucide-react";
import type { SpokenAnswer } from "@/src/core";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { MicrophoneInput } from "@/components/speech/microphone-input";

export function SceneComposer({ lang, disabled, onSend, onRecordingChange }: {
	lang: string;
	disabled: boolean;
	onSend: (answer: SpokenAnswer) => void;
	onRecordingChange?: (recording: boolean) => void;
}) {
	const t = useT();
	const id = useId();
	const [micBlocked, setMicBlocked] = useState(false);
	const [typing, setTyping] = useState(false);
	const [autoSend, setAutoSend] = useState(false);
	const [draft, setDraft] = useState<SpokenAnswer | null>(null);
	const [recording, setRecording] = useState(false);
	const busyChanged = useCallback((busy: boolean) => {
		setRecording(busy);
		onRecordingChange?.(busy);
	}, [onRecordingChange]);

	const send = () => {
		onSend(draft!);
		setDraft(null);
	};
	const receive = (answer: SpokenAnswer) => {
		if (autoSend) {
			onSend(answer);
			setDraft(null);
		} else setDraft(answer);
	};

	return (
		<div data-testid="scene-composer" className="space-y-3">
			{micBlocked && <p role="status" className="text-sm text-muted-foreground">{t("lang.answer.micUnavailable")}</p>}
			{!typing && <MicrophoneInput
				onUnavailable={() => { setMicBlocked(true); setTyping(true); }}
				lang={lang}
				large
				label={t(draft ? "lang.scene.recordAgain" : "lang.scene.yourTurn")}
				disabled={disabled}
				onTranscript={receive}
				onBusyChange={busyChanged}
			/>}
			{(typing || draft) && (
				<div className="space-y-2">
					<label htmlFor={id} className="block text-sm font-medium">
						{t(draft?.via === "speech" ? "lang.scene.heard" : "lang.scene.typedReply")}
					</label>
					<textarea
						id={id}
						data-testid="scene-transcript"
						lang={lang}
						value={draft?.transcript ?? ""}
						disabled={disabled || recording}
						rows={2}
						placeholder={t("lang.scene.replyPlaceholder")}
						onChange={(event) => setDraft({ transcript: event.target.value, via: "typed", lang })}
						onKeyDown={(event) => {
							if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && draft?.transcript.trim()) {
								event.preventDefault(); send();
							}
						}}
						className="lh-field w-full resize-none rounded-lg border bg-background px-3 py-2 text-base leading-relaxed"
					/>
					{!typing && <p className="text-xs leading-relaxed text-muted-foreground">{t("lang.scene.confirmHint")}</p>}
					<Button
						type="button"
						data-testid="scene-send"
						disabled={disabled || recording || !draft?.transcript.trim()}
						onClick={send}
						className="min-h-11 w-full"
					>
						<SendIcon aria-hidden className="size-4" />{t("lang.scene.send")}
					</Button>
				</div>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Button
					type="button"
					variant="ghost"
					disabled={disabled || recording}
					onClick={() => setTyping((value) => !value)}
					className="min-h-11 px-2 text-muted-foreground"
				>
					{typing ? <MicIcon aria-hidden className="size-4" /> : <KeyboardIcon aria-hidden className="size-4" />}
					{t(typing ? "lang.scene.speakInstead" : "lang.scene.typeInstead")}
				</Button>
				{!typing && <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
					<input
						type="checkbox"
						checked={autoSend}
						disabled={disabled || recording}
						onChange={(event) => setAutoSend(event.target.checked)}
						className="size-4 accent-primary"
					/>
					{t("lang.scene.autoSend")}
				</label>}
			</div>
		</div>
	);
}
