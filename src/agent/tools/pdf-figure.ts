import * as fs from "node:fs/promises";
import { renderOpenPdfPage, type PdfCrop } from "../subagents/headless.ts";
import { openPdfFile } from "../subagents/pdf-ops.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import { learnerImageFromBytes, type LearnerImage } from "./learner-image.ts";

/** Pages and crops render at about this long side; storage caps at 1600 too. */
const FIGURE_LONG_SIDE = 1600;
/** A small crop stops gaining detail here instead of upscaling further. */
const MAX_FIGURE_DPI = 300;

/** A page or crop of the learner's PDF, stored like any learner image. */
export interface PdfFigureImage extends LearnerImage {
	page: number;
	/** Absent for the whole page. */
	crop?: PdfCrop;
}

/** A box in the pixels of the page image the maker was shown. */
export interface CropBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** One page of the learner's PDF, ready for the visual maker to crop. */
export interface PdfFigureSource {
	path: string;
	page: number;
	pageImage: PdfFigureImage;
	crop(box: CropBox, signal?: AbortSignal): Promise<PdfFigureImage>;
	/** Any page or crop image this source produced, by snapshot id. */
	imageFor(snapshotId: string): PdfFigureImage | undefined;
	/** Release the opened PDF and its range readers. */
	close(): Promise<void>;
}

async function openFigurePdf(rawPath: string, page: number, signal?: AbortSignal) {
	signal?.throwIfAborted();
	// Reuse the shared file-access policy, including canonical/symlink checks.
	const path = resolveSourcePath(rawPath);
	let opened: Awaited<ReturnType<typeof openPdfFile>>;
	try {
		const stat = await fs.stat(path);
		if (!stat.isFile()) throw new Error("it is not a regular file");
		if (stat.size === 0) throw new Error("the file is empty");
		opened = await openPdfFile(path, signal);
	} catch (error) {
		signal?.throwIfAborted();
		const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot open PDF ${path}: ${reason}`);
	}
	const { doc, task } = opened;
	if (!Number.isInteger(page) || page < 1 || page > doc.numPages) {
		const pages = doc.numPages;
		await task.destroy();
		signal?.throwIfAborted();
		throw new Error(`PDF ${path} has ${pages} page${pages === 1 ? "" : "s"}; page ${page} does not exist`);
	}
	return { path, doc, close: task.destroy };
}

/** Dispatch-time gate: an unusable PDF or page fails the visual call. */
export async function checkPdfPage(rawPath: string, page: number, signal?: AbortSignal): Promise<string> {
	const { path, close } = await openFigurePdf(rawPath, page, signal);
	await close();
	signal?.throwIfAborted();
	return path;
}

/** Read the requested page once and reuse it for the preview and crops. */
export async function loadPdfFigureSource(rawPath: string, page: number, signal?: AbortSignal): Promise<PdfFigureSource> {
	const { path, doc, close } = await openFigurePdf(rawPath, page, signal);
	try {
		signal?.throwIfAborted();
		const sourcePage = await doc.getPage(page);
		const made = new Map<string, PdfFigureImage>();

		const render = async (crop: PdfCrop | undefined, abort = signal): Promise<PdfFigureImage> => {
			const png = await renderOpenPdfPage(sourcePage, { dpi: MAX_FIGURE_DPI, fitLongSide: FIGURE_LONG_SIDE, crop }, abort);
			abort?.throwIfAborted();
			const image: PdfFigureImage = { ...(await learnerImageFromBytes(png, path, abort)), page, ...(crop ? { crop } : {}) };
			made.set(image.snapshotId, image);
			return image;
		};

		const pageImage = await render(undefined);
		return {
			path,
			page,
			pageImage,
			crop: (box, abort) => render(cropFraction(box, pageImage.width, pageImage.height), abort),
			imageFor: (snapshotId) => made.get(snapshotId),
			close,
		};
	} catch (error) {
		await close().catch(() => {});
		signal?.throwIfAborted();
		throw error;
	}
}

/** Clamp a pixel box to the page and turn it into page fractions. */
export function cropFraction(box: CropBox, pageWidth: number, pageHeight: number): PdfCrop {
	if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) throw new Error("x, y, width and height must be numbers");
	const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));
	const left = clamp(box.x, pageWidth);
	const top = clamp(box.y, pageHeight);
	const right = clamp(box.x + box.width, pageWidth);
	const bottom = clamp(box.y + box.height, pageHeight);
	if (right <= left || bottom <= top) {
		throw new Error(`the crop must cover a positive area inside the ${pageWidth}×${pageHeight} page`);
	}
	const round = (v: number) => Math.round(v * 10_000) / 10_000;
	const x = round(left / pageWidth);
	const y = round(top / pageHeight);
	const width = Math.min(round(right / pageWidth), 1) - x;
	const height = Math.min(round(bottom / pageHeight), 1) - y;
	return {
		x,
		y,
		width: width > 0 ? width : Math.min(1 - x, (right - left) / pageWidth),
		height: height > 0 ? height : Math.min(1 - y, (bottom - top) / pageHeight),
	};
}
