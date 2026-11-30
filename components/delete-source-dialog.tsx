"use client";

import { Trash2Icon } from "lucide-react";
import { useT } from "@/lib/i18n";

export function DeleteSourceActions({ onDelete, busy = false }: {
	onDelete: (deleteSessions: boolean) => void;
	busy?: boolean;
}) {
	const t = useT();
	const style = "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40";
	return <>
		<span data-testid="chain-danger-divider" aria-hidden="true" className="h-4 w-px bg-border/70" />
		<button type="button" data-testid="chain-delete" disabled={busy} onClick={() => onDelete(false)}
			className={`${style} border-border text-foreground hover:bg-accent`}>
			<Trash2Icon aria-hidden="true" className="size-3.5" />
			{t("graph.deleteSourceKnowledge")}
		</button>
		<button type="button" data-testid="chain-delete-with-sessions" disabled={busy} onClick={() => onDelete(true)}
			className={`${style} border-destructive/50 bg-destructive/10 text-destructive hover:bg-destructive/20`}>
			{t("graph.deleteSourceWithSessions")}
		</button>
	</>;
}
