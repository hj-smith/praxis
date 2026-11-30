import { englishT, type T } from "@/lib/i18n/translate";
import type { NotesImportResult } from "./notes-import";

export const notesPath = (file: File): string => file.webkitRelativePath || file.name;

/** Paths are relative to the selected root, which can itself be dot-prefixed. */
function hiddenFolder(file: File): string | undefined {
	const parts = file.webkitRelativePath.split("/");
	const index = parts.slice(1, -1).findIndex((part) => part.startsWith("."));
	return index < 0 ? undefined : parts.slice(1, index + 2).join("/");
}
export interface ImportQueueSnapshot {
	importing: boolean;
	errors: string[];
	notices: string[];
	completion: number;
}
export const EMPTY_IMPORT_QUEUE: ImportQueueSnapshot = { importing: false, errors: [], notices: [], completion: 0 };

/** PR198's refill-on-completion, one-request-per-file transport, extended to
 * accept later selections. One instance per page, NOT three workers per click.
 * Only pending/in-flight Files are retained; no retry or persisted upload queue. */
export function createNotesImportQueue(post: (files: readonly File[]) => Promise<NotesImportResult[]>) {
	const listeners = new Set<() => void>();
	const pending: { file: File; index: number }[] = [];
	const failures = new Map<number, string>();
	const notices = new Map<number, string>();
	let active = 0, sequence = 0;
	let snapshot = EMPTY_IMPORT_QUEUE;
	const ordered = (map: Map<number, string>) => [...map].sort(([a], [b]) => a - b).map(([, text]) => text);
	const publish = (completed = false) => {
		snapshot = { importing: active > 0 || pending.length > 0, errors: ordered(failures), notices: ordered(notices), completion: snapshot.completion + Number(completed) };
		for (const listener of [...listeners]) listener();
	};
	// Normalize a synchronously throwing transport to the same async settlement.
	const send = async (file: File) => post([file]);
	function pump(): void {
		while (active < 3 && pending.length > 0) {
			const { file, index } = pending.shift()!;
			active++;
			void (async () => {
				try {
					const [r] = await send(file);
					if (!r) throw new Error("Invalid import response. Check the graph before retrying.");
					if (!r.ok) {
						const details = [r.provider, Array.isArray(r.missing) ? r.missing.join(", ") : undefined, Array.isArray(r.slots) ? r.slots.join(", ") : undefined].filter(Boolean);
						failures.set(index, `${notesPath(file)}: ${r.error ?? "Import failed."}${r.code ? `\n${[r.code, ...details].join(" — ")}` : ""}`);
					} else if (r.notice) notices.set(index, `${notesPath(file)}: ${r.notice}`);
				} catch (error) {
					// Never retry an ambiguous response: the merge may have committed.
					failures.set(index, `${notesPath(file)}: ${error instanceof Error ? error.message : String(error)}`);
				} finally {
					active--;
					pump();
					publish(active === 0 && pending.length === 0);
				}
			})();
		}
	}
	return {
		getSnapshot: () => snapshot,
		subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
		append(files: readonly File[], t: T = englishT) {
			if (files.length === 0) return;
			if (!snapshot.importing) { failures.clear(); notices.clear(); sequence = 0; }
			const skipped = new Set<string>();
			let firstSkipped: number | undefined;
			for (const file of files) {
				const index = sequence++;
				const folder = file.webkitRelativePath ? hiddenFolder(file) : undefined;
				if (folder) {
					firstSkipped ??= index;
					skipped.add(folder);
				} else pending.push({ file, index });
			}
			if (firstSkipped !== undefined) {
				const key = skipped.size === 1 ? "graph.import.skipped.dot.folder" : "graph.import.skipped.dot.folders";
				notices.set(firstSkipped, t(key, { count: skipped.size, paths: [...skipped].join(", ") }));
			}
			const hadWork = active > 0 || pending.length > 0;
			pump();
			publish(!hadWork);
		},
	};
}
