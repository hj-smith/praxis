/**
 * SELECTION AND READER TRANSLATION + THE GLOSSARY (ZX-07, 2026-11-29).
 * Ideas borrowed from Read Frog (GPL-3.0): the surrounding paragraph goes
 * with a selection so a word is glossed in its own sentence, and only the
 * glossary terms that occur in the text go into the prompt, so editing the
 * glossary does not invalidate every cached translation. Results are cached
 * on disk by content hash — a reopened paper costs nothing.
 */
import "./keys.ts";
import "./stores.ts";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readJsonIfExists, StoreFileError } from "../store/read-file.ts";
import { purposeDefault } from "./model-service-runtime.ts";
import { APP_IDENTITY, piEngineForSpec } from "../agent/models.ts";

export interface GlossaryTerm { source: string; target: string; note?: string; trashedAt?: string }

const glossaryFile = () => path.join(PATHS.data, "language", "glossary.json");
/** Every row, including unfinished ones and those in the recycle bin. */
export function readGlossary(): GlossaryTerm[] {
	const raw = readJsonIfExists(glossaryFile()) as { terms?: unknown } | undefined;
	if (raw === undefined) return [];
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.terms)) throw new StoreFileError(glossaryFile(), "内容格式不对");
	return raw.terms as GlossaryTerm[];
}
/** The whole list as the user left it: unfinished rows are drafts, kept. */
export function writeGlossary(terms: GlossaryTerm[]): GlossaryTerm[] {
	const clean = terms.map((t) => ({
		source: (t.source ?? "").trim(), target: (t.target ?? "").trim(),
		...(t.note?.trim() ? { note: t.note.trim() } : {}),
		...(t.trashedAt ? { trashedAt: t.trashedAt } : {}),
	}));
	fs.mkdirSync(path.dirname(glossaryFile()), { recursive: true });
	writeFileAtomicSync(glossaryFile(), JSON.stringify({ terms: clean }, null, 1));
	return clean;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Terms that occur in the text: Latin terms as whole words, case-insensitive; others as substrings. */
export function matchGlossary(text: string, terms = readGlossary()): GlossaryTerm[] {
	const lower = text.toLocaleLowerCase();
	return terms.filter((term) => term.source && term.target && !term.trashedAt).filter((term) => /[A-Za-z]/.test(term.source)
		? new RegExp(`(?<![A-Za-z])${escapeRegExp(term.source)}(?![A-Za-z])`, "i").test(text)
		: lower.includes(term.source.toLocaleLowerCase()));
}
function glossaryBlock(terms: GlossaryTerm[]) {
	return terms.length === 0 ? "" : `\nGlossary — always render these terms exactly like this:\n${terms.map((t) => `- ${t.source} → ${t.target}${t.note ? ` (${t.note})` : ""}`).join("\n")}`;
}

function targetLabel(target: string) {
	try { return `${new Intl.DisplayNames(["en"], { type: "language" }).of(target)} (${target})`; } catch { return target; }
}

const cacheDir = () => path.join(PATHS.data, "language", "translations");
function cached<T>(key: unknown, make: () => Promise<T>): Promise<{ value: T; cached: boolean }> {
	const file = path.join(cacheDir(), `${createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32)}.json`);
	if (fs.existsSync(file)) return Promise.resolve({ value: JSON.parse(fs.readFileSync(file, "utf8")) as T, cached: true });
	return make().then((value) => {
		fs.mkdirSync(cacheDir(), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(value), "utf8");
		return { value, cached: false };
	});
}

async function runModel(systemPrompt: string, content: string, timeoutMs = 60_000): Promise<string> {
	const spec = purposeDefault("translation") ?? { provider: "custom", id: "auto/deepseek-v4.1-flash", thinkingLevel: "minimal" as const };
	const engine = piEngineForSpec(spec, false);
	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: { systemPrompt, model: engine.model, thinkingLevel: engine.level, tools: [], messages: [] },
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			agent.prompt({ role: "user", timestamp: Date.now(), content }),
			new Promise<never>((_, reject) => { timer = setTimeout(() => { agent.abort(); reject(new Error("Translation timed out")); }, timeoutMs); }),
		]);
	} finally { clearTimeout(timer); }
	const last = agent.state.messages.findLast((m) => m.role === "assistant");
	if (!last || last.role !== "assistant" || ["length", "error", "aborted"].includes(last.stopReason)) throw new Error("Translation failed; please retry");
	return last.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("").trim();
}

function jsonObject(raw: string): Record<string, unknown> {
	const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
	return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
}

/** A word or short phrase gets a dictionary-style gloss besides the translation. */
export function isShortSelection(text: string) {
	const t = text.trim();
	return /[A-Za-zÀ-ɏЀ-ӿ]/.test(t) ? t.split(/\s+/).length <= 4 && t.length <= 60 : t.length <= 8;
}

export interface SelectionTranslation { translation: string; meaning: string; lang: string }
type SelectionInput = { text: string; context?: string; title?: string; target?: string };

// The custom route's default 4096 output tokens must fit the translation and its JSON envelope.
const SELECTION_CHARS_PER_CALL = 1800;

