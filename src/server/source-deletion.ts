import { deleteSourcesTraces, stripSourcesTraces, type ChatDeleteMode } from "../core/graph-deletion.ts";
import { newGraphMutationId, type SourceDeletionMutation } from "../core/graph-mutations.ts";
import { findSourceTrash, listSourceTrash, purgeSourceTrash, recordSourceRestore, restoreSourceTrash, type SourceTrashEntry } from "../core/source-trash.ts";
import { applyOrganizationAction, type OrganizationAction, type SourceDirectory } from "../core/source-organization.ts";
import { folderAndDescendants, folderDeletionScope } from "../core/session-folders.ts";
import { abortExtraction } from "../agent/subagents/extraction.ts";
import { fireJobAbort } from "../agent/subagents/aborts.ts";
import { stores } from "./stores.ts";
import { sourceDirectory } from "./source-organization.ts";
import { moveChat } from "./chats.ts";
import { abortTurn, clearTurnFailure } from "./turn-runs.ts";
import { discardChatDeliveries } from "./jobs.ts";
import { sideChats } from "./side-chat.ts";
import { graphRevision } from "./graph.ts";

export class SourceDeletionError extends Error {
	constructor(message: string, public status = 400, public code = "invalid_source_deletion") { super(message); }
}
export interface SourceDeletionRequest { sourceIds: string[]; folderIds: string[]; deleteSessions: boolean }
export function parseSourceDeletion(raw: unknown): SourceDeletionRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SourceDeletionError("Invalid source deletion request.");
	const r = raw as Record<string, unknown>;
	const ids = (value: unknown) => {
		if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && id.length > 0)) throw new SourceDeletionError("Source and folder IDs must be arrays of non-empty strings.");
		return [...new Set(value)] as string[];
	};
	if (typeof r.deleteSessions !== "boolean") throw new SourceDeletionError("Session deletion must be explicitly selected or declined.");
	const result = { sourceIds: ids(r.sourceIds), folderIds: ids(r.folderIds), deleteSessions: r.deleteSessions };
	if (!result.sourceIds.length && !result.folderIds.length) throw new SourceDeletionError("Select at least one source or folder.");
	return result;
}

export type SourceDirectoryWithTrash = SourceDirectory & { sourceTrash: SourceTrashEntry[] };

export function sourceTrash() {
	return listSourceTrash(stores.graphStore);
}

export function readSourceDeletionDirectory(): SourceDirectoryWithTrash {
	const directory = sourceDirectory.read();
	const trashed = new Set(stores.chatStore.listChats().filter((chat) => chat.trashedAt).map((chat) => chat.id));
	return { ...directory, sources: directory.sources.filter((entry) => !trashed.has(entry.id)), sourceTrash: sourceTrash() };
}

/** Snapshot and remove a selected batch in one synchronous stretch. */
export function deleteSources(raw: unknown): SourceDirectoryWithTrash & { graphRevision: number } {
	const request = parseSourceDeletion(raw);
	const directory = readSourceDeletionDirectory();
	const selected = new Set(request.sourceIds);
	const targets = directory.sources.filter((source) => selected.has(source.id));
	const sourceIds = targets.map((source) => source.id);
	for (const id of request.sourceIds) abortExtraction(id);

	const { graphStore, sourceOrganizationStore } = stores;
	const snapshot = stripSourcesTraces(graphStore, new Set(sourceIds));
	const notesSources = graphStore.readSources().filter((source) => selected.has(source.id));
	if (notesSources.length) graphStore.deleteSources(new Set(notesSources.map((source) => source.id)));
	const mutationId = newGraphMutationId();
	const trashedChatIds = request.deleteSessions ? targets.filter((source) => source.kind === "chat")
		.map((source) => source.id).filter((id) => moveChat(id, "trash", mutationId)?.trashedWith === mutationId) : [];

	// Only removed entries lose their place. Conversations keep theirs, kept or
	// binned (a binned chat returns to its folder, same as the sidebar bin).
	const state = directory.organization;
	const chatIds = new Set(targets.filter((source) => source.kind === "chat").map((source) => source.id));
	const removed = new Set(request.sourceIds.filter((id) => !chatIds.has(id)));
	const placements = Object.fromEntries(Object.entries(state.placements).filter(([id]) => removed.has(id)));
	if (Object.keys(placements).length) {
		state.placements = Object.fromEntries(Object.entries(state.placements).filter(([id]) => !removed.has(id)));
		sourceOrganizationStore.write(state);
	}
	if (sourceIds.length) {
		const record: SourceDeletionMutation = {
			id: mutationId, kind: "delete-sources", at: new Date().toISOString(), sourceIds,
			...(sourceIds.length === 1 ? { sourceId: sourceIds[0] } : {}),
			sourceLabels: Object.fromEntries(targets.map((source) => [source.id, source.label ?? source.id])),
			...snapshot, notesSources, placements, trashedChatIds,
		};
		graphStore.appendMutation!(record);
	}
	if (request.deleteSessions) {
		// The existing folder operation also covers descendants. Process a
		// selected parent first so each selected subtree enters the bin once.
		const folderIds = new Set(request.folderIds);
		for (const folder of state.folders) {
			if (!folder.trashedAt && folderIds.has(folder.id) && !state.folders.some((ancestor) =>
				ancestor.id !== folder.id && folderIds.has(ancestor.id) && folderAndDescendants(state, ancestor.id).includes(folder.id))) {
				trashFolderWithSessions(folder.id);
			}
		}
	}
	return { ...readSourceDeletionDirectory(), graphRevision: graphRevision() };
}

