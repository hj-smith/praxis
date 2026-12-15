import { randomUUID } from "node:crypto";
import type { Message, ToolResultMessage, Usage, Tool } from "@earendil-works/pi-ai";
import { processImage, type ProcessImageResult } from "../image-processing/index.ts";
import { Type } from "typebox";
import { resolveSourcePath } from "../tools/fs-shared.ts";
import { piEngineFor, type PiEngine } from "../models.ts";
import type { PdfResult, PdfToolInput } from "../../core/contracts.ts";
import { getHeadless, type HeadlessApi } from "./headless.ts";
import { openPdfFile, parsePageSpec, pdfExtractPages, pdfInfo, pdfProbe, pdfSearch } from "./pdf-ops.ts";
import { streamOnce } from "./pi-run.ts";

/**
 * The pdf-reader sub-agent (sources v0, 2026-09): reads a learner-provided
 * PDF on the teacher's behalf — a hand-rolled loop like the visual-maker's
 * (image-in-the-loop can't ride the execute-tool plumbing: rendered pages
 * are shown to THIS agent's eyes, never delivered onward — user-decided).
 *
 * System prompt = the pdf-reader skill's reading doctrine, verbatim in
 * strategy: triage with pdf_info FIRST, then size-based strategy — short
 * PDFs render all pages, medium render flagged (math/image-heavy) pages,
 * long ones search for targeted lookups before reading anything at length.
 *
 * Its final text IS the brief (researcher idiom), with (p. N) citations;
 * runPdfJob wraps it into PdfResult with pagesConsulted tracked by the loop.
 */

const INSTRUCTIONS = `You are a PDF reading specialist. You work for a teacher agent inside a learning
application: given a PDF path and a question, read the document on the teacher's behalf and
produce a focused brief that the teacher can teach from, with page citations.

You operate in an isolated context. The task gives you the PDF path and the question — that is
everything you know.

Reading doctrine — always in this order:
1. TRIAGE FIRST: call pdf_info. It returns page count plus per-page signals (text_length,
   image_count, math_density). Never read or render anything before this.
2. Pick a strategy by document size:
   - SHORT (≤ 10 pages): extract the full text; render every page that has meaningful
     math_density or images (you read equations and diagrams visually, not as extracted text).
   - MEDIUM (11-40 pages): extract promising pages; render only flagged pages (math- or
     image-heavy, or where extraction looks thin).
   - LONG (> 40 pages): pdf_search for the question's key terms first; extract and render only
     the pages that hit. Never read a long document front-to-back.
3. When the extracted text of a page looks math- or diagram-heavy, or garbled, RENDER that
   page and read it visually before drawing conclusions from it.
4. Render DPI guidance: 100 for text-dominant pages, 150 the default, 200 for dense small
   print (math details, fine diagrams).

Tool outputs may be error strings (file unreadable, invalid regex, no hits). Adapt: narrow the
page spec, change the query, lower DPI, or continue with offset when paginated. If the document
genuinely cannot answer the question, say so in the brief instead of inventing content.

Your FINAL assistant message is your entire deliverable — it must stand alone, in this format:
2-6 sentences (or short sections) answering the teacher's question from the document, each
claim cited as (p. N). End with a line "Pages consulted: N, N, …" listing every page you
extracted or rendered.`;

/** Rendered pages per pdf_render call (use offset to continue larger batches). */
const RENDER_BATCH_CAP = 6;
/** Extract output chunk size (use offset to continue reading). */
const EXTRACT_CAP = 24_000;
/** Search hits per page (use offset to continue reading). */
const SEARCH_PAGE_SIZE = 40;

export interface PdfReaderOptions {
	engine?: PiEngine;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	onActivity?: (line: string) => void;
	headless?: HeadlessApi;
	/** Optional assistant-turn cap; omitted = no turn-count limit. */
	maxIterations?: number;
	/** Source chat identity accepted from callers. */
	chatId?: string;
}

export interface PdfReaderInput extends PdfToolInput {}

