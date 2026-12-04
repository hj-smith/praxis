"use client";

import { useEffect, useRef, useState } from "react";
import { RotateCcw, Trash2 } from "lucide-react";
import { useI18n, useT } from "@/lib/i18n";
import { usePopoverDismiss } from "@/components/popover-dismiss";
import type { GraphTrashEntry } from "@/src/core/graph-trash.ts";

function entryName(entry: GraphTrashEntry): string {
	const names = entry.nodes.map((node) => node.name);
	return entry.kind === "argument"
		? `${names.slice(0, -1).join(" + ")} → ${names.at(-1) ?? ""}`
		: names.join(", ");
}

export function GraphTrashPanel({ refreshKey, onChanged }: {
	refreshKey: number;
	onChanged: (graphRevision: number) => void;
}) {
	const t = useT();
	const { locale } = useI18n();
	const root = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [entries, setEntries] = useState<GraphTrashEntry[]>();
	const [failure, setFailure] = useState("");
	const [skipped, setSkipped] = useState(0);
	usePopoverDismiss(root, open, () => setOpen(false));
	useEffect(() => {
		let current = true;
		void fetch("/api/graph/trash").then(async (response) => {
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const body = await response.json() as { entries: GraphTrashEntry[] };
			if (current) {
				setEntries(body.entries);
				setFailure("");
			}
		}).catch((error: Error) => { if (current) setFailure(error.message); });
		return () => { current = false; };
	}, [refreshKey, open]);

	const change = async (entry: GraphTrashEntry, restore: boolean) => {
		if (!restore && !window.confirm(t("graph.trashConfirm", { name: entryName(entry) }))) return;
		setFailure("");
		setSkipped(0);
		try {
			const response = await fetch(`/api/graph/trash/${encodeURIComponent(entry.mutationId)}${restore ? "/restore" : ""}`, {
				method: restore ? "POST" : "DELETE",
			});
			const body = await response.json() as { graphRevision: number; skippedChains?: number; error?: string };
			if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
			setSkipped(body.skippedChains ?? 0);
			onChanged(body.graphRevision);
		} catch (error) {
			setFailure(error instanceof Error ? error.message : String(error));
		}
	};
	const label = t("graph.trashCount", { n: entries?.length ?? "…" });
	return (
		<div ref={root} className="shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg">
			<button type="button" aria-expanded={open} aria-label={label} title={label} data-testid="graph-trash-toggle"
				onClick={() => setOpen(!open)} className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground hover:bg-accent">
				<Trash2 className="size-3.5" aria-hidden="true" />
				<span className="hidden sm:inline">{label}</span>
				<span aria-hidden="true" className="tabular-nums sm:hidden">{entries?.length ?? "…"}</span>
			</button>
			{open && <section aria-label={t("graph.trash")} data-testid="graph-trash-panel"
				className="lh-graph-tool-detail absolute right-0 top-11 z-30 w-[28rem] max-w-[calc(100vw-2rem)] space-y-2 rounded-xl border bg-card p-3 text-sm shadow-xl">
				{failure && <p role="alert" className="text-destructive">{failure}</p>}
				{skipped > 0 && <p role="status" className="text-muted-foreground">{t("graph.trashSkippedChains", { n: skipped })}</p>}
				{entries?.length === 0 && <p className="px-1 py-2 text-muted-foreground">{t("graph.trashEmpty")}</p>}
				{entries && entries.length > 0 && <ul className="max-h-[min(55dvh,26rem)] divide-y overflow-y-auto rounded-lg border">
					{entries.map((entry) => (
						<li key={entry.mutationId} className="flex flex-wrap items-center gap-2 px-3 py-2">
							<div className="min-w-40 flex-1">
								<div className="break-words font-medium">{entryName(entry)}</div>
								<div className="mt-0.5 text-xs text-muted-foreground">
									<time dateTime={entry.at}>{new Date(entry.at).toLocaleString(locale, {
										year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai",
									})}</time> {t("graph.trashTimeZone")} · {t(entry.kind === "argument" ? "graph.trashArgumentCount" : "graph.trashChainCount", { n: entry.chainCount })}
								</div>
							</div>
							<button type="button" data-testid="graph-trash-restore" className="lh-button inline-flex items-center gap-1" onClick={() => void change(entry, true)}>
								<RotateCcw className="size-3.5" aria-hidden="true" />{t("graph.trashRestore")}
							</button>
							<button type="button" data-testid="graph-trash-purge" className="lh-button text-destructive" onClick={() => void change(entry, false)}>{t("graph.trashPurge")}</button>
						</li>
					))}
				</ul>}
			</section>}
		</div>
	);
}
