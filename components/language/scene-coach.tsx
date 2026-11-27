"use client";

import { useId, useState } from "react";
import { LightbulbIcon, SendIcon } from "lucide-react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { MicrophoneInput } from "@/components/speech/microphone-input";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

export interface SceneCoachNote {
	id: string;
	text: string;
	question?: string;
}

export function SceneCoachNotes({ notes, busy }: { notes: readonly SceneCoachNote[]; busy: boolean }) {
	const t = useT();
	return (
		<div className="space-y-3" data-testid="scene-coach-notes">
			{notes.map((note) => <aside
				key={note.id}
				aria-label={t("lang.scene.coachNote")}
				className="border-l-2 border-[var(--lh-water)] bg-muted px-3 py-3"
			>
				<p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
					<LightbulbIcon aria-hidden className="size-4" />{t("lang.scene.coachNote")}
				</p>
				{note.question && <p className="mb-2 text-xs text-muted-foreground">
					{t("lang.scene.coachQuestion")} · {note.question}
				</p>}
				<div className="lh-prose text-sm leading-relaxed"><ToolContentResponse>{note.text}</ToolContentResponse></div>
			</aside>)}
			{busy && <p role="status" className="px-3 text-sm text-muted-foreground">{t("lang.scene.coachWaiting")}</p>}
		</div>
	);
}

export function SceneCoachInput({ lang, disabled, onCoach }: {
	lang: string;
	disabled: boolean;
	onCoach: (text: string) => void | Promise<void>;
}) {
	const t = useT();
	const id = useId();
	const [open, setOpen] = useState(false);
	const [text, setText] = useState("");
	const [recording, setRecording] = useState(false);
	const [asking, setAsking] = useState(false);
	const [failed, setFailed] = useState(false);
	const blocked = disabled || asking;
	const ask = async (question: string) => {
		setText(question);
		setAsking(true);
		setFailed(false);
		try {
			await onCoach(question);
			setText("");
		} catch {
			setFailed(true);
		} finally {
			setAsking(false);
		}
	};
	return (
		<div>
			<Button
				type="button" variant="ghost" aria-expanded={open} aria-controls={id}
				disabled={blocked} onClick={() => setOpen((value) => !value)} className="min-h-11 px-2 text-muted-foreground"
			>
				<LightbulbIcon aria-hidden className="size-4" />{t("lang.scene.coach")}
			</Button>
			{open && <div id={id} className="mt-2 space-y-3 rounded-lg border bg-muted p-3">
				<label htmlFor={`${id}-question`} className="block text-sm">{t("lang.scene.coachHint")}</label>
				<textarea
					id={`${id}-question`} lang={lang} rows={2} value={text} disabled={blocked || recording}
					onChange={(event) => setText(event.target.value)} placeholder={t("lang.scene.coachPlaceholder")}
					className="lh-field w-full resize-none rounded-md border bg-background px-3 py-2 text-base leading-relaxed"
				/>
				<MicrophoneInput
					lang={lang} disabled={blocked} onBusyChange={setRecording}
					onTranscript={(answer) => setText((previous) => [previous, answer.transcript].filter(Boolean).join(" "))}
				/>
				<div className="flex flex-wrap gap-2">
					<Button type="button" variant="outline" disabled={blocked || recording}
						onClick={() => void ask(t("lang.scene.requestHint"))} className="min-h-11">
						{t("lang.scene.requestHint")}
					</Button>
					<Button type="button" disabled={blocked || recording || !text.trim()}
						onClick={() => void ask(text.trim())} className="ml-auto min-h-11">
						<SendIcon aria-hidden className="size-4" />{t("lang.scene.coachSend")}
					</Button>
				</div>
				{failed && <p role="alert" className="text-sm text-destructive">{t("lang.scene.coachFailed")}</p>}
			</div>}
		</div>
	);
}
