/**
 * ChatStore — the fs JSON adapter (one file per chat in data/chats/).
 *
 * Implements core/ports.ts ChatStore; the record shapes live in
 * core/contracts.ts (ChatRecord/ChatSummary). Idioms: sync fs, tiny
 * records, id-guarded filenames, JSON with tab indentation. Wired in the
 * composition root (src/server/stores.ts); nothing else constructs it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isLessonCompleted, isPracticeCompleted, type CallUsage, type ChatRecord, type ChatSettings, type ChatSummary, type ExtractionRunUsage, type ImageSnapshot, type LessonMemory, type PlanTree, type SideChatThread, type TurnUsage } from "../core/contracts.ts";
import { CURRENT_CHAT_VERSION } from "../core/contracts.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { activeProblemOf, danglingQuestionOf } from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import { sessionFileNames } from "../core/session-files.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists, StoreFileError } from "./read-file.ts";

interface CachedChatEntry {
	mtimeMs: number;
	size: number;
	record: ChatRecord;
	summary?: ChatSummary;
	summaryWithFiles?: ChatSummary;
}

const chatCache = new Map<string, CachedChatEntry>();

function chatFile(id: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid chat id: ${id}`);
	return path.join(/* turbopackIgnore: true */ PATHS.chats, `${id}.json`);
}

/** THE SILENCE LAW (push S6, 2026-10-02): chats-changed announces ONLY
 *  list-SHAPE mutations — createChat, renameChat, deleteChat (below,
 *  each emits post-write). The content writers (saveMessages,
 *  appendTurnUsage, appendExtractionUsage, saveSettings, saveTree) are
 *  DELIBERATELY SILENT: saveMessages fires per turn-persist and would
 *  spam the bus, and every list-visible change it causes (title, order,
 *  phase, busy, pendingQuestion) is already announced by turn-started /
 *  turn-settled, which the sidebar refetches on. Silence here is law,
 *  not oversight. */
