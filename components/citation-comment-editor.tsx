"use client";
import { useT } from "@/lib/i18n";


import { useEffect, useRef, useState } from "react";
import { CITATION_MAX_COMMENT_LENGTH } from "@/src/core";
import { Button } from "./ui/button";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";

/**
 * THE CITATION COMMENT EDITOR (2026-10-31; behaviour follows T3 Code's
 * citation comment editor, MIT). Enter saves, ⌘/Ctrl+Enter saves and
 * sends, Shift+Enter is a newline, Escape cancels. Clicking away or moving
 * focus out commits a typed draft. A comment that exceeds the citation
 * format's current limit stays in the editor.
 */

export type CommentDismissal = "escape" | "outside" | "focus-out";

export function commentDismissalOutcome({ reason, draft, saved }: {
	reason: CommentDismissal;
	/** null = nothing typed since opening. */
	draft: string | null;
	saved: string | undefined;
}): "close" | "commit" | "keep-open" {
	if (reason === "escape" || draft === null) return "close";
	if (draft.trim() === (saved ?? "").trim()) return "close";
	if (draft.length > CITATION_MAX_COMMENT_LENGTH) return "keep-open";
	return "commit";
}

export function commentKeyAction(event: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean }): "save" | "save-send" | "cancel" | null {
	if (event.isComposing) return null;
	if (event.key === "Escape") return "cancel";
	if (event.key !== "Enter" || event.shiftKey) return null;
	return event.metaKey || event.ctrlKey ? "save-send" : "save";
}

export function CitationCommentEditor({ initial, onDraftChange, onSave, onCancel }: {
	initial: string | undefined;
	/** Every keystroke, so the dismissal policy can commit what was typed. */
	onDraftChange: (draft: string) => void;
	onSave: (comment: string, andSend: boolean) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const controller = useOptionalInteractionLayers();
	const [draft, setDraft] = useState(initial ?? "");
	const [error, setError] = useState<string>();
	const areaRef = useRef<HTMLTextAreaElement>(null);
	const tooLong = draft.length > CITATION_MAX_COMMENT_LENGTH;
	useEffect(() => { if (isInteractionScopeEligible(areaRef.current, controller)) areaRef.current?.focus(); }, [controller]);
	const save = (andSend: boolean) => {
		try {
			onSave(draft, andSend);
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		}
	};
	return (
		<div className="flex flex-col gap-2">
			<textarea
				ref={areaRef}
				value={draft}
				rows={2}
				aria-label={t("upstream.citationOnSelection")}
				aria-description={t("upstream.citationShortcuts")}
				placeholder={t("upstream.citationOptional")}
				className="field-sizing-content max-h-40 min-h-16 w-full resize-none rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
				onChange={(event) => { setDraft(event.target.value); onDraftChange(event.target.value); }}
				onKeyDown={(event) => {
					if (!isInteractionScopeEligible(areaRef.current, controller)) return;
					const action = commentKeyAction({ ...event, isComposing: event.nativeEvent.isComposing || event.keyCode === 229 });
					if (action === null) return;
					event.preventDefault();
					event.stopPropagation();
					if (action === "cancel") onCancel();
					else if (!tooLong) save(action === "save-send");
				}}
			/>
			{tooLong && <p role="status" className="text-xs text-destructive">{t("upstream.citationLength")}</p>}
			{error && <p role="alert" className="text-xs text-destructive">{error}</p>}
			<div className="flex justify-end gap-2">
				<Button type="button" size="xs" variant="outline" onPointerDown={(event) => event.preventDefault()} onClick={onCancel}>{t("upstream.cancel")}</Button>
				<Button type="button" size="xs" disabled={tooLong} onPointerDown={(event) => event.preventDefault()} onClick={() => save(false)}>
					{tooLong ? t("upstream.citationShorten") : t("upstream.save")}
				</Button>
			</div>
		</div>
	);
}
