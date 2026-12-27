/**
 * THE WORD NOTEBOOK (ZX-07, 2026-11-29). A saved word IS a graph node, so it
 * joins the companion review (FSRS), the review groups, drills and stories
 * with no second scheduler. Its provenance is one archived "notebook" chat
 * per target language: review reads that chat's `language`, which makes the
 * node a language item. The notebook file keeps the editable entry, source
 * and recycle bin. Edits to a live node keep its identity and review history.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { PATHS } from "../../config.ts";
import type { GraphNode } from "../core/contracts.ts";
import { mergeEdit } from "../core/phone-merge.ts";
import { chatStore, moveChat } from "../store/chats.ts";
import { graphStore } from "../store/graph.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { deleteGraphNode } from "./graph.ts";
import { reviewView } from "./review.ts";

export interface NotebookSource { title?: string; chatId?: string; url?: string; sourceId?: string }
export interface NotebookEntry {
	id: string;
	word: string;
	lang: string;
	meaning: string;
	sentence?: string;
	/** Kept from a phone entry. */
	phonetic?: string;
	note?: string;
	source?: NotebookSource;
	createdAt: string;
	updatedAt: string;
	deletedAt?: string;
}
interface NotebookFile { version: 1; chats: Record<string, string>; entries: NotebookEntry[] }

const file = () => path.join(PATHS.data, "language", "notebook.json");

let cache: { mtimeMs: number; data: NotebookFile } | undefined;
export function readNotebook(): NotebookFile {
	const target = file();
	if (!fs.existsSync(target)) return { version: 1, chats: {}, entries: [] };
	const { mtimeMs } = fs.statSync(target);
	if (cache?.mtimeMs !== mtimeMs) cache = { mtimeMs, data: JSON.parse(fs.readFileSync(target, "utf8")) as NotebookFile };
	return cache.data;
}
function writeNotebook(data: NotebookFile) {
	fs.mkdirSync(path.dirname(file()), { recursive: true });
	writeFileAtomicSync(file(), JSON.stringify(data, null, 1));
	cache = undefined;
}

/** A failed notebook write must leave the graph alone. If the graph write fails,
 *  put back the previous notebook contents before reporting the error. */
function writeWordChange(data: NotebookFile, previous: NotebookFile, writeGraph: () => void) {
	writeNotebook(data);
	try { writeGraph(); }
	catch (error) {
		writeNotebook(previous);
		throw error;
	}
}

/** The live (not deleted) entry behind a graph node, if it is a saved word. */
export function notebookEntry(nodeId: string): NotebookEntry | undefined {
	const entry = readNotebook().entries.find((e) => e.id === nodeId);
	return entry && !entry.deletedAt ? entry : undefined;
}

function languageName(lang: string, native: string) {
	try { return new Intl.DisplayNames([native], { type: "language" }).of(lang) ?? lang; } catch { return lang; }
}

function notebookChat(data: NotebookFile, lang: string, native: string): string {
	const existing = data.chats[lang];
	if (existing && chatStore.getChat(existing)) return existing;
	const chat = chatStore.createChat(`生词本 · ${languageName(lang, native)}`, undefined, { target: lang, native });
	moveChat(chat.id, "archive");
	data.chats[lang] = chat.id;
	return chat.id;
}

function nodeFor(entry: NotebookEntry, chatId: string): GraphNode {
	return {
		id: entry.id, name: entry.word || "未命名", statement: `${entry.word}：${entry.meaning}`, aliases: [],
		createdAt: entry.createdAt, provenance: [{ chatId, messageId: "" }],
	};
}

export interface SaveWordInput { word: string; lang: string; meaning?: string; sentence?: string; source?: NotebookSource; native?: string }

/** Each save creates a separate node, even for a word already in the notebook or bin. */
export function saveWord(input: SaveWordInput): NotebookEntry {
	if (input.source?.chatId && !input.source.title) input = { ...input, source: { ...input.source, title: chatStore.getChat(input.source.chatId)?.title } };
	const previous = readNotebook();
	const data = structuredClone(previous);
	const now = new Date().toISOString();
	const word = input.word.trim();
	const entry: NotebookEntry = {
		id: `n_${randomBytes(6).toString("hex")}`, word, lang: input.lang.trim(), meaning: input.meaning?.trim() ?? "",
		...(input.sentence ? { sentence: input.sentence } : {}), ...(input.source ? { source: input.source } : {}),
		createdAt: now, updatedAt: now,
	};
	const node = nodeFor(entry, notebookChat(data, entry.lang, input.native ?? "zh-CN"));
	data.entries.push(entry);
	writeWordChange(data, previous, () => graphStore.appendNode(node));
	return entry;
}

