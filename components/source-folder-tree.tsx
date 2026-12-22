"use client";
import { useI18n, useT } from "@/lib/i18n";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type HTMLAttributes, type ReactNode } from "react";
import { FolderIcon, FolderOpenIcon, Trash2Icon } from "lucide-react";
import { DeleteFolderDialog } from "./delete-session-dialog";
import { cn } from "@/lib/utils";
import { canMoveFolder, fuzzyScore, placementOf, folderEntryCheck, type SourceEntrySelection, type OrganizationAction, type SourceDirectory, type SourceFolder } from "@/src/core";
import type { NamedLibraryRoot } from "@/src/server/library";
import { sourceResponseError } from "./source-directory";
import { useServerEvent, useServerResync } from "./server-events";
import type { ChainSort } from "./chain-table";
import type { SourceTrashEntry } from "@/src/core/source-trash";
import { chainRow } from "./chain-navigation";
import { TreeCell, TreeCheckbox, TreeDisclosure, TreeGuide, TreeSeparator, treeBranchLayout, treeRowLayout } from "./tree-presentation";

export type OrganizationChange = (action: OrganizationAction) => Promise<string | void>;

export function folderDisplayName(name: string, locale: string): string {
	return name.trim() || (locale === "en" ? "Untitled folder" : "未命名文件夹");
}

export async function changeFolderLocation(id: string, action: "trash" | "restore") {
	const suffix = action === "restore" ? "/restore" : "";
	const response = await fetch(`/api/graph/sources/folders/${encodeURIComponent(id)}${suffix}`, { method: action === "restore" ? "POST" : "DELETE" });
	const text = await response.text();
	let body: (SourceDirectory & { error?: string; trashedChatIds?: string[] }) | null = null;
	try { body = JSON.parse(text) as SourceDirectory & { error?: string; trashedChatIds?: string[] }; } catch { /* plain text error */ }
	if (!response.ok) throw new Error(body?.error || text.trim() || `HTTP ${response.status}`);
	return body!;
}

export function FolderTrashActions({ id, onRestore, onPurge }: { id: string; onRestore: () => void; onPurge: () => void }) {
	const t = useT();
	return <div className="flex shrink-0 items-center gap-2 px-2 text-xs">
		<button type="button" className="hover:underline" data-testid={`restore-folder-${id}`} onClick={onRestore}>{t("main.restoreSession")}</button>
		<button type="button" className="text-destructive hover:underline" data-testid={`purge-folder-${id}`} onClick={onPurge}>{t("main.deletePermanently")}</button>
	</div>;
}

export const SOURCE_DRAG_TYPE = "application/x-learnharness-source";
const DRAG_TYPE = SOURCE_DRAG_TYPE;
const RowEditing = createContext<((editing: boolean) => void) | null>(null);

/** Keep the existing row as the drag surface, not the editor. A transient,
 * fixed-position preview carries only the icon/name, never the row's columns. */
export function SourceDragRow({ kind, id, name, enabled, children, ...props }: HTMLAttributes<HTMLDivElement> & {
	kind: "source" | "folder"; id: string; name: string; enabled: boolean; children: ReactNode;
}) {
	const [editing, setEditing] = useState(false);
	return <RowEditing.Provider value={setEditing}>
		<div {...props} data-source-drag-row={id} draggable={enabled && !editing}
			onDragStart={(event) => {
				if (!enabled || editing || (event.target as Element).closest('input:not([type="checkbox"]),textarea,[contenteditable="true"]')) { event.preventDefault(); return; }
				event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ kind, id }));
				event.dataTransfer.effectAllowed = "move";
				const preview = event.currentTarget.ownerDocument.createElement("div");
				preview.dataset.sourceDragPreview = "";
				preview.className = "pointer-events-none fixed z-50 flex w-max max-w-72 items-center gap-1.5 rounded-md border border-border/70 bg-card px-2 py-1 text-sm font-medium text-foreground shadow-md";
				preview.style.left = `${event.clientX - 12}px`;
				preview.style.top = `${event.clientY - 12}px`;
				preview.style.fontFamily = getComputedStyle(event.currentTarget).fontFamily;
				const icon = event.currentTarget.querySelector("[data-source-icon] svg")?.cloneNode(true);
				if (icon) preview.appendChild(icon);
				const label = preview.ownerDocument.createElement("span");
				label.className = "truncate"; label.textContent = name; preview.appendChild(label);
				preview.ownerDocument.body.appendChild(preview);
				event.dataTransfer.setDragImage(preview, 12, 12);
				requestAnimationFrame(() => preview.remove());
			}}>{children}</div>
	</RowEditing.Provider>;
}

