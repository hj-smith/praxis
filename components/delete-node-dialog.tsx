"use client";

import { useRef, useState } from "react";
import { ListChecks } from "lucide-react";
import { useT } from "@/lib/i18n";
import { usePopoverDismiss } from "@/components/popover-dismiss";

export async function deleteGraphSelection({ nodeIds, folderIds = [], onRemoveFolder, onFoldersDeleted, onDeleted }: {
	nodeIds: string[];
	folderIds?: string[];
	onRemoveFolder?: (id: string) => Promise<void>;
	onFoldersDeleted?: (ids: string[]) => void;
	onDeleted: (ids: string[], graphRevision: number) => void;
}) {
	const deleted: string[] = [];
	const folders: string[] = [];
	let revision = 0;
	try {
		// An argument selected together with one of its members must be deleted first.
		const ordered = [...nodeIds.filter((id) => id.startsWith("arg_")), ...nodeIds.filter((id) => !id.startsWith("arg_"))];
		for (const id of ordered) {
			const response = await fetch(`/api/graph/nodes/${encodeURIComponent(id)}`, { method: "DELETE" });
			const body = await response.json() as { graphRevision: number; error?: string };
			if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
			deleted.push(id);
			revision = body.graphRevision;
		}
		for (const id of folderIds) {
			await onRemoveFolder!(id);
			folders.push(id);
		}
	} finally {
		if (folders.length) onFoldersDeleted?.(folders);
		if (deleted.length) onDeleted(deleted, revision);
	}
}

export function GraphDeletePicker({ items, onDelete }: {
	items: readonly { id: string; name: string }[];
	onDelete: (ids: string[]) => void;
}) {
	const t = useT();
	const root = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	usePopoverDismiss(root, open, () => setOpen(false));
	const [query, setQuery] = useState("");
	const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
	const selected = items.filter(({ id }) => checked.has(id)).map(({ id }) => id);
	return (
		<div ref={root} className="shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg">
			<button type="button" aria-label={t("graph.pickForDeletion")} title={t("graph.pickForDeletion")} aria-expanded={open}
				data-testid="graph-delete-picker" onClick={() => setOpen(!open)}
				className="flex h-7 items-center rounded-lg px-2.5 text-muted-foreground hover:bg-accent">
				<ListChecks className="size-3.5" aria-hidden="true" />
			</button>
			{open && <section aria-label={t("graph.pickForDeletion")} className="lh-graph-tool-detail absolute right-0 top-11 z-30 w-96 max-w-[calc(100vw-2rem)] space-y-2 rounded-xl border bg-card p-3 text-sm shadow-xl">
				<input aria-label={t("graph.pickForDeletion")} placeholder={t("graph.pickForDeletion")} value={query}
					onChange={(e) => setQuery(e.target.value)} className="w-full rounded-md border bg-background px-2 py-1" />
				<ul className="max-h-[min(55dvh,26rem)] divide-y overflow-y-auto rounded-lg border">
					{items.filter(({ name }) => name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(({ id, name }) => (
						<li key={id}>
							<label className="flex items-center gap-2 px-3 py-2">
								<input type="checkbox" checked={checked.has(id)} onChange={(event) => {
									const next = new Set(checked);
									if (event.target.checked) next.add(id); else next.delete(id);
									setChecked(next);
								}} />
								<span className="min-w-0 break-words">{name}</span>
							</label>
						</li>
					))}
				</ul>
				<button type="button" className="lh-button text-destructive" disabled={selected.length === 0} data-testid="graph-delete-selection"
					onClick={() => { setOpen(false); setChecked(new Set()); onDelete(selected); }}>
					{t("graph.deleteSelection", { n: selected.length })}
				</button>
			</section>}
		</div>
	);
}
