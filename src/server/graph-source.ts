import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { convertPdf } from "../agent/subagents/pdf-ops.ts";
import { readerParagraphs } from "../../components/language/reader-text.ts";
import { graphConfusions } from "../core/graph-learning.ts";
import { matchGraphSource, type SourcePassage } from "../core/graph-source-anchor.ts";
import type { GraphNode, NotesSource } from "../core/contracts.ts";
import { getGraph } from "../core/graph.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { sourceAttachment } from "./graph-learning.ts";
import { indexHtmlSource, libraryTextMarkdown, splitTextPages, type LibraryPreviewPayload } from "./library-preview.ts";
import { formatSourceFigureLines, readSourceFigures, type SourceFigure } from "./source-figures.ts";
import { extractOfficePages } from "./office-ocr.ts";
import { reviewView } from "./review.ts";
import { stores } from "./stores.ts";

type TextPage = { page: number; text: string };
type TextKind = LibraryPreviewPayload["kind"];
type SourceText = { kind: TextKind; pages: TextPage[]; passages: SourcePassage[] };

function indexSource(kind: TextKind, pages: TextPage[]): SourceText {
	let heading: string | undefined;
	const passages = pages.flatMap(({ page, text }) => readerParagraphs(text, kind).map((text, paragraph) => {
		const title = /^#{1,6}\s+([^\n]+)/.exec(text)?.[1];
		if (title) heading = title.trim();
		return { page, paragraph, heading, text };
	}));
	return { kind, pages, passages };
}

const indexedDir = path.join(/* turbopackIgnore: true */ PATHS.graph, "source-text");
const indexedPath = (id: string) => path.join(indexedDir, encodeURIComponent(id) + ".json");

/** Retain the exact extraction text, including headings, local paragraph
 * positions and any OCR pages that cannot be read again from the file. */
export async function indexImportedGraphSource(id: string, filePath: string, text: string) {
	const ext = path.extname(filePath).toLowerCase();
	const kind = ext === ".pdf" ? "pdf" : [".docx", ".pptx", ".epub", ".xlsx"].includes(ext) ? "office" : "text";
	const html = /^\.html?$/.test(ext);
	const markdown = html ? await indexHtmlSource(id, Buffer.from(text)) : text;
	const pages: TextPage[] = [];
	const markers = [...markdown.matchAll(/^--- Page (\d+) ---[ \t]*$/gm)];
	if (markers[0]?.index === 0) {
		for (const [i, marker] of markers.entries()) {
			pages.push({ page: Number(marker[1]), text: markdown.slice(marker.index + marker[0].length, markers[i + 1]?.index).trim() });
		}
	} else {
		for (const [i, text] of splitTextPages(markdown).entries()) pages.push({ page: i + 1, text });
	}
	await fs.mkdir(indexedDir, { recursive: true });
	writeFileAtomicSync(indexedPath(id), JSON.stringify(indexSource(kind, pages)));
	return markdown;
}

/** Rebuild an HTML source's text and figure indexes without running extraction. */
export async function reindexHtmlGraphSource(id: string, filePath: string) {
	const markdown = await indexHtmlSource(id, await fs.readFile(filePath));
	const pages = splitTextPages(markdown).map((text, i) => ({ page: i + 1, text }));
	await fs.mkdir(indexedDir, { recursive: true });
	writeFileAtomicSync(indexedPath(id), JSON.stringify(indexSource("text", pages)));
}

async function loadOldSource(file: string, ext: string): Promise<SourceText | undefined> {
	const bytes = await fs.readFile(file);
	if (ext === ".pdf" || bytes.subarray(0, 5).toString() === "%PDF-") {
		const pdf = await convertPdf(bytes, Infinity);
		if (pdf.kind !== "converted") return undefined;
		return indexSource("pdf", pdf.pages.map((item) => ({
			page: item.number, text: item.kind === "text" ? item.markdown : "",
		})));
	}
	if ([".docx", ".pptx", ".epub", ".xlsx"].includes(ext)) {
		return indexSource("office", extractOfficePages(ext, bytes).map(({ text, page }, i) => ({ text, page: page ?? i + 1 })));
	}
	return indexSource("text", splitTextPages(libraryTextMarkdown(bytes, ext)).map((text, i) => ({ page: i + 1, text })));
}