/** Source/folder names are also searchable, including sources without nodes. */
export function sourceNameMatches(directory: SourceDirectory | undefined, id: string, label: string | null, query: string): boolean {
	if (!query.trim()) return true;
	if (fuzzyScore(query, label ?? "") !== null) return true;
	if (!directory) return false;
	let parent = placementOf(directory.organization, id)?.folderId ?? null;
	const seen = new Set<string>();
	while (parent !== null && !seen.has(parent)) {
		seen.add(parent);
		const folder = directory.organization.folders.find((f) => f.id === parent);
		if (!folder) break;
		if (fuzzyScore(query, folder.name) !== null) return true;
		parent = folder.parentId;
	}
	return false;
}

/** Same Enter/blur commit and Escape cancel interaction as session titles.
 * The in-flight guard prevents Enter followed by blur from double-writing. */
export function EditableSourceName({ name, onSave, onCancel, initiallyEditing = false, muted = false, inputClassName, emptyLabel }: {
	name: string; onSave: (name: string) => Promise<unknown>; onCancel?: () => void; initiallyEditing?: boolean; muted?: boolean; inputClassName?: string; emptyLabel?: string;
}) {
	const t = useT();
	const [editing, setEditing] = useState(initiallyEditing);
	const [draft, setDraft] = useState(name);
	const [failure, setFailure] = useState("");
	const input = useRef<HTMLInputElement>(null);
	const submitting = useRef(false);
	const cancelled = useRef(false);
	const setRowEditing = useContext(RowEditing);
	useLayoutEffect(() => { setRowEditing?.(editing); return () => setRowEditing?.(false); }, [editing, setRowEditing]);
	useLayoutEffect(() => { if (editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
	const commit = async () => {
		if (cancelled.current || submitting.current) return;
		const value = (input.current?.value ?? draft).trim();
		if (value === name && !initiallyEditing) { setEditing(false); return; }
		submitting.current = true;
		try { await onSave(value); setEditing(false); setFailure(""); }
		catch (error) { setFailure(error instanceof Error ? error.message : String(error)); input.current?.focus(); }
		finally { submitting.current = false; }
	};
	return <span className="min-w-0 flex-1">
		{editing ? <input ref={input} value={draft} placeholder={t("graph.folder.name")} aria-label={t("graph.source.or.folder.name")} data-testid="source-name-input"
			className={cn("block w-full min-w-0 border-0 bg-transparent p-0 font-medium outline-none shadow-none focus:ring-0", inputClassName ?? "h-5 text-sm leading-5")}
			onChange={(e) => setDraft(e.target.value)} onBlur={() => { void commit(); }}
			onKeyDown={(e) => {
				if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelled.current = true; setEditing(false); setFailure(""); onCancel?.(); }
				if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void commit(); }
			}} onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }} />
			: <button type="button" className={`block max-w-full truncate rounded-sm text-left text-sm font-medium leading-5 transition-colors hover:bg-accent${muted ? " text-muted-foreground/60" : ""}`} title={t("graph.rename")}
				onClick={() => { cancelled.current = false; setDraft(name); setEditing(true); }}>{name.trim() || emptyLabel || t("graph.unlabeled")}</button>}
		{failure && <span role="alert" className="block text-xs text-error">{failure}</span>}
	</span>;
}

function LibrarySourceBranch({ query }: { query: string }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	return <div className="border-t border-border/60">
		<button type="button" aria-expanded={open} data-testid="library-source-toggle" onClick={() => setOpen(!open)} className="w-full px-3 py-2 text-left text-sm font-medium">
			{t("recall.library.title")}
		</button>
		{open && <LibrarySources query={query} />}
	</div>;
}