export function updateWord(id: string, patch: Pick<Partial<SaveWordInput>, "word" | "lang" | "meaning" | "sentence">, updatedAt = new Date().toISOString()): NotebookEntry | null {
	const previous = readNotebook();
	const data = structuredClone(previous);
	const entry = data.entries.find((e) => e.id === id);
	if (!entry) return null;
	const previousWord = entry.word;
	const previousLang = entry.lang;
	if (patch.word !== undefined) entry.word = patch.word.trim();
	if (patch.lang !== undefined) entry.lang = patch.lang.trim();
	if (patch.meaning !== undefined) entry.meaning = patch.meaning.trim();
	if (patch.sentence !== undefined) entry.sentence = patch.sentence.trim();
	entry.updatedAt = updatedAt;
	if (!entry.deletedAt && (entry.word !== previousWord || entry.lang !== previousLang)) {
		const previousChat = data.chats[previousLang];
		const native = previousChat ? chatStore.getChat(previousChat)?.language?.native : undefined;
		const updated = nodeFor(entry, notebookChat(data, entry.lang, native ?? "zh-CN"));
		// The first ledger line defines the node; later link lines carry other provenance.
		const nodes = graphStore.readNodes();
		const index = nodes.findIndex((node) => node.id === id);
		if (index !== -1) {
			const node = nodes[index]!;
			nodes[index] = {
				...node, name: updated.name, statement: updated.statement,
				provenance: [...updated.provenance, ...node.provenance.filter((point) => point.chatId !== previousChat)],
			};
			writeWordChange(data, previous, () => graphStore.rewriteLedgers({ nodes }));
			return entry;
		}
	}
	writeNotebook(data);
	return entry;
}

/** To the recycle bin: the node leaves the graph (and so the review queue). */
export function deleteWord(id: string): { ok: true } | { ok: false; status: number; error: string } {
	const previous = readNotebook();
	const data = structuredClone(previous);
	const entry = data.entries.find((e) => e.id === id);
	if (!entry) return { ok: false, status: 404, error: "No such word" };
	entry.deletedAt = new Date().toISOString();
	// An already-absent graph node does not prevent moving the notebook entry.
	writeWordChange(data, previous, () => { deleteGraphNode(id); });
	return { ok: true };
}

/** Back from the recycle bin: the same node id returns, so its review history replays. */
export function restoreWord(id: string, native = "zh-CN"): NotebookEntry | null {
	const previous = readNotebook();
	const data = structuredClone(previous);
	const entry = data.entries.find((e) => e.id === id);
	if (!entry) return null;
	if (entry.deletedAt) {
		delete entry.deletedAt;
		entry.updatedAt = new Date().toISOString();
		const node = nodeFor(entry, notebookChat(data, entry.lang, native));
		writeWordChange(data, previous, () => graphStore.appendNode(node));
	}
	return entry;
}

/** One word from a phone's ledger, saved under the phone's id. */
export function mergePhoneWord(phone: { id: string; word: string; lang: string; meaning: string; sentence: string; phonetic: string; note: string;
	courseId: string | null; createdAt: string; at: string; base?: Record<string, string>; deleted?: boolean }) {
	const { word, lang, meaning, sentence, phonetic, note } = phone, fields = { word, lang, meaning, sentence, phonetic, note };
	const previous = readNotebook();
	const data = structuredClone(previous);
	const entry = data.entries.find((e) => e.id === phone.id);
	if (!entry) {
		const added: NotebookEntry = { id: phone.id, ...fields, createdAt: phone.createdAt, updatedAt: phone.at,
			...(phone.courseId ? { source: { chatId: phone.courseId, title: chatStore.getChat(phone.courseId)?.title } } : {}),
			...(phone.deleted ? { deletedAt: phone.at } : {}) };
		data.entries.push(added);
		if (phone.deleted) return writeNotebook(data);
		const node = nodeFor(added, notebookChat(data, lang, "zh-CN"));
		return writeWordChange(data, previous, () => graphStore.appendNode(node));
	}
	const current = { word: entry.word, lang: entry.lang, meaning: entry.meaning, sentence: entry.sentence ?? "", phonetic: entry.phonetic ?? "", note: entry.note ?? "" };
	const { phonetic: nextPhonetic, note: nextNote, ...patch } = mergeEdit(current, fields, phone.base, Date.parse(phone.at) > Date.parse(entry.updatedAt));
	// The phone's clock, so that its next edit still counts as the later one.
	const updatedAt = phone.at > entry.updatedAt ? phone.at : entry.updatedAt;
	if (nextPhonetic !== undefined || nextNote !== undefined) {
		if (nextPhonetic !== undefined) entry.phonetic = nextPhonetic;
		if (nextNote !== undefined) entry.note = nextNote;
		entry.updatedAt = updatedAt;
		writeNotebook(data);
	}
	if (Object.keys(patch).length) updateWord(phone.id, patch, updatedAt);
}

export function notebookFailure(error: unknown): Response {
	return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

/** The notebook page: every entry with its next review time (live ones). */
export function notebookView(now = Date.now()) {
	const { entries } = readNotebook();
	const review = reviewView(now);
	const due = new Map(review.scheduled.map((item) => [item.id, item]));
	const dueNow = new Set([...review.dueReviews, ...review.dueNew].map((item) => item.id));
	return {
		entries: entries.map((entry) => {
			const item = due.get(entry.id);
			return { ...entry, ...(item ? { nextReview: item.due, reviewState: item.state } : {}), dueNow: dueNow.has(entry.id) };
		}),
		dueToday: entries.filter((e) => !e.deletedAt && dueNow.has(e.id)).length,
	};
}
