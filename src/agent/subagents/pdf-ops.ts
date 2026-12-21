import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PATHS } from "../../../config.ts";
import { documentToMarkdown, type PdfPage } from "./pdf-markdown.ts";

/**
 * PDF plumbing for the pdf-reader sub-agent — sources v0 (2026-09): Node
 * ports of the four pdf-reader skill scripts (pdf_info / pdf_extract /
 * pdf_search / pdf_render), on the user-chosen hybrid stack:
 *
 * - TEXT (info / extract / search): pdfjs-dist — pure JS, no native deps.
 *   extract and search read pdf-markdown's Markdown, so words and lines
 *   survive (the raw text items glued "lecture" + "Plants").
 * - RENDER: subagents/headless.ts uses the same pdfjs engine with
 *   @napi-rs/canvas (Skia), in-process — no browser needed.
 *
 * Doctrine (the skill's reading strategy, mirrored in the sub-agent's system
 * prompt): triage with pdf_info FIRST, then size-based strategy — short PDFs
 * render all pages, medium render flagged (math/image-heavy) pages, long
 * ones search for targeted lookups before reading anything at length.
 *
 * These are pure library functions — no model in sight. The pdf-reader
 * agent (pdf-reader.ts) drives them through its own tool loop.
 */

export interface PdfPageInfo {
	page: number;
	text_length: number;
	image_count: number;
	/** Fraction of math-flavored chars — the render-this-page signal (port
	 *  of the skill's unicode-range density heuristic). */
	math_density: number;
}

export interface PdfInfo {
	path: string;
	page_count: number;
	/** Mean chars/page — the size class the strategy branches on. */
	mean_text_length: number;
	pages: PdfPageInfo[];
}

/** Load the legacy pdfjs build (runs headless in plain node, no worker). */
async function loadPdfjs() {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	return pdfjs;
}

/** Standard-font data dir (live-smoke finding 2026-09-19: without it pdfjs
 *  warns and falls back on non-embedded standard fonts — Helvetica, Times…).
 *  The node side takes a plain filesystem path, shared by text and rendering.
 *  pdfjs checks endsWith("/") even on Windows: use a literal trailing slash,
 *  NOT path.sep ("\\" on Windows). Node fs accepts this path on every OS. */
export function standardFontsDir(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "pdfjs-dist", "standard_fonts") + "/";
}

/** pdfjs's bundled WASM image decoders (jbig2.wasm for JBIG2/CCITT fax
 *  and openjpeg.wasm for JPEG 2000; qcms_bg.wasm lives in the same dir).
 *  Without this dir pdfjs cannot load those decoders in node and paints
 *  the images as nothing, so scanned pages render blank. Same trailing
 *  slash rule as standardFontsDir. */
export function pdfWasmDir(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "pdfjs-dist", "wasm") + "/";
}

const PDF_CACHE_VERSION = 1;

interface PdfCacheEntry {
	version: number;
	mtimeMs: number;
	size: number;
	pageCount: number;
	info?: {
		mean_text_length: number;
		pages: PdfPageInfo[];
	};
	markdownPages?: Record<string, PdfPage>;
	allMarkdownCached?: boolean;
}

function pdfCacheDir(): string {
	return process.env.LH_DATA_DIR
		? path.join(path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR), "cache", "pdf")
		: PATHS.pdfCache;
}

function pdfCachePath(filePath: string): string {
	const resolved = path.resolve(filePath);
	const key = createHash("sha256").update(resolved).digest("hex").slice(0, 32);
	return path.join(pdfCacheDir(), `${key}.json`);
}

function statPdfFile(filePath: string): { mtimeMs: number; size: number } | null {
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile()) return null;
		return { mtimeMs: stat.mtimeMs, size: stat.size };
	} catch {
		return null;
	}
}

function readPdfCache(filePath: string, stat: { mtimeMs: number; size: number }): PdfCacheEntry | null {
	try {
		const raw = fs.readFileSync(pdfCachePath(filePath), "utf8");
		const parsed = JSON.parse(raw) as Partial<PdfCacheEntry> | null;
		if (
			!parsed
			|| typeof parsed !== "object"
			|| parsed.version !== PDF_CACHE_VERSION
			|| parsed.mtimeMs !== stat.mtimeMs
			|| parsed.size !== stat.size
			|| typeof parsed.pageCount !== "number"
			|| !Number.isInteger(parsed.pageCount)
			|| parsed.pageCount < 0
		) {
			return null;
		}
		return parsed as PdfCacheEntry;
	} catch {
		return null;
	}
}