function LibrarySources({ query }: { query: string }) {
	const t = useT();
	const [roots, setRoots] = useState<NamedLibraryRoot[]>([]);
	const [failure, setFailure] = useState("");
	const [revision, refresh] = useState(0);
	useServerEvent("sources-changed", () => refresh(value => value + 1));
	useServerResync(() => refresh(value => value + 1));
	useEffect(() => {
		const request = new AbortController();
		void (async () => {
			try {
				const response = await fetch("/api/library", { signal: request.signal, cache: "no-store" });
				if (!response.ok) throw await sourceResponseError(response);
				const { roots } = await response.json() as { roots: NamedLibraryRoot[] };
				if (!request.signal.aborted) { setRoots(roots); setFailure(""); }
			} catch (error) {
				if (!request.signal.aborted) setFailure(error instanceof Error ? error.message : String(error));
			}
		})();
		return () => request.abort();
	}, [revision]);

	return <>
		{failure && <p role="alert" className="px-3 py-1 text-xs text-error">{failure}</p>}
		{roots.map(root => {
			const name = root.displayName || root.path;
			const files = root.files.filter(file => file.status === "failed" || file.status === "skipped");
			const rootMatches = !query.trim() || fuzzyScore(query, name, root.path) !== null;
			const filtered = rootMatches ? files : files.filter(file => fuzzyScore(query, file.filePath) !== null);
			if (!rootMatches && filtered.length === 0) return null;
			return <div key={root.id} data-testid={`library-source-folder-${root.id}`} className="border-b border-border/60 px-3 py-2 text-sm">
				<div className="flex items-center gap-2">
					<FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
					<EditableSourceName name={root.displayName ?? ""} emptyLabel={root.path} onSave={async displayName => {
						const response = await fetch("/api/library", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: root.id, displayName }) });
						if (!response.ok) throw await sourceResponseError(response);
						const result = await response.json() as { roots: NamedLibraryRoot[] };
						const renamed = result.roots.find(item => item.id === root.id);
						if (renamed) setRoots(previous => previous.map(item => item.id === root.id ? { ...item, displayName: renamed.displayName } : item));
					}} />
				</div>
				{root.error && <p className="mt-1 break-words text-xs text-error">{root.error}</p>}
				{filtered.map(file => <details key={file.filePath} className="ml-5 mt-1 text-xs">
					<summary className="cursor-pointer break-all">
						{file.filePath.split(/[\\/]/).at(-1)} <span className="text-error">{t(file.status === "failed" ? "recall.library.readFailed" : "recall.library.skipped")}</span>
					</summary>
					<p className="break-all text-muted-foreground">{file.filePath}</p>
					{file.reason && <p className="whitespace-pre-wrap break-words text-error">{file.reason}</p>}
				</details>)}
			</div>;
		})}
	</>;
}

