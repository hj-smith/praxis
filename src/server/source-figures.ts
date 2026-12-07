import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parseHTML } from "linkedom";
import { PATHS } from "../../config.ts";
import { checkImageDimensions } from "../agent/tools/learner-image-dimensions.ts";
import { detectSupportedImageMimeType } from "../agent/image-processing/index.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export interface SourceFigure {
	figureId: string;
	label: string;
	caption: string;
	heading: string;
	file: string;
	width: number;
	height: number;
}

type FigureDraft = Pick<SourceFigure, "figureId" | "label" | "caption" | "heading"> & {
	image: Element;
	dataUrl?: string;
};

const FIGURE_NUMBER = /^(?:图\s*\d+(?:\.\d+)*|Fig\.?\s*\d+(?:\.\d+)*)/i;
const ROOT = path.join(/* turbopackIgnore: true */ PATHS.data, "source-figures");
const catalogPath = (sourceId: string) => path.join(/* turbopackIgnore: true */ ROOT, encodeURIComponent(sourceId) + ".json");
const imageTypes = {
	".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml",
} as const;

function cleanText(text: string | null | undefined) {
	return (text ?? "").replace(/\s+/g, " ").trim();
}

export function htmlAttribute(element: Element, name: string): string {
	return element.getAttribute(name) ?? Array.from(element.attributes).find((attr) => attr.name.toLowerCase() === name)?.value ?? "";
}

function figureCaption(image: Element): string {
	const explicit = image.closest("figure")?.querySelector("figcaption");
	if (explicit?.textContent?.trim()) {
		const text = cleanText(explicit.textContent);
		const lead = cleanText(explicit.firstElementChild?.textContent);
		// <b>图 0.1</b>110 °C … joins the figure number to the first number in prose.
		return lead && FIGURE_NUMBER.exec(lead)?.[0] === lead && text.startsWith(lead)
			? lead + " " + text.slice(lead.length)
			: text;
	}
	// Some exports wrap the image in a link or a paragraph of its own.
	let block = image;
	while (block.parentElement?.children.length === 1 && block.parentElement.matches("a, p, div, picture")) {
		block = block.parentElement;
	}
	for (const sibling of [block.nextElementSibling, block.previousElementSibling]) {
		const text = cleanText(sibling?.textContent);
		if (sibling?.matches("figcaption, .caption, .figcaption, .figure-caption") || FIGURE_NUMBER.test(text)) return text;
	}
	return cleanText(image.querySelector("title")?.textContent || htmlAttribute(image, "title") || htmlAttribute(image, "alt"));
}