export function createPdfTools(_pdfPath: string): Record<string, Tool> {
	return {
		pdf_info: {
			name: "pdf_info",
			description: "Metadata + per-page triage signals for the PDF (page count, text length, image count, math density). ALWAYS call this first.",
			parameters: Type.Object({}),
		},
		pdf_extract: {
			name: "pdf_extract",
			description: "Extract text from pages (spec: 'all', '1-5', '1,3,7', '3'). Use offset to continue when output is paginated.",
			parameters: Type.Object({
				pages: Type.String({ description: "Page spec, e.g. 'all', '1-5', '1,3,7'" }),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset to continue a paginated extraction (default 0)" })),
			}),
		},
		pdf_render: {
			name: "pdf_render",
			description:
				`Render pages to images and show them to you for visual reading (equations, diagrams, layout). DPI: 100 text, 150 default, 200 dense small print. Up to ${RENDER_BATCH_CAP} pages per call; use offset to continue larger specs.`,
			parameters: Type.Object({
				pages: Type.String({ description: "Page spec, e.g. '1-3', '2,5,8', or 'all'" }),
				dpi: Type.Optional(
					Type.Integer({ minimum: 72, maximum: 300, description: "Render DPI (100 text / 150 default / 200 dense)" }),
				),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "0-indexed offset into the matched page list to continue rendering (default 0)" })),
			}),
		},
		pdf_search: {
			name: "pdf_search",
			description: "Search the PDF's text by keyword or regex (case-insensitive); returns hits with context lines. Use offset to paginate through additional hits.",
			parameters: Type.Object({
				query: Type.String({ description: "Keyword or regex" }),
				context_lines: Type.Optional(
					Type.Integer({ minimum: 0, maximum: 8, description: "Context lines around each hit (default 3)" }),
				),
				literal: Type.Optional(Type.Boolean({ description: "true = treat the query literally (no regex; default false)" })),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "0-indexed hit offset to continue paginated search results (default 0)" })),
			}),
		},
	};
}

/** pdf_info's body (the loop's dispatch target): the triage readout. */
async function pdfInfoText(pdfPath: string): Promise<string> {
	const info = await pdfInfo(pdfPath);
	const lines = [
		`File: ${info.path}`,
		`Pages: ${info.page_count} (mean text length/page: ${info.mean_text_length})`,
		...info.pages.map(
			(p) =>
				`p${p.page}: len=${p.text_length} img=${p.image_count} math=${p.math_density.toFixed(2)}`,
		),
	];
	return lines.join("\n");
}

/** pdf_extract's body: returns paginated text and the exact page numbers delivered in this slice. */
async function pdfExtractSlice(pdfPath: string, pagesSpec: string, offset = 0): Promise<{ text: string; deliveredPages: number[] }> {
	const { pages } = await pdfExtractPages(pdfPath, pagesSpec);
	if (pages.length === 0) {
		return { text: "No pages selected — page spec matched nothing.", deliveredPages: [] };
	}
	const full = pages.map((p) => p.text).join("\n");
	const start = Math.max(0, offset);
	if (start >= full.length) {
		return { text: `Offset ${start} is beyond end of extracted text (${full.length} chars total).`, deliveredPages: [] };
	}
	const end = Math.min(full.length, start + EXTRACT_CAP);
	const deliveredPages: number[] = [];
	let cursor = 0;
	for (let i = 0; i < pages.length; i++) {
		const seg = pages[i]!;
		const segStart = cursor;
		const segEnd = segStart + seg.text.length;
		if (segEnd > start && segStart < end) deliveredPages.push(seg.page);
		cursor = segEnd + 1; // "\n" separator
	}
	const chunk = full.slice(start, end);
	if (end < full.length) {
		return {
			text: `${chunk}\n\n[Showing chars ${start}-${end} of ${full.length}. Use offset=${end} to continue.]`,
			deliveredPages,
		};
	}
	return { text: chunk, deliveredPages };
}

async function pdfPageCount(pdfPath: string): Promise<number> {
	const { doc, task } = await openPdfFile(pdfPath);
	try {
		return doc.numPages;
	} finally {
		await task.destroy();
	}
}

function toolText(toolCallId: string, toolName: string, value: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: value }],
		isError: value.startsWith("ERROR:"),
		timestamp: Date.now(),
	};
}