interface TreeSource {
	key: string; birth: string | null; label: string | null; nodeIds: string[]; newestCreatedAt: string;
}
export function SourceFolderTree<T extends TreeSource>({ groups, directory, query, sort, renderSource, onAction, expanded,
	onToggleExpanded, selection, onToggleNodes, onToggleFolder, allSourceNodes, showLibrary = false, collapsedForSearch, sourceSelection,
	sourceTrash = [], onSourceTrashChange }: {
	groups: T[]; directory?: SourceDirectory; query: string; sort: ChainSort;
	renderSource: (source: T, depth: number) => ReactNode;
	allSourceNodes?: ReadonlyMap<string, ReadonlySet<string>>;
	showLibrary?: boolean;
	collapsedForSearch?: ReadonlySet<string>;
	sourceSelection?: SourceEntrySelection;
	sourceTrash?: SourceTrashEntry[];
	onSourceTrashChange?: (id: string, restore: boolean) => Promise<void>;
	onAction?: OrganizationChange; expanded: ReadonlySet<string>; onToggleExpanded: (id: string) => void;
	selection: ReadonlySet<string>; selectedFolders: ReadonlySet<string>;
	onToggleNodes: (ids: string[], next: boolean) => void; onToggleFolder: (id: string, next: boolean) => void;
}) {
	const { locale, t } = useI18n();
	const [dropTarget, setDropTarget] = useState<string | null | undefined>(undefined);
	const [draggedItem, setDraggedItem] = useState<{ kind: "source" | "folder"; id: string }>();
	const [trashOpen, setTrashOpen] = useState(false);
	const [purging, setPurging] = useState<SourceFolder | null>(null);
	const [folderFailure, setFolderFailure] = useState("");
	const [emptySelected, setEmptySelected] = useState<ReadonlySet<string>>(new Set());
	if (!directory) return <>{groups.map((g) => renderSource(g, 0))}{showLibrary && <LibrarySourceBranch query={query} />}</>;
	const state = directory.organization;
	const trashedFolders = directory.trashedFolders ?? state.folders.filter((folder) => folder.trashedAt);
	const trashedIds = new Set(trashedFolders.map((folder) => folder.id));
	const trashRoots = trashedFolders.filter((folder) => folder.parentId === null || !trashedIds.has(folder.parentId));
	const trashCount = trashRoots.length + sourceTrash.length;
	const changeSourceTrash = async (entry: SourceTrashEntry, restore: boolean) => {
		if (!restore && !window.confirm(t("graph.trashConfirm", { name: t("graph.sourceTrashBatch", { n: entry.sourceCount }) }))) return;
		setFolderFailure("");
		try { await onSourceTrashChange!(entry.mutationId, restore); }
		catch (error) { setFolderFailure((error as Error).message); }
	};
	const changeLocation = async (id: string, action: "trash" | "restore") => {
		setFolderFailure("");
		try { await changeFolderLocation(id, action); }
		catch (error) { setFolderFailure((error as Error).message || t("main.moveFailed")); }
	};
	const search = query.trim() !== "";
	const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
	const parentOf = (g: Pick<T, "birth">) => g.birth === null ? null : placementOf(state, g.birth)?.folderId ?? null;
	const isDescendant = (g: Pick<T, "birth">, folderId: string): boolean => {
		let parent = parentOf(g);
		while (parent !== null) {
			if (parent === folderId) return true;
			parent = state.folders.find((f) => f.id === parent)?.parentId ?? null;
		}
		return false;
	};
	const nodeIds = (folderId: string) => [...new Set(allSourceNodes
		? [...allSourceNodes].filter(([birth]) => isDescendant({ birth }, folderId)).flatMap(([, nodes]) => [...nodes])
		: groups.filter((g) => isDescendant(g, folderId)).flatMap((g) => g.nodeIds))];
	const visibleFolder = (id: string): boolean => !search || groups.some((g) => isDescendant(g, id))
		|| state.folders.some((f) => !f.trashedAt && f.id === id && fuzzyScore(query, folderDisplayName(f.name, locale)) !== null)
		|| state.folders.some((f) => !f.trashedAt && f.parentId === id && visibleFolder(f.id));
	const dropProps = (parentId: string | null) => onAction ? {
		onDragOver(event: DragEvent) {
			if (!Array.from(event.dataTransfer.types).includes(DRAG_TYPE)) return;
			event.preventDefault(); event.stopPropagation();
			const valid = draggedItem?.kind !== "folder" || canMoveFolder(state, draggedItem.id, parentId);
			event.dataTransfer.dropEffect = valid ? "move" : "none";
			setDropTarget(valid ? parentId : undefined);
		},
		onDragLeave(event: DragEvent) {
			if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
			event.stopPropagation();
			setDropTarget((previous) => previous === parentId ? undefined : previous);
		},
		onDrop(event: DragEvent) {
			const raw = event.dataTransfer.getData(DRAG_TYPE);
			if (!raw) return;
			event.preventDefault(); event.stopPropagation();
			setDropTarget(undefined); setDraggedItem(undefined);
			let item: { kind?: unknown; id?: unknown };
			try { item = JSON.parse(raw); } catch { return; }
			if (!item || typeof item !== "object") return;
			if ((item.kind !== "source" && item.kind !== "folder") || typeof item.id !== "string") return;
			if (item.kind === "folder" && !canMoveFolder(state, item.id, parentId)) return;
			setFolderFailure("");
			void onAction({ action: "move", kind: item.kind, id: item.id, parentId })
				.then((failure) => { if (typeof failure === "string" && failure) setFolderFailure(failure); })
				.catch((error: unknown) => { setFolderFailure(error instanceof Error ? error.message : String(error)); });
		},
	} : {};
	const renderLevel = (parentId: string | null, depth: number): ReactNode => {
		const items = [
			...groups.filter((g) => parentOf(g) === parentId).map((g) => ({ kind: "source" as const, source: g, id: g.key, name: g.label ?? "\uffff", count: g.nodeIds.length, date: g.newestCreatedAt })),
			...state.folders.filter((f) => !f.trashedAt && f.parentId === parentId && visibleFolder(f.id)).map((f) => ({ kind: "folder" as const, folder: f, id: f.id, name: folderDisplayName(f.name, locale), count: nodeIds(f.id).length, date: f.createdAt })),
		];
		items.sort((a, b) => {
			const byName = collator.compare(a.name, b.name);
			return (sort.col === "name" ? byName : sort.col === "props" ? a.count - b.count : a.date.localeCompare(b.date)) * sort.dir || byName || a.id.localeCompare(b.id);
		});
		return items.map((item) => {
			if (item.kind === "source") return <div key={item.id} {...dropProps(parentId)}>{renderSource(item.source, depth)}</div>;
			const folder = item.folder;
			const open = search ? !collapsedForSearch?.has(folder.id) : expanded.has(folder.id);
			const members = nodeIds(folder.id);
			const empty = members.length === 0;
			const selectedCount = members.filter((id) => selection.has(id)).length;
			const entryCheck = sourceSelection ? folderEntryCheck(directory, folder.id, sourceSelection) : undefined;
			const hasChildren = state.folders.some((f) => !f.trashedAt && f.parentId === folder.id && visibleFolder(f.id)) || groups.some((g) => parentOf(g) === folder.id);
			return <div key={folder.id} data-testid={`source-folder-${folder.id}`} {...treeBranchLayout()} {...dropProps(folder.id)}>
				<SourceDragRow {...chainRow(["folder", folder.id], depth, open)} kind="folder" id={folder.id} name={folder.name} enabled={Boolean(onAction)} data-testid={`folder-row-${folder.id}`}
					data-drop-active={dropTarget === folder.id}
					{...treeRowLayout({ depth, className: `relative transition-colors ${dropTarget === folder.id ? "bg-accent/50" : ""}`,
						// Inline: the unlayered global `* { border-color }` outranks
						// Tailwind's transparent border, which drew this slot full width.
						style: { paddingLeft: 12 + depth * 36, borderBottom: "1px solid transparent" } })}>
					{/* An open folder's contents are framed top AND bottom (owner,
					    polish round): a rule under the folder row starting at the
					    rail, like every rule between its items. */}
					{open && hasChildren && <TreeSeparator data-testid={`folder-head-separator-${folder.id}`} outside inset={(depth + 1) * 36 + 1} />}
					<TreeCheckbox aria-label={t(sourceSelection ? "graph.select.folder" : "graph.select.folder.contents", { name: folder.name })} data-testid={`folder-checkbox-${folder.id}`}
						checked={entryCheck?.checked ?? (empty ? emptySelected.has(folder.id) : selectedCount === members.length)}
						indeterminate={entryCheck?.indeterminate ?? (selectedCount > 0 && selectedCount < members.length)}
						onChange={(e) => {
							const checked = e.target.checked;
							if (entryCheck) onToggleFolder(folder.id, checked);
							else if (!empty) onToggleNodes(members, checked);
							else setEmptySelected(previous => {
								const next = new Set(previous);
								if (checked) next.add(folder.id); else next.delete(folder.id);
								return next;
							});
						}} />
					<TreeDisclosure plain open={open} aria-label={t("graph.expand.folder", { name: folder.name })} data-testid={`folder-toggle-${folder.id}`}
						onClick={() => onToggleExpanded(folder.id)} />
					<button type="button" data-source-icon data-testid={`folder-icon-${folder.id}`} aria-expanded={open} aria-label={t("graph.expand.folder", { name: folder.name })}
						onClick={() => onToggleExpanded(folder.id)} className="flex h-5 w-3.5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
						{open ? <FolderOpenIcon className="size-3.5 shrink-0" /> : <FolderIcon className="size-3.5 shrink-0" />}
					</button>
					{onAction ? <EditableSourceName name={folder.name} emptyLabel={item.name} onSave={(name) => onAction({ action: "rename-folder", id: folder.id, name })} />
						: <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.name}</span>}
					{onAction && <button type="button" title={t("main.moveToTrash")} aria-label={`${t("main.moveToTrash")} · ${item.name}`}
						data-testid={`trash-source-folder-${folder.id}`} className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
						onClick={() => void changeLocation(folder.id, "trash")}><Trash2Icon className="size-3.5" /></button>}
					<TreeCell widthClassName="w-14" align="right" className="text-xs tabular-nums text-muted-foreground">{members.length}</TreeCell>
					<TreeCell widthClassName="w-20" align="right" className="text-xs tabular-nums text-muted-foreground">{folder.createdAt.slice(0, 10)}</TreeCell>
				</SourceDragRow>
				{open && hasChildren && <TreeGuide selectionColumn through depth={depth} data-testid={`folder-thread-${folder.id}`} />}
				{open && renderLevel(folder.id, depth + 1)}
				<TreeSeparator data-testid={`folder-separator-${folder.id}`} inset={depth === 0 ? 0 : depth * 36 + 1} />
			</div>;
		});
	};
	return <div className="flex flex-1 flex-col" onDragStart={(event) => {
		try {
			const item = JSON.parse(event.dataTransfer.getData(DRAG_TYPE));
			if (item && (item.kind === "source" || item.kind === "folder") && typeof item.id === "string") setDraggedItem(item);
		} catch { /* An unrelated native text/file drag is not an organization move. */ }
	}} onDragEnd={() => { setDropTarget(undefined); setDraggedItem(undefined); }}>
		<div>{renderLevel(null, 0)}{showLibrary && <LibrarySourceBranch query={query} />}</div>
		{onAction && <div data-testid="source-root-drop" aria-label={t("graph.move.outside.folders")} data-drop-active={dropTarget === null}
			className={`min-h-16 flex-1 transition-colors ${dropTarget === null ? "bg-accent/30" : ""}`} {...dropProps(null)} />}
		{onAction && <section className="border-t border-border/60 px-3 py-2">
			<button type="button" aria-expanded={trashOpen} data-testid="source-folder-trash" className="text-sm text-muted-foreground hover:text-foreground"
				onClick={() => setTrashOpen(!trashOpen)}>{t("graph.trashCount", { n: trashCount })}</button>
			{trashOpen && trashCount === 0 && <p className="mt-1 text-xs text-muted-foreground">{t("graph.trashEmpty")}</p>}
			{trashOpen && trashCount > 0 && <ul className="mt-1 space-y-1">
			{sourceTrash.map((entry) => <li key={entry.mutationId} data-testid={`source-trash-${entry.mutationId}`} className="flex flex-wrap items-center gap-2 py-1 text-sm">
				<div className="min-w-40 flex-1">
					<div className="font-medium">{t("graph.sourceTrashBatch", { n: entry.sourceCount })}</div>
					<div className="break-words text-xs text-muted-foreground">{entry.sourceNames.join("、")}{entry.sourceCount > entry.sourceNames.length ? "…" : ""}</div>
					<div className="text-xs text-muted-foreground">
						<time dateTime={entry.at}>{new Date(entry.at).toLocaleString(locale, {
							year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Shanghai",
						})}</time> {t("graph.trashTimeZone")} · {t("graph.sourceTrashNodes", { n: entry.nodeCount })} · {t("graph.trashChainCount", { n: entry.chainCount })}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-2 px-2 text-xs">
					<button type="button" className="hover:underline" data-testid={`restore-source-trash-${entry.mutationId}`} onClick={() => void changeSourceTrash(entry, true)}>{t("graph.trashRestore")}</button>
					<button type="button" className="text-destructive hover:underline" data-testid={`purge-source-trash-${entry.mutationId}`} onClick={() => void changeSourceTrash(entry, false)}>{t("graph.trashPurge")}</button>
				</div>
			</li>)}
			{trashRoots.map((folder) => <li key={folder.id} className="flex min-h-8 items-center gap-2 text-sm">
				<FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
				<span className="min-w-0 flex-1 truncate">{folderDisplayName(folder.name, locale)}</span>
				<FolderTrashActions id={folder.id} onRestore={() => void changeLocation(folder.id, "restore")} onPurge={() => setPurging(folder)} />
			</li>)}</ul>}
			{folderFailure && <p role="alert" className="text-xs text-error">{folderFailure}</p>}
			<DeleteFolderDialog folder={purging} onClose={() => setPurging(null)} onDeleted={({ graphRevision }) => {
				setPurging(null);
				window.dispatchEvent(new CustomEvent("lh:graph-revision", { detail: { revision: graphRevision } }));
			}} />
		</section>}
	</div>;
}