/** Replace a figure in reading order while its original element still carries the bytes. */
export function anchorHtmlFigures(document: Document): FigureDraft[] {
	const drafts: FigureDraft[] = [];
	const ids = new Set<string>();
	let heading = "";
	for (const element of document.querySelectorAll("h1, h2, h3, h4, h5, h6, img, svg")) {
		if (element.closest("script, style, noscript, template") || element.parentElement?.closest("svg")) continue;
		if (/^h[1-6]$/i.test(element.localName)) {
			heading = cleanText(element.textContent);
			continue;
		}
		const dataUrl = htmlAttribute(element, "src").trim();
		if (element.localName === "img" && !/^data:image\//i.test(dataUrl ?? "")) continue;
		const title = figureCaption(element);
		const number = FIGURE_NUMBER.exec(title)?.[0];
		const numericId = number?.match(/\d+(?:\.\d+)*/)?.[0]?.replace(/\./g, "_");
		const index = drafts.length + 1;
		const candidate = numericId ? `fig_${numericId}` : `fig_auto_${index}`;
		const figureId = ids.has(candidate) ? `${candidate}_${index}` : candidate;
		const label = number?.replace(/^图\s*/, "图 ").replace(/^Fig\.?\s*/i, "Fig. ") ?? "图片";
		const caption = title.slice(number?.length ?? 0).replace(/^[\s:：.、–-]+/, "");
		drafts.push({ figureId, label, caption, heading, image: element, dataUrl });
		ids.add(figureId);
		element.replaceWith(`〔${label}${caption ? `：${[...caption].slice(0, 40).join("")}` : ""}〕`);
	}
	return drafts;
}

function svgFile(bytes: Buffer) {
	const svg = parseHTML(bytes.toString("utf8")).document.querySelector("svg");
	if (!svg) throw new Error("资料图的 SVG 缺少根元素");
	if (!svg.getAttribute("xmlns")) {
		svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
		bytes = Buffer.from(svg.toString());
	}
	const viewBox = (svg.getAttribute("viewBox") ?? svg.getAttribute("viewbox"))?.trim().split(/[\s,]+/).map(Number);
	const width = Number((svg.getAttribute("width") ?? "").replace(/px$/i, "")) || viewBox?.[2] || 300;
	const height = Number((svg.getAttribute("height") ?? "").replace(/px$/i, "")) || viewBox?.[3] || 150;
	return { bytes, extension: ".svg", width, height };
}

function figureFile(draft: FigureDraft) {
	if (draft.image.localName === "svg") {
		if (!draft.image.getAttribute("xmlns")) draft.image.setAttribute("xmlns", "http://www.w3.org/2000/svg");
		return svgFile(Buffer.from(draft.image.toString()));
	}
	const [header, payload] = draft.dataUrl!.split(/,(.*)/s, 2);
	if (!payload) return;
	const bytes = /;base64$/i.test(header!) ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload));
	if (/^data:image\/svg\+xml(?:;|$)/i.test(header!)) return svgFile(bytes);
	const mime = detectSupportedImageMimeType(bytes);
	const extension = Object.entries(imageTypes).find(([, type]) => mime === type)?.[0];
	if (!mime || !extension) return;
	return { bytes, extension, ...checkImageDimensions(bytes, mime) };
}

export async function saveSourceFigures(sourceId: string, drafts: readonly FigureDraft[]) {
	const dir = path.join(/* turbopackIgnore: true */ ROOT, sourceId);
	await fs.mkdir(dir, { recursive: true });
	const figures: SourceFigure[] = [];
	for (const draft of drafts) {
		const asset = figureFile(draft);
		if (!asset) continue;
		const { bytes, extension, width, height } = asset;
		const { figureId, label, caption, heading } = draft;
		const fingerprint = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
		const name = `${figureId}-${fingerprint}${extension}`;
		writeFileAtomicSync(path.join(/* turbopackIgnore: true */ dir, name), bytes);
		figures.push({ figureId, label, caption, heading, file: `${sourceId}/${name}`, width, height });
	}
	writeFileAtomicSync(catalogPath(sourceId), JSON.stringify(figures));
	return figures;
}

export function readSourceFigures(sourceId: string): SourceFigure[] {
	try {
		return JSON.parse(readFileSync(catalogPath(sourceId), "utf8")) as SourceFigure[];
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return [];
	}
}

export async function readSourceFigure(sourceId: string, figureId: string) {
	const figure = readSourceFigures(sourceId).find((entry) => entry.figureId === figureId);
	if (!figure) return;
	const bytes = await fs.readFile(path.join(/* turbopackIgnore: true */ ROOT, figure.file));
	const mime = imageTypes[path.extname(figure.file) as keyof typeof imageTypes];
	return { figure, bytes, mime };
}

export function formatSourceFigureLines(
	matches: readonly { sourceId: string; figure: SourceFigure }[],
): string[] {
	const unique = new Map<string, typeof matches[number]>();
	for (const match of matches) {
		unique.set(`${match.sourceId}/${match.figure.figureId}`, match);
		if (unique.size === 8) break;
	}
	return [...unique.values()].map(({ sourceId, figure: { figureId, label, caption } }) =>
		`${figureId}：${label}${caption ? ` ${[...caption].slice(0, 72).join("")}` : ""}（sourceId: ${sourceId}）`);
}

export function figuresInSection(sourceId: string, heading: string | undefined) {
	const leaf = cleanText(heading?.split(" / ").at(-1)).replace(/\\([_*])/g, "$1");
	return readSourceFigures(sourceId).filter((figure) => figure.heading === leaf)
		.map((figure) => ({ sourceId, figure }));
}
