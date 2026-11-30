import type { ChatKind } from "./contracts/chat.ts";
import { folderAndDescendants } from "./session-folders.ts";

/** Source organization is presentation metadata, never graph/extraction identity.
 * A source has one parent; folders have stable IDs independent of names/paths. */
export interface SourceFolder {
	id: string;
	name: string;
	parentId: string | null;
	createdAt: string;
	trashedAt?: string;
	/** Original picker-relative directory, retained through renames/moves. */
	importPath?: string;
}
export interface SourcePlacement {
	folderId: string | null;
	/** Imported-file display override only; chat titles live in ChatStore. */
	name?: string;
}
export interface SourceOrganization {
	version: number;
	folders: SourceFolder[];
	placements: Record<string, SourcePlacement>;
	unreadableCount?: number;
}
export interface SourceEntry {
	id: string;
	kind: "chat" | "notes" | "missing";
	/** Read projection only; session records remain the source of truth. */
	chatKind?: ChatKind;
	label: string | null;
	createdAt: string | null;
	filePath?: string;
}
export interface SourceDirectory {
	organization: SourceOrganization;
	sources: SourceEntry[];
	trashedFolders?: SourceFolder[];
}

export function activeSourceOrganization(organization: SourceOrganization): SourceOrganization {
	return organization.folders.some((folder) => folder.trashedAt)
		? { ...organization, folders: organization.folders.filter((folder) => !folder.trashedAt) }
		: organization;
}

/** Chains browsing and practice picking share the live source inventory. */
export function chainSourceDirectory(directory: SourceDirectory): SourceDirectory {
	const { organization } = directory;
	const trashedFolders = directory.trashedFolders ?? organization.folders.filter((folder) => folder.trashedAt);
	const trashedIds = new Set(trashedFolders.map((folder) => folder.id));
	return {
		organization: activeSourceOrganization(organization),
		trashedFolders,
		sources: directory.sources.filter((source) => source.chatKind !== "practice"
			&& !trashedIds.has(placementOf(organization, source.id)?.folderId ?? "")),
	};
}
export type OrganizationAction =
	| { action: "create-folder"; name: string; parentId: string | null }
	| { action: "rename-folder"; id: string; name: string }
	| { action: "rename-source"; id: string; name: string }
	| { action: "move"; kind: "source" | "folder"; id: string; parentId: string | null }
	| { action: "delete-folder" | "restore-folder" | "purge-folder"; id: string };

export const emptySourceOrganization = (): SourceOrganization => ({ version: 1, folders: [], placements: {} });
export const placementOf = (state: SourceOrganization, id: string): SourcePlacement | undefined =>
	Object.hasOwn(state.placements, id) ? state.placements[id] : undefined;

export function folderIsEmpty(state: SourceOrganization, id: string, sourceIds: ReadonlySet<string>): boolean {
	return !state.folders.some((f) => f.parentId === id)
		&& ![...sourceIds].some((sourceId) => placementOf(state, sourceId)?.folderId === id);
}

/** Also used to validate drops server-side, including stale/crafted clients. */
export function canMoveFolder(state: SourceOrganization, id: string, parentId: string | null): boolean {
	const seen = new Set<string>([id]);
	for (let next = parentId; next !== null;) {
		if (seen.has(next)) return false;
		seen.add(next);
		const folder = state.folders.find((f) => f.id === next);
		if (!folder) return false;
		next = folder.parentId;
	}
	return true;
}

export function splitSourceOrganization(raw: unknown) {
	const r = raw as { version: number; folders: SourceFolder[]; placements: Record<string, SourcePlacement> };
	if (!r || typeof r !== "object" || typeof r.version !== "number" || !Array.isArray(r.folders)
		|| !r.placements || typeof r.placements !== "object" || Array.isArray(r.placements)) {
		throw new Error("资料组织文件的版本、文件夹或归属表格式不对。");
	}
	const candidates = new Map<string, SourceFolder>();
	for (const f of r.folders) {
		if (!f || typeof f.id !== "string" || !f.id || candidates.has(f.id) || typeof f.name !== "string"
			|| (f.parentId !== null && typeof f.parentId !== "string") || typeof f.createdAt !== "string"
			|| (f.trashedAt !== undefined && typeof f.trashedAt !== "string")
			|| (f.importPath !== undefined && typeof f.importPath !== "string")) continue;
		candidates.set(f.id, f);
	}
	const readable = new Map<string, boolean>();
	for (const id of candidates.keys()) {
		const chain = new Set<string>();
		let current: string | null = id;
		while (current !== null && candidates.has(current) && !readable.has(current) && !chain.has(current)) {
			chain.add(current);
			current = candidates.get(current)!.parentId;
		}
		const valid = current === null || readable.get(current) === true;
		for (const member of chain) readable.set(member, valid);
	}
	const folders = [...candidates.values()].filter((folder) => readable.get(folder.id));
	const goodFolders = new Set(folders);
	const folderSlots = r.folders.map((folder) => goodFolders.delete(folder));
	const placementEntries = Object.entries(r.placements);
	const goodPlacements = placementEntries.filter(([, p]) => p && typeof p === "object"
		&& (p.folderId === null || readable.get(p.folderId) === true)
		&& (p.name === undefined || typeof p.name === "string"));
	const placements = Object.fromEntries(goodPlacements);
	const unreadableCount = r.folders.length - folders.length + placementEntries.length - goodPlacements.length;
	const organization: SourceOrganization = {
		version: r.version, folders, placements, ...(unreadableCount ? { unreadableCount } : {}),
	};
	return { raw: r, organization, folderSlots };
}