const oldSourceCache = new Map<string, { key: string; content: Promise<SourceText | undefined> }>();
export async function readGraphSourceText(source: Pick<NotesSource, "id" | "filePath">) {
	try {
		return JSON.parse(await fs.readFile(indexedPath(source.id), "utf8")) as SourceText;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const file = sourceAttachment(source.filePath);
	if (!file) return undefined;
	const stat = await fs.stat(file);
	const key = String(stat.mtimeMs) + ":" + stat.size;
	const cached = oldSourceCache.get(file);
	if (cached?.key === key) return cached.content;
	const content = loadOldSource(file, path.extname(file).toLowerCase()).catch((error) => {
		if (oldSourceCache.get(file)?.content === content) oldSourceCache.delete(file);
		throw error;
	});
	oldSourceCache.delete(file);
	if (oldSourceCache.size >= 8) oldSourceCache.delete(oldSourceCache.keys().next().value!);
	oldSourceCache.set(file, { key, content });
	return content;
}

export async function graphStudyDetail(node: GraphNode) {
	const { nodes } = getGraph(stores.graphStore);
	const sources = new Map(stores.graphStore.readSources().map((source) => [source.id, source]));
	const ids = new Set(node.provenance.map(({ chatId }) => chatId));
	const anchors = await Promise.all([...ids].map(async (sourceId) => {
		const source = sources.get(sourceId);
		if (!source) return undefined;
		const indexed = await readGraphSourceText(source).catch(() => undefined);
		if (!indexed) return undefined;
		const match = matchGraphSource(node, indexed.passages);
		return match && { sourceId, ...match };
	}));
	return {
		confusions: graphConfusions(nodes, reviewView().confusionPairs, node.id)
			.map(({ id, name, statement }) => ({ id, name, statement })),
		sourceAnchors: anchors.filter((anchor) => anchor !== undefined),
	};
}

export function graphSourceFigureLines(nodes: readonly GraphNode[], lessonSourceId?: string) {
	const sources = new Map(stores.graphStore.readSources().map((source) => [source.id, source]));
	const indexes = new Map<string, { catalog: SourceFigure[]; indexed?: SourceText }>();
	const sections = new Set<string>();
	const matches: Array<{ sourceId: string; figure: SourceFigure }> = [];
	for (const node of nodes) {
		for (const sourceId of new Set(node.provenance.map(({ chatId }) => chatId))) {
			if (lessonSourceId && sourceId !== lessonSourceId) continue;
			const source = sources.get(sourceId);
			if (!source || !/\.html?$/i.test(source.filePath)) continue;
			let entry = indexes.get(sourceId);
			if (!entry) {
				const catalog = readSourceFigures(sourceId);
				entry = { catalog };
				if (catalog.length) {
					try {
						entry.indexed = JSON.parse(readFileSync(indexedPath(sourceId), "utf8")) as SourceText;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
				}
				indexes.set(sourceId, entry);
			}
			const { catalog, indexed } = entry;
			const anchor = indexed && matchGraphSource(node, indexed.passages);
			if (!anchor) continue;
			const section = JSON.stringify([sourceId, anchor.heading]);
			if (sections.has(section)) continue;
			sections.add(section);
			matches.push(...catalog.filter((figure) => figure.heading === (anchor.heading ?? "")).map((figure) => ({ sourceId, figure })));
			if (matches.length >= 8) return formatSourceFigureLines(matches);
		}
	}
	return formatSourceFigureLines(matches);
}

export async function graphSourcePage(id: string, page: number, withParagraphs = false): Promise<(LibraryPreviewPayload & { paragraphs?: string[] }) | undefined> {
	const source = stores.graphStore.readSources().find((entry) => entry.id === id);
	if (!source) return undefined;
	const indexed = await readGraphSourceText(source);
	if (!indexed?.pages.length) return undefined;
	const totalPages = indexed.pages.at(-1)!.page;
	const current = Math.max(1, Math.min(page, totalPages));
	const textMarkdown = indexed.pages.find((entry) => entry.page === current)?.text ?? "";
	return {
		ok: true, title: path.basename(source.filePath), filePath: source.filePath,
		ext: path.extname(source.filePath), kind: indexed.kind, unverified: true, page: current, totalPages,
		textMarkdown,
		...(withParagraphs && { paragraphs: readerParagraphs(textMarkdown, indexed.kind) }),
	};
}
