import { createHash } from "node:crypto";
import fs, { readFileSync, statSync } from "node:fs";
import path, { isAbsolute } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { normalizeContext } from "@earendil-works/pi-ai";
import { parseHTML } from "linkedom";
import { PATHS } from "../../config.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { comparisonPath, resolvePolicy } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { emit } from "../core/events.ts";
import { hasHanCharacters, nameNeedsZhTranslation } from "../core/graph-translations.ts";
import type { ResolvedGraphLanguage } from "../core/settings.ts";
import { sourceFileLabel } from "../core/source-label.ts";
import { formatSourceDisplayTitle } from "../core/source-study.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readJsonIfExists } from "../store/read-file.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { effectiveGraphLanguage, resolveTranslationModelCandidates } from "./graph-translations.ts";
import { readLibraryDisplayNames } from "./library.ts";

const htmlTitles = new Map<string, { version: string; title: string }>();

export interface SourceTitleTranslationEntry {
	sourceTitle: string;
	translatedTitle: string;
	sourceHash: string;
	updatedAt: string;
}

interface SourceTitleTranslationsFile {
	version: 1;
	languages: Partial<Record<"zh-CN", Record<string, SourceTitleTranslationEntry>>>;
}

interface CachedTitleFile {
	mtimeMs: number;
	size: number;
	data: SourceTitleTranslationsFile;
}

interface TitleTranslationRuntime {
	inFlight: Map<string, Promise<string | null>>;
	lastAttempt: Map<string, number>;
}

const FILE_CACHE_KEY = Symbol.for("lh.source-title-translations-file-cache");
const RUNTIME_KEY = Symbol.for("lh.source-title-translations-runtime");
const TITLE_TRANSLATION_COOLDOWN_MS = 60_000;

function titleFileCache(): Map<string, CachedTitleFile> {
	const g = globalThis as typeof globalThis & { [FILE_CACHE_KEY]?: Map<string, CachedTitleFile> };
	return (g[FILE_CACHE_KEY] ??= new Map());
}

function titleRuntime(): TitleTranslationRuntime {
	const g = globalThis as typeof globalThis & { [RUNTIME_KEY]?: TitleTranslationRuntime };
	return (g[RUNTIME_KEY] ??= { inFlight: new Map(), lastAttempt: new Map() });
}

export function resetSourceTitleTranslationRuntimeForTests(): void {
	const rt = titleRuntime();
	rt.inFlight.clear();
	rt.lastAttempt.clear();
	titleFileCache().clear();
}

export function sourceTitleCacheFile(): string {
	return process.env.LH_DATA_DIR
		? path.join(path.resolve(process.env.LH_DATA_DIR), "graph", "source-titles.json")
		: path.join(PATHS.graph, "source-titles.json");
}

function sourceTitleHash(sourceTitle: string): string {
	return createHash("sha256").update(sourceTitle.trim().toLowerCase()).digest("hex").slice(0, 24);
}

function sanitizeSourceTitleFile(raw: unknown): SourceTitleTranslationsFile {
	const out: SourceTitleTranslationsFile = { version: 1, languages: {} };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	const languages = (raw as { languages?: unknown }).languages;
	if (!languages || typeof languages !== "object" || Array.isArray(languages)) return out;
	const zhBucket = (languages as Record<string, unknown>)["zh-CN"];
	if (!zhBucket || typeof zhBucket !== "object" || Array.isArray(zhBucket)) return out;
	const clean: Record<string, SourceTitleTranslationEntry> = {};
	for (const [key, entry] of Object.entries(zhBucket as Record<string, unknown>)) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const e = entry as Record<string, unknown>;
		if (
			typeof e.sourceTitle === "string" &&
			typeof e.translatedTitle === "string" &&
			typeof e.sourceHash === "string" &&
			typeof e.updatedAt === "string" &&
			e.translatedTitle.trim().length > 0
		) {
			clean[key] = {
				sourceTitle: e.sourceTitle.trim(),
				translatedTitle: e.translatedTitle.trim(),
				sourceHash: e.sourceHash.trim(),
				updatedAt: e.updatedAt,
			};
		}
	}
	if (Object.keys(clean).length > 0) out.languages["zh-CN"] = clean;
	return out;
}