export function parseSourceOrganization(raw: unknown): SourceOrganization {
	return splitSourceOrganization(raw).organization;
}

export function parseOrganizationAction(raw: unknown): OrganizationAction {
	if (!raw || typeof raw !== "object") throw new Error("Invalid source organization action.");
	const r = raw as Record<string, unknown>;
	const id = () => { if (typeof r.id !== "string" || !r.id) throw new Error("A source or folder ID is required."); return r.id; };
	const name = () => { if (typeof r.name !== "string") throw new Error("Name must be a string."); return r.name.trim(); };
	const parent = () => { if (r.parentId !== null && typeof r.parentId !== "string") throw new Error("Invalid parent folder."); return r.parentId; };
	switch (r.action) {
		case "create-folder": return { action: r.action, name: name(), parentId: parent() };
		case "rename-folder": return { action: r.action, id: id(), name: name() };
		case "rename-source": return { action: r.action, id: id(), name: name() || "未命名" };
		case "delete-folder": case "restore-folder": case "purge-folder":
			throw new Error("Use the folder recycle bin endpoint.");
		case "move":
			if (r.kind !== "source" && r.kind !== "folder") throw new Error("Invalid move kind.");
			return { action: r.action, id: id(), kind: r.kind, parentId: parent() };
		default: throw new Error("Unknown source organization action.");
	}
}

/** Operation-based updates preserve unrelated edits; no whole-state client writes. */
export function applyOrganizationAction(state: SourceOrganization, action: Exclude<OrganizationAction, { action: "rename-source" }>,
	sourceIds: ReadonlySet<string>, newFolder: { id: string; createdAt: string }): SourceOrganization {
	const next = structuredClone(state);
	if ("parentId" in action && action.parentId !== null && !next.folders.some((f) => f.id === action.parentId)) throw new Error("Parent folder no longer exists.");
	if (action.action === "create-folder") {
		next.folders.push({ ...newFolder, name: action.name, parentId: action.parentId });
		return next;
	}
	if (action.action === "move" && action.kind === "source") {
		if (!sourceIds.has(action.id)) throw new Error("Source no longer exists.");
		next.placements = { ...next.placements, [action.id]: { ...placementOf(next, action.id), folderId: action.parentId } };
		return next;
	}
	const folder = next.folders.find((f) => f.id === action.id);
	if (!folder) throw new Error("Folder no longer exists.");
	if (action.action === "rename-folder") folder.name = action.name;
	else if (action.action === "move") {
		if (!canMoveFolder(next, action.id, action.parentId)) throw new Error("A folder cannot be moved into itself or its descendants.");
		folder.parentId = action.parentId;
	} else {
		const subtree = new Set(folderAndDescendants(next, folder.id));
		if (action.action === "delete-folder") {
			for (const child of next.folders) if (subtree.has(child.id)) child.trashedAt ??= newFolder.createdAt;
		} else if (action.action === "restore-folder") {
			for (const child of next.folders) if (subtree.has(child.id)) delete child.trashedAt;
		} else {
			next.folders = next.folders.filter((f) => !subtree.has(f.id));
			for (const placement of Object.values(next.placements)) {
				if (placement.folderId !== null && subtree.has(placement.folderId)) placement.folderId = folder.parentId;
			}
		}
	}
	return next;
}

/** Reconstruct only directories needed by eligible files. Associations follow
 * stable folder IDs, not current names/parents; existing placements always win. */
export function placeImportedSource(state: SourceOrganization, sourceId: string, filePath: string,
	makeFolder: () => { id: string; createdAt: string }): SourceOrganization {
	if (placementOf(state, sourceId)) return state;
	const next = structuredClone(state);
	const directories = filePath.split("/").slice(0, -1);
	let parentId: string | null = null;
	let start = 0;
	// Reuse the deepest association first. Its original ancestors might have
	// been moved/deleted; do not recreate now-unused empty ancestors.
	for (let i = directories.length - 1; i >= 0; i--) {
		const existing = next.folders.find((f) => !f.trashedAt && f.importPath === directories.slice(0, i + 1).join("/"));
		if (existing) { parentId = existing.id; start = i + 1; break; }
	}
	for (let i = start; i < directories.length; i++) {
		const folder: SourceFolder = { ...makeFolder(), name: directories[i]!, parentId, importPath: directories.slice(0, i + 1).join("/") };
		next.folders.push(folder);
		parentId = folder.id;
	}
	next.placements = { ...next.placements, [sourceId]: { folderId: parentId } };
	return next;
}
