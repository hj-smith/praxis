import fs from "node:fs";
import path from "node:path";
import { GRAPH_TRANSLATIONS_FILE } from "../../config.ts";
import type {
	GraphNodeTranslation,
	GraphTranslationsFileData,
	TargetTranslationLanguage,
} from "../core/graph-translations.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists } from "./read-file.ts";

interface CachedTranslations {
	mtimeMs: number;
	size: number;
	data: GraphTranslationsFileData;
}

const CACHE_KEY = Symbol.for("lh.graph-translations-file-cache");

function fileCache(): Map<string, CachedTranslations> {
	const g = globalThis as typeof globalThis & { [CACHE_KEY]?: Map<string, CachedTranslations> };
	return (g[CACHE_KEY] ??= new Map());
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitizeTranslationEntry(raw: unknown): GraphNodeTranslation | null {
	if (!isRecord(raw)) return null;
	if (
		typeof raw.name !== "string" ||
		typeof raw.statement !== "string" ||
		typeof raw.sourceHash !== "string" ||
		typeof raw.updatedAt !== "string"
	) {
		return null;
	}
	const name = raw.name.trim();
	const statement = raw.statement.trim();
	if (!name || !statement || !raw.sourceHash.trim()) return null;
	return { name, statement, sourceHash: raw.sourceHash, updatedAt: raw.updatedAt };
}

function sanitizeFileData(raw: unknown): GraphTranslationsFileData {
	const out: GraphTranslationsFileData = { version: 1, languages: {} };
	if (!isRecord(raw) || !isRecord(raw.languages)) return out;
	for (const lang of ["zh-CN", "en"] as const) {
		const bucket = raw.languages[lang];
		if (!isRecord(bucket)) continue;
		const clean: Record<string, GraphNodeTranslation> = {};
		for (const [nodeId, entry] of Object.entries(bucket)) {
			const sanitized = sanitizeTranslationEntry(entry);
			if (sanitized) clean[nodeId] = sanitized;
		}
		if (Object.keys(clean).length > 0) out.languages[lang] = clean;
	}
	return out;
}

export function readGraphTranslations(file = GRAPH_TRANSLATIONS_FILE): GraphTranslationsFileData {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch (error) {
		fileCache().delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, languages: {} };
		return { version: 1, languages: {} };
	}
	const cached = fileCache().get(file);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return structuredClone(cached.data);
	}
	const parsed = readJsonIfExists(file);
	const data = sanitizeFileData(parsed);
	fileCache().set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data });
	return structuredClone(data);
}

export function readLanguageTranslations(
	targetLang: TargetTranslationLanguage,
	file = GRAPH_TRANSLATIONS_FILE,
): Record<string, GraphNodeTranslation> {
	return readGraphTranslations(file).languages[targetLang] ?? {};
}

export function writeGraphTranslations(
	data: GraphTranslationsFileData,
	file = GRAPH_TRANSLATIONS_FILE,
): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify({ version: 1, languages: data.languages }, null, "\t"), {
		allowInPlaceFallback: true,
	});
	fileCache().delete(file);
}

export function mergeLanguageTranslations(
	targetLang: TargetTranslationLanguage,
	updates: Readonly<Record<string, GraphNodeTranslation>>,
	file = GRAPH_TRANSLATIONS_FILE,
): GraphTranslationsFileData {
	const current = readGraphTranslations(file);
	const existing = current.languages[targetLang] ?? {};
	const merged: Record<string, GraphNodeTranslation> = { ...existing };
	for (const [nodeId, entry] of Object.entries(updates)) {
		const clean = sanitizeTranslationEntry(entry);
		if (clean) merged[nodeId] = clean;
	}
	const next: GraphTranslationsFileData = {
		version: 1,
		languages: {
			...current.languages,
			[targetLang]: merged,
		},
	};
	writeGraphTranslations(next, file);
	return next;
}