export function readSourceTitleTranslations(file = sourceTitleCacheFile()): Record<string, SourceTitleTranslationEntry> {
	let stat: fs.Stats;
	try {
		stat = statSync(file);
	} catch (error) {
		titleFileCache().delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		return {};
	}
	const cached = titleFileCache().get(file);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return cached.data.languages["zh-CN"] ?? {};
	}
	try {
		const parsed = readJsonIfExists(file);
		const data = sanitizeSourceTitleFile(parsed);
		titleFileCache().set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data });
		return data.languages["zh-CN"] ?? {};
	} catch {
		return {};
	}
}

export function writeSourceTitleTranslation(
	sourceTitle: string,
	translatedTitle: string,
	file = sourceTitleCacheFile(),
): void {
	const cleanSource = sourceTitle.trim();
	const cleanTranslated = translatedTitle.trim();
	if (!cleanSource || !cleanTranslated) return;
	const key = sourceTitleHash(cleanSource);
	const current = readSourceTitleTranslations(file);
	const next: SourceTitleTranslationsFile = {
		version: 1,
		languages: {
			"zh-CN": {
				...current,
				[key]: {
					sourceTitle: cleanSource,
					translatedTitle: cleanTranslated,
					sourceHash: key,
					updatedAt: new Date().toISOString(),
				},
			},
		},
	};
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify(next, null, "\t"), { allowInPlaceFallback: true });
	titleFileCache().delete(file);
}

export type SourceTitleCompletionFn = (sourceTitle: string, signal: AbortSignal) => Promise<string>;