function* selectionChunks(text: string): Generator<string> {
	const chars = Array.from(text);
	for (let start = 0; start < chars.length;) {
		let end = Math.min(start + SELECTION_CHARS_PER_CALL, chars.length);
		if (end < chars.length) {
			const halfway = start + SELECTION_CHARS_PER_CALL / 2;
			let space: number | undefined;
			for (let i = end - 1; i >= halfway; i--) {
				if (/[。！？\n]/u.test(chars[i]!) || (/[.!?]/.test(chars[i]!) && /\s/u.test(chars[i + 1]!))) {
					end = i + 1;
					break;
				}
				if (space === undefined && /\s/u.test(chars[i]!)) space = i + 1;
			}
			if (end === start + SELECTION_CHARS_PER_CALL && space !== undefined) end = space;
		}
		const chunk = chars.slice(start, end).join("").trim();
		if (chunk) yield chunk;
		start = end;
	}
}

export async function translateSelection(input: SelectionInput, translate = translateSelectionChunk) {
	const text = input.text.trim();
	if (Array.from(text).length <= SELECTION_CHARS_PER_CALL) return translate({ ...input, text });
	const parts = [];
	for (const chunk of selectionChunks(text)) parts.push(await translate({ text: chunk, title: input.title, target: input.target }));
	return {
		translation: parts.map((part) => part.translation).join("\n"), meaning: "", lang: parts[0]!.lang,
		cached: parts.every((part) => part.cached),
	};
}

async function translateSelectionChunk(input: SelectionInput) {
	const text = input.text.trim();
	const target = input.target ?? "zh-CN";
	const short = isShortSelection(text);
	const terms = matchGlossary(`${text}\n${short ? input.context ?? "" : ""}`);
	return cached({ v: 1, text, context: short ? input.context ?? "" : "", target, terms }, async (): Promise<SelectionTranslation> => {
		const system = [
			`You help a learner read foreign-language material. Translate the SELECTION into ${targetLabel(target)}; if the selection is already in that language, translate it into English instead.`,
			`The CONTEXT is the paragraph around the selection: use it only to pick the right sense. Do not translate the context.`,
			`Return strict JSON only: {"lang": "<BCP-47 code of the selection's language, e.g. en, ja, de, zh-CN>", "translation": "<natural translation>", "meaning": "${short ? "<the selection's meaning in this context, as a short dictionary gloss in the translation language, with part of speech if it is a single word>" : ""}"}.`,
			`Keep formulas, numbers and chemical names intact.${glossaryBlock(terms)}`,
		].join("\n");
		const user = [input.title ? `TITLE: ${input.title}` : "", input.context && short ? `CONTEXT: ${input.context}` : "", `SELECTION: ${text}`].filter(Boolean).join("\n\n");
		const out = jsonObject(await runModel(system, user));
		return { translation: String(out.translation ?? "").trim(), meaning: String(out.meaning ?? "").trim(), lang: String(out.lang ?? "").trim() || "en" };
	}).then(({ value, cached: hit }) => ({ ...value, cached: hit }));
}

/** A cleaned original is accepted only when it differs from the original in spacing alone. */
export function spacingOnly(original: string, cleaned: string): boolean {
	return original.replace(/\s+/g, "") === cleaned.replace(/\s+/g, "");
}

/** Paragraph-by-paragraph translation for the bilingual reader (one call per batch). The same
 *  call returns each original with words that a PDF line break split in two rejoined
 *  ("transforma tion", "pre dominantly"), kept only when nothing but spaces changed. */
export async function translateParagraphs(input: { paragraphs: string[]; title?: string; target?: string }) {
	const target = input.target ?? "zh-CN";
	const terms = matchGlossary(input.paragraphs.join("\n"));
	return cached({ v: 2, paragraphs: input.paragraphs, title: input.title ?? "", target, terms }, async (): Promise<{ paragraphs: string[]; source: string[] }> => {
		const system = [
			`Translate each numbered paragraph of a document into natural ${targetLabel(target)} for a reader who studies it closely.`,
			`Keep Markdown, formulas ($...$), numbers, units, citations and chemical names intact. Paragraphs already in the target language are returned unchanged.`,
			`The text was extracted from a PDF, so some words are split in two by a stray space where a line broke ("transforma tion", "pre dominantly", "polymeri zation"). Translate the words as meant.`,
			`Return strict JSON only: {"source": ["<paragraph 1 exactly as given, with only those split words rejoined>", ...], "paragraphs": ["<translation of 1>", ...]}, each list with exactly ${input.paragraphs.length} items, in order. In "source" change nothing but those spaces: no spelling, punctuation or wording.${glossaryBlock(terms)}`,
		].join("\n");
		const user = [input.title ? `DOCUMENT TITLE: ${input.title}` : "", ...input.paragraphs.map((p, i) => `[${i + 1}]\n${p}`)].filter(Boolean).join("\n\n");
		const out = jsonObject(await runModel(system, user, 120_000));
		const list = Array.isArray(out.paragraphs) ? out.paragraphs.map(String) : [];
		if (list.length !== input.paragraphs.length) throw new Error("Translation came back with a different paragraph count; please retry");
		const cleaned = Array.isArray(out.source) ? out.source.map(String) : [];
		return { paragraphs: list, source: input.paragraphs.map((p, i) => cleaned[i] !== undefined && spacingOnly(p, cleaned[i]!) ? cleaned[i]! : p) };
	}).then(({ value, cached: hit }) => ({ ...value, cached: hit }));
}
