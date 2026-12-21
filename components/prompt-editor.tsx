"use client";

import { useEffect, useRef, useState } from "react";
import { PencilIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import type { PromptEditFingerprint, PromptEditTarget } from "@/src/core";

export type PromptEditSubmitResult = { ok: true } | { ok: false; status: number; error: string };

export function PromptEditButton({ onClick }: { onClick: () => void }) {
	const t = useT();
	return (
		<button
			type="button"
			data-testid="edit-prompt-button"
			aria-label={t("main.editPromptLabel")}
			onClick={onClick}
			className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
		>
			<PencilIcon className="size-3" aria-hidden="true" />
			<span>{t("main.editPrompt")}</span>
		</button>
	);
}

export function PromptEditor({
	target,
	onCancel,
	onSubmit,
}: {
	target: PromptEditTarget;
	onCancel: () => void;
	onSubmit: (messageId: string, text: string, fingerprint: PromptEditFingerprint) => Promise<PromptEditSubmitResult>;
}) {
	const t = useT();
	const [draft, setDraft] = useState(target.text);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	useEffect(() => {
		const el = textareaRef.current;
		if (!el) return;
		el.focus();
		el.setSelectionRange?.(el.value.length, el.value.length);
	}, []);

	const trimmed = draft.trim();
	const unchanged = trimmed === target.text.trim();
	const canSave = !submitting && trimmed.length > 0 && !unchanged;

	const submit = async () => {
		if (!canSave) return;
		setSubmitting(true);
		setError(null);
		const result = await onSubmit(target.messageId, trimmed, target.fingerprint);
		if (result.ok) {
			onCancel();
			return;
		}
		setSubmitting(false);
		setError(result.error);
	};

	return (
		<div data-testid="prompt-editor" className="mt-1.5 space-y-2">
			<textarea
				ref={textareaRef}
				data-testid="prompt-editor-textarea"
				value={draft}
				disabled={submitting}
				rows={Math.min(10, Math.max(2, draft.split("\n").length))}
				onChange={(event) => {
					setDraft(event.target.value);
					if (error) setError(null);
				}}
				onKeyDown={(event) => {
					if (event.nativeEvent.isComposing) return;
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						if (!submitting) onCancel();
					} else if (event.key === "Enter" && !event.shiftKey) {
						event.preventDefault();
						void submit();
					}
				}}
				className="lh-prose w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-foreground outline-none focus:border-ring"
			/>
			{target.hasAttachments && (
				<p className="text-xs text-muted-foreground">{t("main.editPromptAttachmentsKept")}</p>
			)}
			{target.tailCount > 0 && (
				<p data-testid="prompt-editor-truncate-notice" className="text-xs text-muted-foreground">
					{t("main.editPromptTruncateNotice", { n: target.tailCount })}
				</p>
			)}
			{error && (
				<p role="alert" data-testid="prompt-editor-error" className="text-xs text-destructive">
					{error}
				</p>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-[11px] text-muted-foreground">{t("main.editPromptHint")}</span>
				<div className="flex items-center gap-2">
					<button
						type="button"
						data-testid="prompt-editor-cancel"
						disabled={submitting}
						onClick={onCancel}
						className="rounded-md border border-input bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
					>
						{t("main.editPromptCancel")}
					</button>
					<button
						type="button"
						data-testid="prompt-editor-save"
						disabled={!canSave}
						onClick={() => void submit()}
						className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
					>
						{submitting ? t("main.editPromptSaving") : t("main.editPromptSave")}
					</button>
				</div>
			</div>
		</div>
	);
}
