/**
 * THE WORD NOTEBOOK (ZX-07, 2026-11-29). A saved word IS a graph node, so it
 * joins the companion review (FSRS), the review groups, drills and stories
 * with no second scheduler. Its provenance is one archived "notebook" chat
 * per target language: review reads that chat's `language`, which makes the
 * node a language item. The notebook file keeps what the node cannot change
 * after creation — the editable meaning and example sentence, the source,
 * and the recycle bin — so editing never touches the graph ledgers.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { PATHS } from "../../config.ts";
import type { GraphNode } from "../core/contracts.ts";
import { chatStore, moveChat } from "../store/chats.ts";
import { graphStore } from "../store/graph.ts";
import { deleteGraphNode } from "./graph.ts";
import { reviewView } from "./review.ts";

export interface NotebookSource { title?: string; chatId?: string; url?: string; sourceId?: string }
export interface NotebookEntry {
	id: string;
	word: string;
	lang: string;
	meaning: string;
	sentence?: string;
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
	fs.writeFileSync(file(), JSON.stringify(data, null, 1), "utf8");
	cache = undefined;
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
		id: entry.id, name: entry.word, statement: `${entry.word}：${entry.meaning}`, aliases: [],
		createdAt: entry.createdAt, provenance: [{ chatId, messageId: "" }],
	};
}

const sameWord = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

export interface SaveWordInput { word: string; lang: string; meaning: string; sentence?: string; source?: NotebookSource; native?: string }

/** Save a word; the same word in the same language updates the existing entry
 *  (and brings it back from the recycle bin with its review history). */
export function saveWord(input: SaveWordInput): NotebookEntry {
	if (input.source?.chatId && !input.source.title) input = { ...input, source: { ...input.source, title: chatStore.getChat(input.source.chatId)?.title } };
	const data = structuredClone(readNotebook());
	const now = new Date().toISOString();
	const word = input.word.trim();
	const existing = data.entries.find((e) => e.lang === input.lang && sameWord(e.word, word));
	if (existing) {
		Object.assign(existing, { meaning: input.meaning.trim() || existing.meaning, updatedAt: now },
			input.sentence ? { sentence: input.sentence } : {}, input.source ? { source: input.source } : {});
		if (existing.deletedAt) {
			delete existing.deletedAt;
			graphStore.appendNode(nodeFor(existing, notebookChat(data, existing.lang, input.native ?? "zh-CN")));
		}
		writeNotebook(data);
		return existing;
	}
	const entry: NotebookEntry = {
		id: `n_${randomBytes(6).toString("hex")}`, word, lang: input.lang, meaning: input.meaning.trim(),
		...(input.sentence ? { sentence: input.sentence } : {}), ...(input.source ? { source: input.source } : {}),
		createdAt: now, updatedAt: now,
	};
	graphStore.appendNode(nodeFor(entry, notebookChat(data, entry.lang, input.native ?? "zh-CN")));
	data.entries.push(entry);
	writeNotebook(data);
	return entry;
}

export function updateWord(id: string, patch: { meaning?: string; sentence?: string }): NotebookEntry | null {
	const data = structuredClone(readNotebook());
	const entry = data.entries.find((e) => e.id === id);
	if (!entry) return null;
	if (patch.meaning !== undefined) entry.meaning = patch.meaning.trim();
	if (patch.sentence !== undefined) entry.sentence = patch.sentence.trim();
	entry.updatedAt = new Date().toISOString();
	writeNotebook(data);
	return entry;
}

/** To the recycle bin: the node leaves the graph (and so the review queue). */
export function deleteWord(id: string): { ok: true } | { ok: false; status: number; error: string } {
	const data = structuredClone(readNotebook());
	const entry = data.entries.find((e) => e.id === id);
	if (!entry) return { ok: false, status: 404, error: "No such word" };
	const removed = deleteGraphNode(id);
	if (!removed.ok && removed.status !== 404) return { ok: false, status: removed.status, error: removed.error };
	entry.deletedAt = new Date().toISOString();
	writeNotebook(data);
	return { ok: true };
}

/** Back from the recycle bin: the same node id returns, so its review history replays. */
export function restoreWord(id: string, native = "zh-CN"): NotebookEntry | null {
	const data = structuredClone(readNotebook());
	const entry = data.entries.find((e) => e.id === id);
	if (!entry) return null;
	if (entry.deletedAt) {
		delete entry.deletedAt;
		graphStore.appendNode(nodeFor(entry, notebookChat(data, entry.lang, native)));
	}
	writeNotebook(data);
	return entry;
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
