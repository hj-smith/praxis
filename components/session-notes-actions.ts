import { NotebookPenIcon } from "lucide-react";
import { englishT, type T } from "@/lib/i18n";
import type { SelectionAction } from "./selection-toolbar";

/** Format a transcript selection into a clean Markdown blockquote preserving line breaks and math. */
export function formatSelectionForNotes(rawText: string): string {
	const normalized = rawText.replace(/\r\n?/g, "\n").trim();
	if (!normalized) return "";
	const lines = normalized.replace(/\n{3,}/g, "\n\n").split("\n");
	return lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
}

/** Append a Markdown snippet cleanly to the end of existing session notes. */
export function appendMarkdownToNotes(existing: string, snippet: string): string {
	const clean = snippet.trim();
	if (!clean) return existing;
	const head = existing.trimEnd();
	return head ? `${head}\n\n${clean}\n` : `${clean}\n`;
}

/** Transcript selection-toolbar button: append quote to local session notes (never sent to model). */
export function createAddToNotesAction({ onAdd }: {
	onAdd: (markdown: string) => void;
}, t: T = englishT): SelectionAction {
	return {
		id: "add-to-notes",
		label: t("main.addToNotes"),
		ariaLabel: t("main.addToNotesHint"),
		icon: NotebookPenIcon,
		visible: (capture) => capture.selector.text.trim().length > 0,
		onSelect: (capture) => {
			const formatted = formatSelectionForNotes(capture.selector.text);
			if (!formatted) return false;
			onAdd(formatted);
			return true;
		},
	};
}
