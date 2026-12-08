import fs from "node:fs/promises";
import path from "node:path";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { comparisonPath } from "../agent/tools/file-access.ts";
import { readLibrarySources } from "./library.ts";
import {
	extractOfficePages,
	extractPdfPageFigures,
	renderPdfPagePreview,
	xhtmlToMarkdown,
	type PdfFigureBBox,
	type PdfPageFigure,
	type PdfPagePreviewResult,
	type RenderPdfPagePreviewOptions,
} from "./office-ocr.ts";
import { stores } from "./stores.ts";
import { anchorHtmlFigures, htmlAttribute, saveSourceFigures } from "./source-figures.ts";

export {
	extractPdfPageFigures,
	renderPdfPagePreview,
	type PdfFigureBBox,
	type PdfPageFigure,
	type PdfPagePreviewResult,
	type RenderPdfPagePreviewOptions,
};

export interface LibraryPreviewPayload {
	ok: true;
	title: string;
	filePath: string;
	ext: string;
	page: number;
	totalPages: number;

	kind: "pdf" | "office" | "text";
	pageImageDataUrl?: string;
	figures?: PdfPageFigure[];
	textMarkdown?: string;
}

export interface LibraryPreviewSourceRef {
	id: string;
	filePath: string;
}

export interface LibraryPreviewDependencies {
	librarySources: () => ReadonlyArray<LibraryPreviewSourceRef>;
	graphSources: () => ReadonlyArray<LibraryPreviewSourceRef>;

	readSource: (filePath: string) => Promise<Buffer>;
	renderPdfPage: (filePath: string, pageNumber: number, options?: RenderPdfPagePreviewOptions) => Promise<PdfPagePreviewResult>;
}

