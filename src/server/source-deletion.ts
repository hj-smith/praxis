import { deleteSourcesTraces, type ChatDeleteMode } from "../core/graph-deletion.ts";
import { applyOrganizationAction, folderIsEmpty, type OrganizationAction, type SourceDirectory } from "../core/source-organization.ts";
import { folderAndDescendants, folderDeletionScope } from "../core/session-folders.ts";
import { abortExtraction, extractionStatuses } from "../agent/subagents/extraction.ts";
import { fireJobAbort } from "../agent/subagents/aborts.ts";
import { stores } from "./stores.ts";
import { sourceDirectory } from "./source-organization.ts";
import { deleteIdleChatRecord, moveChat, runningWorkBlocker } from "./chats.ts";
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

/** A single synchronous deletion stretch, after the same global extraction
 * refusal as the old chains-view deletion. No imports or turns are cancelled.
 * Missing entries are harmless on retry after a partially completed I/O failure. */
export function deleteSources(raw: unknown): SourceDirectory & { graphRevision: number } {
	const request = parseSourceDeletion(raw);
	const directory = sourceDirectory.read(); // validate organization before any destructive write
	const targets = directory.sources.filter((s) => request.sourceIds.includes(s.id));
	if (targets.length && extractionStatuses().length) throw new SourceDeletionError("An extraction is running — try again when the activity dock drains.", 409, "extraction_running");
	if (request.deleteSessions) for (const entry of targets) if (entry.kind === "chat") {
		const blocker = runningWorkBlocker(entry.id);
		if (blocker) throw new SourceDeletionError(blocker.error, blocker.status, blocker.code);
	}
	// Clear the whole selected batch in one graph rewrite. Kept chats lose
	// coverage/checkpoints too, so their unchanged messages can be re-extracted.
	deleteSourcesTraces(stores.graphStore, new Set(targets.map((s) => s.id)), "delete-nodes");
	stores.graphStore.deleteSources(new Set(targets.filter((s) => s.kind === "notes").map((s) => s.id)));
	const removed = new Set(request.sourceIds.filter((id) => !directory.sources.some((s) => s.id === id)));
	for (const entry of targets) {
		if (entry.kind === "chat" && request.deleteSessions) {
			const outcome = deleteIdleChatRecord(entry.id);
			if (!outcome.ok) throw new SourceDeletionError(outcome.error, outcome.status, outcome.code);
			removed.add(entry.id);
		} else if (entry.kind !== "chat") removed.add(entry.id);
	}
	const state = structuredClone(directory.organization);
	state.placements = Object.fromEntries(Object.entries(state.placements).filter(([id]) => !removed.has(id)));
	const remainingSources = new Set(sourceDirectory.read().sources.map((s) => s.id));
	// Bottom-up fixed point: remove selected empty descendants, then their
	// emptied ancestors. Kept conversations and unselected entries block removal.
	let changed = true;
	while (changed) {
		changed = false;
		for (const id of request.folderIds) {
			if (state.folders.some((f) => f.id === id) && folderIsEmpty(state, id, remainingSources)) {
				state.folders = state.folders.filter((f) => f.id !== id);
				state.placements = Object.fromEntries(Object.entries(state.placements).filter(([, p]) => p.folderId !== id));
				changed = true;
			}
		}
	}
	if (JSON.stringify(state) !== JSON.stringify(directory.organization)) stores.sourceOrganizationStore.write(state);
	return { ...sourceDirectory.read(), graphRevision: graphRevision() };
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
		delete state.placements[id];
	}
	stores.sourceOrganizationStore.write(state);
	return { ...sourceDirectory.read(), graphRevision: graphRevision(), deletedChatIds: chatIds };
}