export async function runPdfReaderAgent(
	input: PdfReaderInput,
	opts: PdfReaderOptions = {},
): Promise<PdfResult> {
	const maxIterations = opts.maxIterations;
	let pdfPath = input.path;
	let openError: string | null;
	// Source denial is an ordinary upfront PDF failure, before parsing,
	// rendering or any model request (including direct reader invocations).
	try {
		pdfPath = resolveSourcePath(input.path);
		openError = await probeReadable(pdfPath);
	} catch (err) {
		openError = err instanceof Error ? err.message : String(err);
	}
	if (openError) {
		return { path: pdfPath, question: input.question, brief: `PDF failed: ${openError}`, pagesRead: [], pagesConsulted: [] };
	}
	const headless = opts.headless ?? getHeadless();

	const tools = createPdfTools(pdfPath);
	const toolDeclarations = Object.values(tools);
	const engine = opts.engine ?? piEngineFor("pdfReader");
	const reasoning = engine.level;
	const sessionId = randomUUID();
	const lifetime = new AbortController();
	const signal = opts.abortSignal ? AbortSignal.any([opts.abortSignal, lifetime.signal]) : lifetime.signal;
	const prompt = [
		`PDF path: ${pdfPath}`,
		`Question (what the teacher needs from this document): ${input.question || "(no question — give a structural overview)"}`,
		"",
		"Read the document per your doctrine, then produce your final brief in the required format.",
	].join("\n");

	let messages: Message[] = [{ role: "user", content: prompt, timestamp: Date.now() }];
	/** Every page whose text, search hit, or rendered image was actually delivered to the model. */
	const consulted = new Set<number>();
	/** Pages genuinely READ — extract or render output delivered to the model. */
	const read = new Set<number>();
	let finalText = "";
	let totalPagesCache: number | undefined;

	try {
		for (let iteration = 0; maxIterations === undefined || iteration < maxIterations; iteration++) {
			const result = await streamOnce(
				engine,
				INSTRUCTIONS,
				messages,
				toolDeclarations,
				sessionId,
				reasoning,
				signal,
			);
			opts.onUsage?.(result.usage);
			messages = [...messages, result];

			const toolCalls = result.content.filter(
				(c): c is Extract<typeof c, { type: "toolCall" }> => c.type === "toolCall",
			);
			if (toolCalls.length === 0) {
				finalText = result.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("")
					.trim();
				if (consulted.size === 0) {
					const detail = finalText
						? `PDF incomplete: no pages were consulted before finishing. Model reply: ${finalText}`
						: "PDF incomplete: no pages were consulted and no brief was produced.";
					return { path: pdfPath, question: input.question, brief: detail, pagesRead: [], pagesConsulted: [] };
				}
				return {
					path: pdfPath,
					question: input.question,
					brief: finalText || "PDF incomplete: the reader produced no brief text.",
					pagesRead: [...read].sort((a, b) => a - b),
					pagesConsulted: [...consulted].sort((a, b) => a - b),
				};
			}

			const toolResults: ToolResultMessage[] = [];
			let renderedImages: { page: number; image: ProcessImageResult }[] | null = null;

			for (const call of toolCalls) {
				const args = (call.arguments ?? {}) as Record<string, unknown>;
				try {
					if (call.name === "pdf_info") {
						opts.onActivity?.("pdf_info: triaging");
						const r = await pdfInfoText(pdfPath);
						toolResults.push(toolText(call.id, call.name, String(r)));
					} else if (call.name === "pdf_extract") {
						const spec = String(args.pages ?? "all");
						const offset = Math.max(0, numOr(args.offset, 0));
						opts.onActivity?.(`pdf_extract: ${spec}`);
						const { text, deliveredPages } = await pdfExtractSlice(pdfPath, spec, offset);
						toolResults.push(toolText(call.id, call.name, text));
						for (const p of deliveredPages) {
							consulted.add(p);
							read.add(p);
						}
					} else if (call.name === "pdf_search") {
						const query = String(args.query ?? "");
						const contextLines = numOr(args.context_lines, 3);
						const literal = Boolean(args.literal);
						const offset = Math.max(0, numOr(args.offset, 0));
						opts.onActivity?.(`pdf_search: "${query}"`);
						const { hits } = await pdfSearch(pdfPath, query, { contextLines, literal });
						const page = hits.slice(offset, offset + SEARCH_PAGE_SIZE);
						for (const h of page) consulted.add(h.page);
						const remaining = hits.length - (offset + page.length);
						const body =
							hits.length === 0
								? "No hits."
								: page.length === 0
									? `Offset ${offset} is beyond end of search hits (${hits.length} total).`
									: page.map((h) => `=== Page ${h.page}, line ${h.line} ===\n${h.context}`).join("\n") +
										(remaining > 0 ? `\n\n[Showing hits ${offset + 1}-${offset + page.length} of ${hits.length}. Use offset=${offset + page.length} to continue.]` : "");
						toolResults.push(toolText(call.id, call.name, body));
					} else if (call.name === "pdf_render") {
						const spec = String(args.pages ?? "1");
						const dpi = numOr(args.dpi, 150);
						const offset = Math.max(0, numOr(args.offset, 0));
						totalPagesCache ??= await pdfPageCount(pdfPath);
						const matched = parsePageSpec(spec, totalPagesCache);
						const wanted = matched.slice(offset, offset + RENDER_BATCH_CAP);
						opts.onActivity?.(`pdf_render: ${spec} @${dpi}dpi`);
						const pages = wanted.length > 0 ? await headless.renderPdfPages(pdfPath, wanted, { dpi }) : [];
						const processed: { page: number; image: ProcessImageResult }[] = [];
						for (const p of pages) {
							const image = await processImage(p.png, "image/png", { resizeOptions: engine.model.inputLimits?.images?.resize });
							opts.abortSignal?.throwIfAborted();
							processed.push({ page: p.page, image });
							if (image.ok) {
								consulted.add(p.page);
								read.add(p.page);
							}
						}
						if (pages.length === 0) {
							toolResults.push(toolText(call.id, call.name, "ERROR: no pages rendered (spec matched nothing?)"));
						} else {
							renderedImages = [...(renderedImages ?? []), ...processed];
							const nextOffset = offset + wanted.length;
							const moreNote = nextOffset < matched.length
								? ` (${matched.length - nextOffset} more page(s) in spec; use offset=${nextOffset} to continue)`
								: "";
							toolResults.push(
								toolText(
									call.id,
									call.name,
									`Rendered ${pages.length} page(s) at ${dpi} DPI${moreNote} — processed images or explicit omission notes follow below. Read the images carefully (equations, diagrams, layout).`,
								),
							);
						}
					} else {
						toolResults.push(toolText(call.id, call.name, `ERROR: unknown tool "${call.name}"`));
					}
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					toolResults.push(toolText(call.id, call.name, `ERROR: ${msg}`));
				}
			}

			messages = [...messages, ...toolResults];
			if (renderedImages) {
				messages = [
					...messages,
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `The rendered page(s), in order (${renderedImages.map((p) => `p${p.page}`).join(", ")}):`,
							},
							...renderedImages.flatMap(({ page, image }) => image.ok
								? [
									{ type: "text" as const, text: [`Page ${page}`, ...image.hints].join("\n") },
									{ type: "image" as const, data: image.data, mimeType: image.mimeType },
								]
								: [{ type: "text" as const, text: `Page ${page}: ${image.message}` }]),
						],
						timestamp: Date.now(),
					},
				];
			}
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { path: pdfPath, question: input.question, brief: `PDF failed: the reader crashed — ${msg}`, pagesRead: [...read].sort((a, b) => a - b), pagesConsulted: [...consulted].sort((a, b) => a - b) };
	} finally {
		lifetime.abort();
	}

	return {
		path: pdfPath,
		question: input.question,
		brief: finalText || `PDF failed: iteration limit (${maxIterations}) reached without a brief.`,
		pagesRead: [...read].sort((a, b) => a - b),
		pagesConsulted: [...consulted].sort((a, b) => a - b),
	};
}

// ─── small helpers ───────────────────────────────────────────────────────────

function numOr(v: unknown, dflt: number): number {
	return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

/** Cheap upfront readability probe — real parsing happens inside the tools. */
async function probeReadable(pdfPath: string): Promise<string | null> {
	try {
		const fs = await import("node:fs/promises");
		const stat = await fs.stat(pdfPath);
		if (!stat.isFile()) return "not a regular file";
		if (stat.size === 0) return "file is empty";
		await pdfProbe(pdfPath);
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}