function batchChats(record: SourceDeletionMutation) {
	return record.trashedChatIds.filter((id) => {
		const chat = stores.chatStore.getChat(id);
		return chat?.trashedAt && chat.trashedWith === record.id;
	});
}

export function restoreSourceTrashEntry(id: string) {
	const { graphStore, sourceOrganizationStore } = stores;
	const restored = restoreSourceTrash(graphStore, id);
	if (!restored) return null;
	const { record, restoredNodeIds, restoredChainIds } = restored;
	if (Object.keys(record.placements).length) {
		const state = sourceOrganizationStore.read();
		const folders = new Set(state.folders.map((folder) => folder.id));
		state.placements = { ...state.placements, ...Object.fromEntries(Object.entries(record.placements).map(([sourceId, placement]) => [
			sourceId, { ...placement, folderId: placement.folderId !== null && folders.has(placement.folderId) ? placement.folderId : null },
		])) };
		sourceOrganizationStore.write(state);
	}
	for (const chatId of batchChats(record)) moveChat(chatId, "restore");
	recordSourceRestore(graphStore, id, restoredNodeIds, restoredChainIds);
	return { ...readSourceDeletionDirectory(), restoredNodeIds, restoredChainIds, graphRevision: graphRevision() };
}

export function purgeSourceTrashEntry(id: string) {
	const record = findSourceTrash(stores.graphStore, id);
	if (!record) return null;
	purgeChatRecords(batchChats(record), "preserve-graph");
	purgeSourceTrash(stores.graphStore, id);
	return { ...readSourceDeletionDirectory(), graphRevision: graphRevision() };
}

type FolderAction = Extract<OrganizationAction, { action: "delete-folder" | "restore-folder" | "purge-folder" }>;

function changeFolderState(directory: SourceDirectory, action: FolderAction) {
	return applyOrganizationAction(directory.organization, action, new Set(), { id: action.id, createdAt: new Date().toISOString() });
}

export function trashFolderWithSessions(folderId: string) {
	const directory = sourceDirectory.read();
	const targets = folderDeletionScope(directory, folderId);
	if (!targets) throw new SourceDeletionError("找不到这个文件夹。", 404, "not_found");
	const state = changeFolderState(directory, { action: "delete-folder", id: folderId });
	const folders = new Set(targets.folderIds);
	const chats = new Set(targets.chatIds);
	const trashedChatIds = targets.chatIds.filter((id) => {
		const chat = moveChat(id, "trash", folderId);
		return chat?.trashedWith === folderId;
	});
	// Notes and other non-session placements stay accessible at the parent.
	for (const [id, placement] of Object.entries(state.placements)) {
		if (!chats.has(id) && placement.folderId !== null && folders.has(placement.folderId)) placement.folderId = targets.parentId;
	}
	stores.sourceOrganizationStore.write(state);
	return { ...sourceDirectory.read(), trashedChatIds };
}

function folderTrash(directory: SourceDirectory, folderId: string) {
	const folder = directory.organization.folders.find((entry) => entry.id === folderId);
	if (!folder?.trashedAt || directory.organization.folders.some((parent) => parent.id === folder.parentId && parent.trashedAt)) {
		throw new SourceDeletionError("回收站里没有这个文件夹。", 404, "not_found");
	}
	const ids = new Set(folderAndDescendants(directory.organization, folderId));
	return stores.chatStore.listChats().filter((chat) => chat.trashedAt && chat.trashedWith && ids.has(chat.trashedWith)).map((chat) => chat.id);
}

export function restoreFolderWithSessions(folderId: string) {
	const directory = sourceDirectory.read();
	const chatIds = folderTrash(directory, folderId);
	for (const id of chatIds) moveChat(id, "restore");
	stores.sourceOrganizationStore.write(changeFolderState(directory, { action: "restore-folder", id: folderId }));
	return { ...sourceDirectory.read(), restoredChatIds: chatIds };
}

/** Permanently remove only the sessions that entered the bin with this folder. */
export function deleteFolderWithSessions(folderId: string, mode: ChatDeleteMode) {
	if (mode !== "preserve-graph" && mode !== "delete-nodes") throw new SourceDeletionError('mode must be "preserve-graph" or "delete-nodes"', 400, "bad_mode");
	const directory = sourceDirectory.read();
	const chatIds = folderTrash(directory, folderId);
	const state = changeFolderState(directory, { action: "purge-folder", id: folderId });
	purgeChatRecords(chatIds, mode);
	for (const id of chatIds) delete state.placements[id];
	stores.sourceOrganizationStore.write(state);
	return { ...sourceDirectory.read(), graphRevision: graphRevision(), deletedChatIds: chatIds };
}

function purgeChatRecords(chatIds: string[], mode: ChatDeleteMode) {
	for (const id of chatIds) {
		abortTurn(id);
		abortExtraction(id);
		sideChats.stopAll(id);
		for (const job of stores.jobStore.listJobs(id)) fireJobAbort(job.id);
	}
	deleteSourcesTraces(stores.graphStore, new Set(chatIds), mode);
	for (const id of chatIds) {
		stores.jobStore.deleteJobsForChat(id);
		stores.chatStore.deleteChat(id);
		discardChatDeliveries(id);
		clearTurnFailure(id);
	}
}