async function defaultTranslateSourceTitleZh(sourceTitle: string, signal: AbortSignal): Promise<string> {
	const candidates = resolveTranslationModelCandidates();
	if (candidates.length === 0) throw new Error("source_title_translation_model_unconfigured");
	const systemPrompt = [
		"你是科研文献与学习资料标题翻译器。将英文资料标题翻译为简洁、专业、自然的简体中文展示标题。",
		"规则：",
		"1. 若标题带有作者与年份（如 Bures (2016)），保留“作者 (年份) ”前缀，将核心主题翻译为自然中文。",
		"2. 保留常见实验方法缩写、化学式或术语缩写（如 VTNA、RPKA、NMR、DFT、DSC），可用中文括号附注，如“Bures (2016) 催化剂级数分析（VTNA）”。",
		"3. 不要输出 DOI、文件扩展名、引号或多余解释，只输出一行中文标题。",
	].join("\n");

	let lastError: unknown;
	for (const slot of candidates) {
		signal.throwIfAborted();
		const timeoutMs = slot.provider === ANTIGRAVITY_PROVIDER ? 45_000 : 25_000;
		const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		try {
			const engine = piEngineForSpec(slot, false);
			const response = await engine.streamFn(
				engine.model,
				normalizeContext({
					systemPrompt,
					messages: [{ role: "user", content: sourceTitle, timestamp: Date.now() }],
				}),
				{
					signal: attemptSignal,
					maxTokens: 160,
					...(slot.provider === ANTIGRAVITY_PROVIDER ? { metadata: { praxisPredictPrep: true } } : {}),
				},
			).result();
			if (response.stopReason !== "stop") {
				throw new Error(response.errorMessage ?? `source_title_translation_failed:${response.stopReason}`);
			}
			const text = response.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("")
				.trim()
				.split("\n")[0]!
				.replace(/^["'“”《》]+|["'“”《》]+$/g, "")
				.trim();
			if (!text || !hasHanCharacters(text)) throw new Error("source_title_translation_invalid");
			return text;
		} catch (error) {
			signal.throwIfAborted();
			lastError = error;
		}
	}
	throw lastError;
}

export function scheduleSourceTitleTranslation(
	sourceTitle: string,
	options?: {
		complete?: SourceTitleCompletionFn;
		file?: string;
		allowInTest?: boolean;
		cooldownMs?: number;
	},
): boolean {
	const clean = sourceTitle.trim();
	if (!clean || hasHanCharacters(clean) || !nameNeedsZhTranslation(clean)) return false;
	if (process.env.NODE_ENV === "test" && !options?.complete && !options?.allowInTest) return false;
	const file = options?.file ?? sourceTitleCacheFile();
	const key = sourceTitleHash(clean);
	const cached = readSourceTitleTranslations(file)[key];
	if (cached && cached.sourceHash === key && hasHanCharacters(cached.translatedTitle)) return false;

	const rt = titleRuntime();
	if (rt.inFlight.has(key)) return true;
	const cooldownMs = options?.cooldownMs ?? TITLE_TRANSLATION_COOLDOWN_MS;
	const last = rt.lastAttempt.get(key) ?? 0;
	if (Date.now() - last < cooldownMs) return false;

	rt.lastAttempt.set(key, Date.now());
	const complete = options?.complete ?? defaultTranslateSourceTitleZh;
	const task = yieldTurn()
		.then(async () => {
			const translated = (await complete(clean, AbortSignal.timeout(45_000))).trim();
			if (!translated || !hasHanCharacters(translated)) return null;
			writeSourceTitleTranslation(clean, translated, file);
			emit("sources-changed", {});
			return translated;
		})
		.catch(() => null)
		.finally(() => {
			if (rt.inFlight.get(key) === task) rt.inFlight.delete(key);
		});
	rt.inFlight.set(key, task);
	return true;
}

function htmlSourceTitle(filePath: string): string {
	if (!/\.html?$/i.test(filePath) || (!isAbsolute(filePath) && !/^~[\\/]/.test(filePath))) return "";
	try {
		const file = resolveSourcePath(filePath, resolvePolicy(fileAccessPolicy()));
		const stat = statSync(file);
		const version = `${stat.mtimeMs}:${stat.size}`;
		const cached = htmlTitles.get(file);
		if (cached?.version === version) return cached.title;
		const { document } = parseHTML(readFileSync(file, "utf8"));
		const titleElement = [...document.querySelectorAll("title")].find((element) => !element.closest("svg"));
		const label = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
		const title = label(titleElement) || label(document.querySelector("h1"));
		htmlTitles.set(file, { version, title });
		return title;
	} catch {
		return "";
	}
}

function resolveDisplayLocale(locale?: string | null): ResolvedGraphLanguage {
	if (locale === "source") return "source";
	if (locale) {
		const lower = locale.trim().toLowerCase();
		if (lower.startsWith("zh")) return "zh-CN";
		if (lower.startsWith("en")) return "en";
	}
	return effectiveGraphLanguage();
}

export function sourceDisplayName(
	filePath: string,
	libraryNames = readLibraryDisplayNames(),
	locale?: string | null,
): string {
	const name = isAbsolute(filePath) ? libraryNames.get(comparisonPath(filePath)) : undefined;
	const filename = sourceFileLabel(filePath);
	const rawCandidate = name || htmlSourceTitle(filePath) || filename;
	const targetLang = resolveDisplayLocale(locale);
	const cleanEn = formatSourceDisplayTitle(rawCandidate) || filename;

	if (targetLang !== "zh-CN") {
		return cleanEn;
	}

	if (hasHanCharacters(cleanEn)) {
		return formatSourceDisplayTitle(rawCandidate, { locale: "zh-CN" }) || cleanEn;
	}

	const key = sourceTitleHash(cleanEn);
	const cached = readSourceTitleTranslations()[key];
	if (cached && cached.sourceHash === key && hasHanCharacters(cached.translatedTitle)) {
		return cached.translatedTitle;
	}

	if (nameNeedsZhTranslation(cleanEn)) {
		scheduleSourceTitleTranslation(cleanEn);
	}

	return formatSourceDisplayTitle(rawCandidate, { locale: "zh-CN" }) || cleanEn;
}

export function sourceDisplayNames(
	sources: ReadonlyArray<{ id: string; filePath: string }>,
	locale?: string | null,
): Record<string, string> {
	const names = readLibraryDisplayNames();
	return Object.fromEntries(sources.map(({ id, filePath }) => [id, sourceDisplayName(filePath, names, locale)]));
}