function createChat(title: string, kind?: "practice", language?: import("../core/contracts/language.ts").LanguageContext): ChatRecord {
	const now = new Date().toISOString();
	const record: ChatRecord = {
		id: `chat_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
		title: title.trim() || "Untitled session",
		createdAt: now,
		updatedAt: now,
		messages: [],
		...(language === undefined ? {} : { language }),
		// Practice sessions carry the marker; teach stays ABSENT (absence
		// reads as teach — pre-practice records never migrate).
		...(kind === "practice" ? { kind: "practice" as const } : {}),
	};
	fs.mkdirSync(PATHS.chats, { recursive: true });
	writeChat(record);
	emit("chats-changed", {});
	return { ...record, version: CURRENT_CHAT_VERSION }; // the in-memory twin of what landed on disk
}

/** A lesson taught on a phone keeps the phone's id, so later syncs find it again. */
export function importChat({ id, title, createdAt }: Pick<ChatRecord, "id" | "title" | "createdAt">): ChatRecord {
	const record: ChatRecord = { id, title: title.trim() || "Untitled session", createdAt, updatedAt: createdAt, messages: [] };
	fs.mkdirSync(PATHS.chats, { recursive: true });
	writeChat(record);
	emit("chats-changed", {});
	return record;
}

/** Stamp unstamped and older records lazily. Preserve a newer stamp and
 * the record's additional fields when a known field is updated. */
function writeChat(record: ChatRecord): void {
	const file = chatFile(record.id);
	const version = Math.max(typeof record.version === "number" ? record.version : CURRENT_CHAT_VERSION, CURRENT_CHAT_VERSION);
	writeFileAtomicSync(file, JSON.stringify({ ...record, version }, null, "\t"), { allowInPlaceFallback: true });
	chatCache.delete(file);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateParsedChat(id: string, file: string, parsed: unknown): ChatRecord {
	if (!isJsonObject(parsed)) {
		console.error(`[chat ${id}] expected a JSON object — refusing to read it`);
		throw new StoreFileError(file, "内容格式不对：不是 JSON 对象");
	}
	const v = parsed.version;
	if (typeof v === "number" && v > CURRENT_CHAT_VERSION) {
		console.error(`[chat ${id}] record stamped with schema version ${v} > ${CURRENT_CHAT_VERSION} — refusing to read it`);
		throw new StoreFileError(file, `版本过新（v${v} > v${CURRENT_CHAT_VERSION}）`);
	}
	if (!Array.isArray(parsed.messages)) {
		console.error(`[chat ${id}] malformed messages: expected an array — refusing to read it`);
		throw new StoreFileError(file, "messages 字段格式不对");
	}
	const { sideChats } = parsed;
	if (sideChats !== undefined && (!Array.isArray(sideChats) || !sideChats.every((thread) =>
		isJsonObject(thread) && Array.isArray(thread.messages) && thread.messages.every(isJsonObject)
	))) {
		console.error(`[chat ${id}] malformed sideChats: expected thread objects with arrays of message objects — refusing to read it`);
		throw new StoreFileError(file, "sideChats 字段格式不对");
	}
	return parsed as unknown as ChatRecord;
}

function readChatCached(id: string): CachedChatEntry | null {
	const file = chatFile(id);
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch (error) {
		chatCache.delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new StoreFileError(file, error instanceof Error ? error.message : String(error));
	}
	const hit = chatCache.get(file);
	if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
		return hit;
	}
	let parsed: unknown;
	try {
		parsed = readJsonIfExists(file);
	} catch (error) {
		chatCache.delete(file);
		throw error;
	}
	if (parsed === undefined) {
		chatCache.delete(file);
		return null;
	}
	let record: ChatRecord;
	try {
		record = validateParsedChat(id, file, parsed);
	} catch (error) {
		chatCache.delete(file);
		throw error;
	}
	const entry: CachedChatEntry = { mtimeMs: stat.mtimeMs, size: stat.size, record };
	chatCache.set(file, entry);
	return entry;
}

function getChat(id: string): ChatRecord | null {
	const entry = readChatCached(id);
	return entry ? { ...entry.record } : null;
}

/** Read canonical saved records for session evidence, without the list view's
 * mkdir, UI folds, or cache side effects. Null is a coverage gap, not an empty
 * chat. Do not follow symlinks or read anything referenced inside a record. */
export async function* readSavedChatsForEvidence(
	maxFileBytes: number,
	signal: AbortSignal,
	options?: { sessionId?: string; ordered?: boolean },
): AsyncGenerator<ChatRecord | null> {
	signal.throwIfAborted();
	let directory: fs.Dir;
	try {
		const info = await fs.promises.lstat(/* turbopackIgnore: true */ PATHS.chats);
		if (!info.isDirectory()) throw new Error("Saved sessions path is not a directory");
		directory = await fs.promises.opendir(/* turbopackIgnore: true */ PATHS.chats);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	async function* candidates() {
		for await (const entry of directory) {
			signal.throwIfAborted();
			if (!entry.name.endsWith(".json")) continue;
			const id = entry.name.slice(0, -5);
			if (options?.sessionId === undefined || id === options.sessionId) yield { id, isFile: entry.isFile() };
		}
	}
	const entries = options?.ordered
		? (await Array.fromAsync(candidates())).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		: candidates();
	for await (const { id, isFile } of entries) {
		signal.throwIfAborted();
		yield isFile && /^[A-Za-z0-9_-]+$/.test(id) ? await readEvidenceFile(id, maxFileBytes, signal) : null;
	}
}

async function readEvidenceFile(id: string, maxFileBytes: number, signal: AbortSignal): Promise<ChatRecord | null> {
	try {
		const file = await fs.promises.open(
			/* turbopackIgnore: true */ chatFile(id),
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
		);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > maxFileBytes) return null;
			const bytes = Buffer.allocUnsafe(stat.size + 1);
			let length = 0;
			while (length < bytes.length) {
				signal.throwIfAborted();
				const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
				if (!bytesRead) break;
				length += bytesRead;
			}
			if (length !== stat.size) return null;
			signal.throwIfAborted();
			const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))) as unknown;
			if (!isJsonObject(parsed)) return null;
			const record = parsed as unknown as ChatRecord;
			const { sideChats } = parsed;
			if (
				record.id !== id
				|| typeof record.title !== "string"
				|| typeof record.createdAt !== "string"
				|| typeof record.updatedAt !== "string"
				|| !Array.isArray(record.messages)
				|| (record.version !== undefined && (!Number.isInteger(record.version) || record.version < 1 || record.version > CURRENT_CHAT_VERSION))
				|| (sideChats !== undefined && (!Array.isArray(sideChats) || !sideChats.every((thread) =>
					isJsonObject(thread) && Array.isArray(thread.messages) && thread.messages.every(isJsonObject)
				)))
			) {
				return null;
			}
			return record;
		} finally {
			await file.close();
		}
	} catch {
		signal.throwIfAborted();
		return null;
	}
}

function buildChatSummary(entry: CachedChatEntry, includeFileNames: boolean): ChatSummary {
	if (includeFileNames && entry.summaryWithFiles) return { ...entry.summaryWithFiles };
	if (!includeFileNames && entry.summary) return { ...entry.summary };
	const record = entry.record;
	if (typeof record.updatedAt !== "string") {
		console.error(`[chat ${record.id}] expected updatedAt to be a string — skipping summary`);
		throw new StoreFileError(chatFile(record.id), "updatedAt 字段不是字符串");
	}
	const { messages, tree, turns, extractions, imageSnapshots: _imageSnapshots, sideChats: _sideChats, memory: _memory, ...summary } = record;
	const practiceCompleted = isPracticeCompleted(record);
	const base: ChatSummary = {
		...summary,
		kind: summary.kind ?? "teach",
		messageCount: messages.length,
		phase: phaseAt3Lh(messages),
		pendingQuestion: danglingQuestionOf(messages) !== null,
		pendingProblem: activeProblemOf(messages) !== null,
		completed: isLessonCompleted(record),
		...(practiceCompleted ? { practiceCompleted: true } : {}),
	};
	entry.summary = base;
	if (!includeFileNames) return { ...base };
	const fileNames = sessionFileNames(messages);
	const withFiles: ChatSummary = fileNames.length ? { ...base, fileNames } : base;
	entry.summaryWithFiles = withFiles;
	return { ...withFiles };
}

function summarizeChats(loadedRecords: ChatRecord[] | undefined, includeUnreadable: boolean): ChatSummary[] {
	let names: string[];
	try {
		names = fs.readdirSync(/* turbopackIgnore: true */ PATHS.chats);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new StoreFileError(PATHS.chats, error instanceof Error ? error.message : String(error));
	}
	return names
		.filter((f) => f.endsWith(".json"))
		.flatMap<ChatSummary>((filename) => {
			const id = filename.slice(0, -5);
			try {
				const entry = readChatCached(id);
				if (entry === null) return [];
				const result = buildChatSummary(entry, includeUnreadable);
				loadedRecords?.push({ ...entry.record });
				return [result];
			} catch (error) {
				console.error(`[chat ${id}] summary read or projection failed:`, error);
				if (!includeUnreadable) return [];
				const file = path.join(PATHS.chats, filename);
				const stat = fs.statSync(file, { throwIfNoEntry: false });
				if (stat === undefined) return [];
				const updatedAt = stat.mtime.toISOString();
				return [{
					id,
					title: `打不开：${filename}`,
					createdAt: updatedAt,
					updatedAt,
					kind: "teach",
					messageCount: 0,
					phase: "probe",
					pendingQuestion: false,
					pendingProblem: false,
					unreadable: error instanceof Error ? error.message : String(error),
				}];
			}
		})
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Readable sessions only: every aggregate (graph, recall, review) reads
 *  these records again, and one broken file must not take those views down. */
function listChats(loadedRecords?: ChatRecord[]): ChatSummary[] {
	return summarizeChats(loadedRecords, false);
}

/** The sidebar's list: unreadable session files appear as "打不开：…" rows. */
export function listChatsWithUnreadable(): ChatSummary[] {
	return summarizeChats(undefined, true);
}

/** Reuse exactly the valid records parsed for the summaries, in summary order. */
export function listChatsWithRecords() {
	const records: ChatRecord[] = [];
	const summaries = listChats(records);
	const byId = new Map(records.map((record) => [record.id, record]));
	return {
		summaries,
		chats: summaries.flatMap(({ id }) => {
			const record = byId.get(id);
			return record === undefined ? [] : [record];
		}),
	};
}

/** Persist the full native message list (the record IS the agent state —
 *  Wave B: replay is state.messages = record.messages). SILENT by the
 *  events law — see the SILENCE LAW comment at createChat. */
function saveMessages(id: string, messages: LhMessage[]): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Side-delivery watermarks are part of the appended native entries,
	// so input + updates commit together without mutating thread history.
	record.messages = messages;
	record.updatedAt = new Date().toISOString();
	writeChat(record);
}

/** A synchronous read/merge/write keeps concurrent worker and turn writes from losing snapshots. */
function saveImageSnapshot(id: string, snapshotId: string, image: ImageSnapshot): void {
	if (!/^[a-f0-9]{64}$/.test(snapshotId)) {
		throw new Error("Invalid image snapshot identity");
	}
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	if (record.imageSnapshots?.[snapshotId]) return;
	record.imageSnapshots = { ...record.imageSnapshots, [snapshotId]: {
		mimeType: image.mimeType, data: image.data, width: image.width, height: image.height,
	} };
	writeChat(record);
}

/** Append one usage entry to the record's turn log — idempotent per
 * turn id: each REQUEST carries its own id, so a replay of the same turn's
 * persist appends once, while continuation turns (which share a response
 *  message id) each keep their usage. */
function appendTurnUsage(id: string, entry: TurnUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.turns = record.turns?.some((t) => t.id === entry.id)
		? record.turns
		: [...(record.turns ?? []), entry];
	writeChat(record);
}

/** Synchronous read-modify-write to backfill real usage onto an already-persisted
 *  assistant message and its turn-usage log entry without clobbering concurrent writes. */
function updateAssistantUsage(
	id: string,
	messageId: string,
	usage: AssistantMessage["usage"],
	turnUsage?: { id: string; model: string; step: CallUsage },
): boolean {
	const record = getChat(id);
	if (!record) return false;
	const msgIndex = record.messages.findIndex((m) => m.id === messageId && m.role === "assistant");
	if (msgIndex < 0) return false;
	const existing = record.messages[msgIndex]! as LhMessage & AssistantMessage;
	const nextMessages = [...record.messages];
	nextMessages[msgIndex] = { ...existing, usage };
	record.messages = nextMessages;
	if (turnUsage) {
		const turns = [...(record.turns ?? [])];
		let turnIndex = turns.findIndex((t) => t.id === turnUsage.id);
		if (turnIndex < 0) turnIndex = turns.findIndex((t) => t.messageId === messageId && t.model === turnUsage.model);
		if (turnIndex >= 0) {
			const entry = turns[turnIndex]!;
			const steps = entry.steps.length > 0 ? [...entry.steps] : [turnUsage.step];
			const zeroIdx = steps.findLastIndex(
				(s) => s.inputTokens === 0 && s.outputTokens === 0 && (s.cacheReadTokens ?? 0) === 0 && (s.cacheWriteTokens ?? 0) === 0,
			);
			steps[zeroIdx >= 0 ? zeroIdx : steps.length - 1] = turnUsage.step;
			turns[turnIndex] = { ...entry, steps };
		} else {
			turns.push({
				id: turnUsage.id,
				messageId,
				at: new Date().toISOString(),
				model: turnUsage.model,
				steps: [turnUsage.step],
			});
		}
		record.turns = turns;
	}
	writeChat(record);
	return true;
}

/** Append one extraction-run usage entry to the record's extractions
 * log — idempotent per startedAt: a retry that reaches the append twice
 * (abort replays) does not double-count spend. */
function appendExtractionUsage(id: string, entry: ExtractionRunUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.extractions = record.extractions?.some((r) => r.startedAt === entry.startedAt)
		? record.extractions
		: [...(record.extractions ?? []), entry];
	writeChat(record);
}

/** Persist the per-chat model/thinking settings — replace-whole (the
 * picker sends the complete object; absent = config defaults). */
function saveSettings(id: string, settings: ChatSettings): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Like saveTree: a settings tweak is not conversation activity, so it
	// deliberately does NOT bump updatedAt (sidebar order must not churn).
	record.settings = settings;
	writeChat(record);
}

/** A manual rename keeps its exact meaning, including a cleared title.
 * Like saveSettings, it leaves updatedAt alone to preserve sidebar order. */
export function renameChat(id: string, title: string, at = new Date().toISOString()): ChatRecord {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.title = title.trim();
	record.titleSource = "user";
	record.titleChangedAt = at;
	writeChat(record);
	emit("chats-changed", {});
	return record;
}

/** Move without deleting transcript, graph contributions or review history.
 * Trashing an archived record keeps its archive marker, so restore returns there. */
export function moveChat(id: string, action: "archive" | "unarchive" | "trash" | "restore", trashedWith?: string, at = new Date().toISOString()): ChatRecord | null {
	const record = getChat(id);
	if (!record) return null;
	if (action === "archive" || action === "unarchive") record.archiveChangedAt = at;
	else record.trashChangedAt = at;
	if (action === "archive") record.archivedAt = at;
	if (action === "unarchive") delete record.archivedAt;
	if (action === "trash") {
		if (record.trashedAt) return record;
		record.trashedAt = at;
		if (trashedWith !== undefined) record.trashedWith = trashedWith;
	}
	if (action === "restore") {
		delete record.trashedAt;
		delete record.trashedWith;
	}
	writeChat(record);
	emit("chats-changed", {});
	return record;
}

/** Automatic naming (session-title.ts). A hand rename always wins: once
 *  titleSource is "user" the automatic title is never written again. */
function saveAutoTitle(id: string, title: string, autoTitle: { topic: string; inputs: number }): void {
	const record = getChat(id);
	if (!record || record.titleSource === "user") return;
	if (record.title === title && record.autoTitle?.topic === autoTitle.topic && record.autoTitle.inputs === autoTitle.inputs) return;
	const changed = record.title !== title;
	record.title = title;
	record.autoTitle = autoTitle;
	writeChat(record);
	if (changed) emit("chats-changed", {});
}

/** Delete the session record file entirely (session-deletion wave 6,
 *  owner 2026-09-22). False when the id is unknown — the route turns that
 *  into a 404. The record's graph traces and jobs are the route's
 *  choreography (core/graph-deletion.ts), not the store's. */
function deleteChat(id: string): boolean {
	const file = chatFile(id);
	try {
		fs.unlinkSync(file);
		chatCache.delete(file);
	} catch (error) {
		chatCache.delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new StoreFileError(file, error instanceof Error ? error.message : String(error));
	}
	removeLeftoverTemps(file);
	emit("chats-changed", {}); // only a real removal — the present-entry law
	return true;
}

/** Persist the session plan tree (plan tools call this in execute). */
function saveTree(id: string, tree: PlanTree): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.tree = tree;
	// Deliberately does NOT bump updatedAt: tree mutations piggyback on the
	// turn's saveMessages, and sidebar ordering shouldn't churn on tree edits.
	writeChat(record);
}

/** Side-question threads (2026-11-02): one synchronous read-modify-write,
 *  so a concurrent turn's saveMessages (which re-reads the record) never
 *  loses a thread and a thread write never loses messages. Null when the
 *  chat is gone (a side answer finishing after session deletion). Silent
 *  and not conversation activity, like saveSettings. */
function updateSideChats(id: string, update: (threads: SideChatThread[]) => SideChatThread[]): SideChatThread[] | null {
	const record = getChat(id);
	if (!record) return null;
	const next = update(record.sideChats ?? []);
	if (next.length > 0) record.sideChats = next;
	else delete record.sideChats;
	writeChat(record);
	return next;
}

/** Structured lesson memory (L1 state board + L2 frozen station summaries):
 *  synchronous read-modify-write so concurrent turn persists never lose memory updates. */
function updateMemory(id: string, update: (memory: LessonMemory | undefined) => LessonMemory): LessonMemory | null {
	const record = getChat(id);
	if (!record) return null;
	const next = update(record.memory);
	record.memory = next;
	writeChat(record);
	return next;
}

export const chatStore: ChatStore = {
	createChat,
	getChat,
	listChats,
	saveMessages,
	saveImageSnapshot,
	saveTree,
	saveSettings,
	renameChat,
	saveAutoTitle,
	deleteChat,
	appendTurnUsage,
	updateAssistantUsage,
	appendExtractionUsage,
	updateSideChats,
	updateMemory,
};