const OFFICE_PREVIEW_EXTENSIONS = new Set([".docx", ".pptx", ".epub", ".xlsx"]);
const IMAGE_PLACEHOLDER = "〔图片〕";
const embeddedUrl = /^\s*data:/i;
const embeddedCssImage = /\burl\(\s*['"]?\s*data:image\//i;
const imageMarkdown = new TurndownService();

export function prepareHtmlForMarkdown(
	html: string, imagesAsMarkdown = false,
	onFigures?: (drafts: ReturnType<typeof anchorHtmlFigures>) => void,
): string {
	const { document } = parseHTML(html);
	const figures = anchorHtmlFigures(document);
	onFigures?.(figures);
	for (const element of document.querySelectorAll("*")) {
		if (embeddedCssImage.test(htmlAttribute(element, "style")) || embeddedUrl.test(htmlAttribute(element, "background"))) {
			if (element.localName === "body") element.prepend(`${IMAGE_PLACEHOLDER} `);
			else element.before(`${IMAGE_PLACEHOLDER} `);
		}
		if (element.localName === "img") {
			const src = htmlAttribute(element, "src");
			const alt = htmlAttribute(element, "alt");
			if (embeddedUrl.test(src) || (!src && /(?:^|,)\s*data:/i.test(htmlAttribute(element, "srcset")))) {
				element.replaceWith(` ${alt.trim() || IMAGE_PLACEHOLDER} `);
			} else if (imagesAsMarkdown && src) {
				// The preview's XHTML converter keeps tables, but does not render img tags.
				const image = document.createElement("img");
				image.setAttribute("src", src);
				image.setAttribute("alt", alt);
				image.setAttribute("title", htmlAttribute(element, "title"));
				const wrapper = document.createElement("div");
				wrapper.appendChild(image);
				element.replaceWith(imageMarkdown.turndown(wrapper));
			}
		} else if (element.localName === "a" && /^\s*data:image\//i.test(htmlAttribute(element, "href"))) {
			for (const attr of Array.from(element.attributes)) {
				if (attr.name.toLowerCase() === "href") element.removeAttribute(attr.name);
			}
		}
	}

	const hasEmbeddedStylesheetImage = Array.from(document.querySelectorAll("style"))
		.some((style) => embeddedCssImage.test(style.textContent ?? ""));
	// Scripts, styles and templates are never reading text. Dropping them as elements keeps the
	// regex-based XHTML converter from cutting a script at a "</style>" or "</svg>" inside a string.
	for (const element of Array.from(document.querySelectorAll("script, style, noscript, template"))) element.remove();
	// Inline SVG images carry the same base64 payloads as <img>.
	for (const element of Array.from(document.querySelectorAll("image"))) {
		for (const attr of Array.from(element.attributes)) {
			if (/(?:^|:)href$/i.test(attr.name) && embeddedUrl.test(attr.value)) element.removeAttribute(attr.name);
		}
	}
	if (hasEmbeddedStylesheetImage) {
		const body = document.querySelector("body");
		if (!body) return `<p>${IMAGE_PLACEHOLDER}</p>${document.toString()}`;
		const marker = document.createElement("p");
		marker.textContent = IMAGE_PLACEHOLDER;
		body.prepend(marker);
	}
	return document.toString();
}

function canonicalKey(filePath: string): string {
	const comp = comparisonPath(filePath);
	return process.platform === "win32" ? comp.toLowerCase() : comp;
}

export function splitTextPages(text: string): string[] {
	const normalized = text.replace(/\r\n?/g, "\n");
	if (normalized.includes("\f")) {
		const parts = normalized.split("\f").map((part) => part.trim()).filter(Boolean);
		return parts.length > 0 ? parts : [""];
	}
	const markerRegex = /^\s*---\s*Page\s+\d+\s*---\s*$/gim;
	if (markerRegex.test(normalized)) {
		const parts = normalized.split(/^\s*---\s*Page\s+\d+\s*---\s*$/gim).map((part) => part.trim()).filter(Boolean);
		return parts.length > 0 ? parts : [""];
	}
	return [normalized.trim()];
}

function decodeLibraryText(rawBytes: Buffer) {
	return new TextDecoder(
		rawBytes[0] === 0xff && rawBytes[1] === 0xfe ? "utf-16le"
			: rawBytes[0] === 0xfe && rawBytes[1] === 0xff ? "utf-16be" : "utf-8",
	).decode(rawBytes);
}

export function libraryTextMarkdown(rawBytes: Buffer, ext: string) {
	const rawText = decodeLibraryText(rawBytes);
	return /^\.html?$/i.test(ext) ? xhtmlToMarkdown(prepareHtmlForMarkdown(rawText, true)) : rawText;
}

export async function indexHtmlSource(sourceId: string, rawBytes: Buffer, toMarkdown?: (html: string) => string) {
	let figures: ReturnType<typeof anchorHtmlFigures> = [];
	const html = prepareHtmlForMarkdown(decodeLibraryText(rawBytes), toMarkdown === undefined, (drafts) => { figures = drafts; });
	await saveSourceFigures(sourceId, figures);
	return (toMarkdown ?? xhtmlToMarkdown)(html);
}

export function createLibraryPreviewService(options: Partial<LibraryPreviewDependencies> = {}) {
	const deps: LibraryPreviewDependencies = {
		librarySources: () => readLibrarySources(),
		graphSources: () => stores.graphStore.readSources(),

		readSource: (filePath) => fs.readFile(filePath),
		renderPdfPage: renderPdfPagePreview,
		...options,
	};

	async function previewResponse(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const rawSourceId = url.searchParams.get("sourceId")?.trim() ?? "";
		const rawFilePath = url.searchParams.get("filePath")?.trim() ?? "";
		const rawPage = url.searchParams.get("page")?.trim() ?? "1";

		const sources = [...deps.librarySources(), ...deps.graphSources()];
		// Old reader links can still identify the same registered file by path.
		const sourceId = rawSourceId.split(":")[0];
		const source = sourceId
			? sources.find((entry) => entry.id === sourceId)
			: sources.find((entry) => rawFilePath && canonicalKey(entry.filePath) === canonicalKey(rawFilePath));
		if (!source) return Response.json({ ok: false, error: `找不到已登记的资料：${sourceId || rawFilePath}` }, { status: 404 });
		const file = source.filePath;

		const parsedPage = Number.parseInt(rawPage, 10);
		const requestedPage = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
		const ext = path.extname(file).toLowerCase();
		const title = path.basename(file);

		try {
			if (!(await fs.stat(file)).isFile()) {
				return Response.json({ ok: false, error: `资料路径不是文件：${file}` }, { status: 404 });
			}
			if (ext === ".pdf") {
				const rendered = await deps.renderPdfPage(file, requestedPage);
				const payload: LibraryPreviewPayload = {
					ok: true,
					title,
					filePath: file,
					ext,
					page: rendered.page,
					totalPages: rendered.totalPages,

					kind: "pdf",
					pageImageDataUrl: rendered.pageImageDataUrl,
					figures: rendered.figures,
					...(rendered.textMarkdown ? { textMarkdown: rendered.textMarkdown } : {}),
				};
				return Response.json(payload);
			}

			const rawBytes = await deps.readSource(file);
			if (OFFICE_PREVIEW_EXTENSIONS.has(ext)) {
				const officePages = extractOfficePages(ext, rawBytes);
				const totalPages = Math.max(1, officePages.length);
				const byExplicitPage = officePages.find((item) => item.page === requestedPage);
				const clampedIndex = Math.min(Math.max(1, requestedPage), totalPages) - 1;
				const selected = byExplicitPage ?? officePages[clampedIndex];
				const resolvedPage = byExplicitPage?.page ?? clampedIndex + 1;
				const payload: LibraryPreviewPayload = {
					ok: true,
					title,
					filePath: file,
					ext,
					page: resolvedPage,
					totalPages,

					kind: "office",
					textMarkdown: selected?.text ?? "",
				};
				return Response.json(payload);
			}

			const pages = splitTextPages(libraryTextMarkdown(rawBytes, ext));
			const totalPages = Math.max(1, pages.length);
			const safePage = Math.min(Math.max(1, requestedPage), totalPages);
			const payload: LibraryPreviewPayload = {
				ok: true,
				title,
				filePath: file,
				ext,
				page: safePage,
				totalPages,

				kind: "text",
				textMarkdown: pages[safePage - 1] ?? "",
			};
			return Response.json(payload);
		} catch (error) {
			return Response.json(
				{ ok: false, error: error instanceof Error ? error.message : String(error) },
				{ status: (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 500 },
			);
		}
	}

	return {
		previewResponse,
	};
}

const defaultPreviewService = createLibraryPreviewService();
export const libraryPreviewResponse = defaultPreviewService.previewResponse;