function writePdfCache(filePath: string, entry: PdfCacheEntry): void {
	const target = pdfCachePath(filePath);
	const dir = path.dirname(target);
	const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${randomUUID()}`);
	try {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(tmp, JSON.stringify(entry), "utf8");
		fs.renameSync(tmp, target);
	} catch {
		try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
	}
}

/** Read local PDF ranges on demand instead of allocating a whole-file buffer.
 * Callers resolve and authorize the path before opening it. */
export async function openPdfFile(filePath: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const pdfjs = await loadPdfjs();
	signal?.throwIfAborted();
	const task = pdfjs.getDocument({
		url: pathToFileURL(filePath), standardFontDataUrl: standardFontsDir(), wasmUrl: pdfWasmDir(), verbosity: 0,
		disableStream: true, disableAutoFetch: true,
	});
	return openPdfTask(task, signal);
}

type PdfLoadingTask = Pick<import("pdfjs-dist/legacy/build/pdf.mjs").PDFDocumentLoadingTask, "promise" | "destroy">;
type PdfTaskLoader = (data: Uint8Array, signal?: AbortSignal) => PdfLoadingTask | Promise<PdfLoadingTask>;

async function loadBytes(data: Uint8Array, signal?: AbortSignal): Promise<PdfLoadingTask> {
	signal?.throwIfAborted();
	const pdfjs = await loadPdfjs();
	signal?.throwIfAborted();
	// The legacy build in plain node runs on a main-thread fake worker (no
	// workerSrc needed); teardown is the loading task's destroy().
	// verbosity 0 = errors only — scanned PDFs (JBIG2 XObjects) otherwise
	// flood the log with per-page warnings (live-smoke finding 2026-09-19).
	return pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), wasmUrl: pdfWasmDir(), verbosity: 0 });
}

/** Open caller-owned bytes (pdfjs may transfer them). The caller owns task destruction. */
export async function openPdfBytes(data: Uint8Array, signal?: AbortSignal, loadTask: PdfTaskLoader = loadBytes) {
	signal?.throwIfAborted();
	return openPdfTask(await loadTask(data, signal), signal);
}

async function openPdfTask(loadingTask: PdfLoadingTask, signal?: AbortSignal) {
	let destruction: Promise<void> | undefined;
	const destroy = () => destruction ??= Promise.resolve().then(() => loadingTask.destroy()).finally(() => {
		signal?.removeEventListener("abort", onAbort);
	});
	const onAbort = () => { void destroy().catch(() => {}); };
	try {
		// Opening bytes is a cooperative checkpoint. pdfjs's Node fake worker
		// can leave the loading promise pending and reject internally without
		// a handler if destroyed between setup and readiness. Let it settle
		// before destroying, and never expose the opened doc after cancellation.
		const doc = await loadingTask.promise;
		signal?.throwIfAborted();
		signal?.addEventListener("abort", onAbort, { once: true });
		return { doc, task: { destroy } };
	} catch (error) {
		// Failed opens own a loading task too. Cleanup is best effort, without
		// replacing the parse error (or the caller's cancellation reason).
		await destroy().catch(() => {});
		signal?.throwIfAborted();
		throw error;
	}
}

/** Concatenate a page's text items into a body string. */
function itemsToText(items: unknown[]): string {
	let out = "";
	for (const it of items) {
		if (it && typeof it === "object" && "str" in (it as Record<string, unknown>)) {
			const str = (it as { str?: unknown }).str;
			if (typeof str === "string") out += str;
		}
	}
	return out;
}

/** Math-flavored char fraction — the skill's heuristic, verbatim ranges. */
function mathDensity(text: string): number {
	let mathChars = 0;
	for (const c of text) {
		const code = c.codePointAt(0)!;
		if (
			(code >= 0x2200 && code <= 0x22ff) || // Mathematical Operators
			(code >= 0x2100 && code <= 0x214f) || // Letterlike Symbols
			(code >= 0x2190 && code <= 0x21ff) || // Arrows
			(code >= 0x27c0 && code <= 0x27ef) || // Misc Mathematical Symbols-A
			(code >= 0x2980 && code <= 0x29ff) || // Misc Mathematical Symbols-B
			(code >= 0x2a00 && code <= 0x2aff) || // Supplemental Mathematical Operators
			(code >= 0x0370 && code <= 0x03ff) || // Greek
			(code >= 0x1d400 && code <= 0x1d7ff) || // Mathematical Alphanumeric Symbols
			"∫∑∏√∂∇∞≈≠≤≥±×÷∈∉⊂⊃∪∩∧∨¬∀∃∅".includes(c)
		) {
			mathChars++;
		}
	}
	return mathChars / Math.max(text.length, 1);
}

/** Cheap validity probe: getDocument resolves only for parseable PDFs —
 *  no page walk, no text extraction (unlike pdfInfo). The reader's upfront
 *  unreadable-source gate; garbage files throw pdfjs's precise error. */
export async function pdfProbe(filePath: string): Promise<void> {
	const { task } = await openPdfFile(filePath);
	await task.destroy();
}

/** pdf_info: page count + per-page triage signals. ALWAYS run first. */
export async function pdfInfo(filePath: string): Promise<PdfInfo> {
	const stat = statPdfFile(filePath);
	const cached = stat ? readPdfCache(filePath, stat) : null;
	if (cached?.info) {
		return {
			path: filePath,
			page_count: cached.pageCount,
			mean_text_length: cached.info.mean_text_length,
			pages: cached.info.pages.map((p) => ({ ...p })),
		};
	}
	const pdfjs = await loadPdfjs(); // OPS constant for the operator-list scan
	const { doc, task } = await openPdfFile(filePath);
	try {
		const pages: PdfPageInfo[] = [];
		let totalText = 0;
		for (let i = 1; i <= doc.numPages; i++) {
			const page = await doc.getPage(i);
			const content = await page.getTextContent();
			const text = itemsToText(content.items as unknown[]);
			const ops = await page.getOperatorList();
			let imageCount = 0;
			for (const fn of ops.fnArray) {
				if (fn === pdfjs.OPS.paintImageXObject) imageCount++;
			}
			totalText += text.length;
			pages.push({
				page: i,
				text_length: text.length,
				image_count: imageCount,
				math_density: Math.round(mathDensity(text) * 10000) / 10000,
			});
		}
		const mean_text_length = Math.round(totalText / Math.max(doc.numPages, 1));
		if (stat) {
			writePdfCache(filePath, {
				version: PDF_CACHE_VERSION,
				mtimeMs: stat.mtimeMs,
				size: stat.size,
				pageCount: doc.numPages,
				info: { mean_text_length, pages },
				...(cached?.markdownPages ? { markdownPages: cached.markdownPages } : {}),
				...(cached?.allMarkdownCached ? { allMarkdownCached: cached.allMarkdownCached } : {}),
			});
		}
		return { path: filePath, page_count: doc.numPages, mean_text_length, pages };
	} finally {
		await task.destroy();
	}
}

/** Parse 'all' | '1-5' | '1,3,7' | '3' into a sorted 1-indexed page list. */
export function parsePageSpec(spec: string, total: number): number[] {
	const trimmed = spec.trim().toLowerCase();
	if (trimmed === "all") return Array.from({ length: total }, (_, i) => i + 1);
	const pages = new Set<number>();
	for (const part of spec.split(",")) {
		const p = part.trim();
		if (!p) continue;
		if (p.includes("-")) {
			const [startRaw, endRaw] = p.split("-", 2) as [string, string];
			const start = Math.max(1, parseInt(startRaw, 10));
			const end = Math.min(total, parseInt(endRaw, 10));
			for (let pg = start; pg <= end; pg++) pages.add(pg);
		} else {
			const pg = parseInt(p, 10);
			if (pg >= 1 && pg <= total) pages.add(pg);
		}
	}
	return [...pages].sort((a, b) => a - b);
}

export type PdfConversion =
	| { kind: "converted"; pages: PdfPage[] }
	/** @deprecated Retained in the union for callers that still switch on it; conversion no longer rejects by page count. */
	| { kind: "too-long"; pageCount: number }
	/** Broken, encrypted, or not a PDF at all: pdfjs could not read it. */
	| { kind: "unreadable"; reason?: string };

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

/** Server-internal loading-task seam for lifecycle tests, not a plugin capability.
 * Both injected and default loaders use the same conversion and cleanup path. */
export function createPdfConverter(loadTask: PdfTaskLoader = loadBytes) {
	return async (data: Uint8Array, _maxPages: number, options?: { signal?: AbortSignal }): Promise<PdfConversion> => {
		const signal = options?.signal;
		let opened: Awaited<ReturnType<typeof openPdfBytes>> | undefined;
		let result: PdfConversion | undefined;
		let failure: unknown;
		try {
			opened = await openPdfBytes(data, signal, loadTask);
			signal?.throwIfAborted();
			result = { kind: "converted", pages: await documentToMarkdown(opened.doc, undefined, signal) };
		} catch (error) {
			failure = error;
		} finally {
			try {
				await opened?.task.destroy();
			} catch (error) {
				if (!signal?.aborted && !isAbortError(failure)) throw error;
			}
		}
		// Also observe aborts arriving during final teardown. Never disguise
		// cancellation as a corrupt PDF, even when destroy rejects on abort.
		signal?.throwIfAborted();
		if (isAbortError(failure)) throw failure;
		if (result) return result;
		const reason = failure instanceof Error ? failure.message : failure !== undefined ? String(failure) : undefined;
		return reason ? { kind: "unreadable", reason } : { kind: "unreadable" };
	};
}

const defaultPdfConverter = createPdfConverter();

/** An uploaded PDF's pages as Markdown (the notes import's door). Cancellation
 * is cooperative: pdfjs's Node fake worker cannot interrupt synchronous
 * parsing/formatting. The promise waits for opening/conversion and best-effort
 * destruction, not a hard deadline. */
export async function convertPdf(data: Uint8Array, maxPages: number, options?: { signal?: AbortSignal }): Promise<PdfConversion> {
	return defaultPdfConverter(data, maxPages, options);
}

/** A page's Markdown, or "" for a page with no text (the agent renders those). */
function pageMarkdown(page: PdfPage): string {
	return page.kind === "text" ? page.markdown : "";
}

function hasAllCachedPages(pages: Record<string, PdfPage> | undefined, totalPages: number): boolean {
	if (!pages) return false;
	for (let n = 1; n <= totalPages; n++) {
		if (!pages[String(n)]) return false;
	}
	return true;
}

/** pdf_extract with structured per-page chunks so callers can track delivered pages accurately. */
export async function pdfExtractPages(filePath: string, pageSpec: string): Promise<{
	totalPages: number;
	pages: Array<{ page: number; text: string }>;
}> {
	const stat = statPdfFile(filePath);
	const cached = stat ? readPdfCache(filePath, stat) : null;
	if (cached) {
		const selected = parsePageSpec(pageSpec, cached.pageCount);
		if (selected.length === 0) return { totalPages: cached.pageCount, pages: [] };
		const stored = cached.markdownPages ?? {};
		const missing = selected.filter((n) => !stored[String(n)]);
		if (missing.length === 0) {
			return {
				totalPages: cached.pageCount,
				pages: selected.map((n) => ({ page: n, text: `--- Page ${n} ---\n${pageMarkdown(stored[String(n)]!)}` })),
			};
		}
		const { doc, task } = await openPdfFile(filePath);
		try {
			const converted = await documentToMarkdown(doc, missing);
			const merged: Record<string, PdfPage> = { ...stored };
			for (const page of converted) merged[String(page.number)] = page;
			if (stat) {
				writePdfCache(filePath, {
					...cached,
					pageCount: doc.numPages,
					markdownPages: merged,
					allMarkdownCached: cached.allMarkdownCached || hasAllCachedPages(merged, doc.numPages),
				});
			}
			return {
				totalPages: doc.numPages,
				pages: selected.flatMap((n) => {
					const page = merged[String(n)];
					return page ? [{ page: n, text: `--- Page ${n} ---\n${pageMarkdown(page)}` }] : [];
				}),
			};
		} finally {
			await task.destroy();
		}
	}
	const { doc, task } = await openPdfFile(filePath);
	try {
		const totalPages = doc.numPages;
		const selected = parsePageSpec(pageSpec, totalPages);
		if (selected.length === 0) {
			if (stat) {
				writePdfCache(filePath, { version: PDF_CACHE_VERSION, mtimeMs: stat.mtimeMs, size: stat.size, pageCount: totalPages });
			}
			return { totalPages, pages: [] };
		}
		const converted = await documentToMarkdown(doc, selected);
		if (stat) {
			const markdownPages: Record<string, PdfPage> = {};
			for (const page of converted) markdownPages[String(page.number)] = page;
			writePdfCache(filePath, {
				version: PDF_CACHE_VERSION,
				mtimeMs: stat.mtimeMs,
				size: stat.size,
				pageCount: totalPages,
				markdownPages,
				allMarkdownCached: hasAllCachedPages(markdownPages, totalPages),
			});
		}
		return {
			totalPages,
			pages: converted.map((page) => ({ page: page.number, text: `--- Page ${page.number} ---\n${pageMarkdown(page)}` })),
		};
	} finally {
		await task.destroy();
	}
}

/** pdf_extract: Markdown of the requested pages, `--- Page N ---` headed. */
export async function pdfExtract(filePath: string, pageSpec: string): Promise<string> {
	const { pages } = await pdfExtractPages(filePath, pageSpec);
	if (pages.length === 0) return "No pages selected — page spec matched nothing.";
	return pages.map((p) => p.text).join("\n");
}

export interface PdfSearchHit {
	page: number;
	line: number;
	/** contextLines around the hit, `>>>` marking the hit line. */
	context: string;
}

/** pdf_search: keyword/regex across all pages with context lines.
 *  pageTexts rides along so the agent can extract a hit's full page without
 *  a second pass (the skill pipelines `search → extract` the same way). */
export async function pdfSearch(
	filePath: string,
	query: string,
	opts?: { contextLines?: number; literal?: boolean },
): Promise<{ hits: PdfSearchHit[]; pageTexts: Map<number, string> }> {
	const contextLines = opts?.contextLines ?? 3;
	let pattern: RegExp;
	if (opts?.literal) {
		pattern = new RegExp(escapeRegex(query), "i");
	} else {
		try {
			pattern = new RegExp(query, "i");
		} catch (err) {
			throw new Error(`Invalid regex: ${(err as Error).message}`);
		}
	}
	const stat = statPdfFile(filePath);
	const cached = stat ? readPdfCache(filePath, stat) : null;
	let converted: PdfPage[];
	if (cached?.allMarkdownCached && cached.markdownPages && hasAllCachedPages(cached.markdownPages, cached.pageCount)) {
		converted = Array.from({ length: cached.pageCount }, (_, i) => cached.markdownPages![String(i + 1)]!);
	} else {
		const stored = cached?.markdownPages ?? {};
		const missing = cached
			? Array.from({ length: cached.pageCount }, (_, i) => i + 1).filter((n) => !stored[String(n)])
			: undefined;
		const { doc, task } = await openPdfFile(filePath);
		try {
			const fresh = await documentToMarkdown(doc, missing);
			const merged: Record<string, PdfPage> = { ...stored };
			for (const page of fresh) merged[String(page.number)] = page;
			converted = Array.from({ length: doc.numPages }, (_, i) => merged[String(i + 1)]!).filter(Boolean);
			if (stat) {
				writePdfCache(filePath, {
					version: PDF_CACHE_VERSION,
					mtimeMs: stat.mtimeMs,
					size: stat.size,
					pageCount: doc.numPages,
					...(cached?.info ? { info: cached.info } : {}),
					markdownPages: merged,
					allMarkdownCached: hasAllCachedPages(merged, doc.numPages),
				});
			}
		} finally {
			await task.destroy();
		}
	}
	const hits: PdfSearchHit[] = [];
	const pageTexts = new Map<number, string>();
	for (const page of converted) {
		const i = page.number;
		const text = pageMarkdown(page);
		pageTexts.set(i, text);
		const lines = text.split("\n");
		for (let ln = 0; ln < lines.length; ln++) {
			if (!pattern.test(lines[ln]!)) continue;
			const start = Math.max(0, ln - contextLines);
			const end = Math.min(lines.length, ln + contextLines + 1);
			const context = lines
				.slice(start, end)
				.map((l, j) => `${start + j === ln ? ">>>" : "   "} ${l}`)
				.join("\n");
			hits.push({ page: i, line: ln + 1, context });
		}
	}
	return { hits, pageTexts };
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
