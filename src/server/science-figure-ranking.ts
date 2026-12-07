import { createCanvas, loadImage, type Image } from "@napi-rs/canvas";
import { sanitizeInlineSvg } from "../core/visual-blocks.ts";
import { captionWords, figureFetch, type ScienceFigure } from "./science-figure-sources.ts";

export interface ScienceSearchPlan {
	coreEntity: string;
	synonyms?: string[];
	mechanismOrContext: string;
	queryType: "mechanism" | "data" | "morphology" | "stereo_3d";
	queries: string[];
	chineseQuery?: string;
}

const rejectedFile = /3d[-_ ]*(?:ball|vdw)|ball[-_ ]*and[-_ ]*stick|jmol|(?:^|[._ -])(?:logo|icon|portrait)(?=$|[._ -])/i;
function fitsDimensions(width: number, height: number): boolean {
	return width >= 350 && width / height >= 0.3 && width / height <= 3.5;
}

function normalize(text: string): string {
	return text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "")
		.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function filename(url: string): string {
	return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
}

export function rankScienceCandidates(candidates: ScienceFigure[], plan: ScienceSearchPlan): ScienceFigure[] {
	const entities = [plan.coreEntity, ...(plan.synonyms ?? [])].map(normalize).filter(Boolean);
	const context = new Set(captionWords(plan.mechanismOrContext));
	const mentionsEntity = (value: string) => {
		const text = normalize(value);
		return entities.some((entity) => /\p{Script=Han}/u.test(entity)
			? text.includes(entity)
			: (" " + text + " ").includes(" " + entity + " "));
	};
	return candidates.flatMap((figure) => {
		const file = filename(figure.originalUrl);
		if (plan.queryType !== "stereo_3d" && rejectedFile.test(file)) return [];
		if (figure.width && figure.height && !fitsDimensions(figure.width, figure.height)) return [];
		const entityScore = Number(mentionsEntity(figure.description)) * 6 +
			Number(mentionsEntity(figure.title)) * 4 + Number(mentionsEntity(file)) * 2;
		if (!entityScore) return [];
		const terms = new Set(captionWords([figure.title, figure.description, file].join(" ")));
		const contextScore = [...context].filter((word) => terms.has(word)).length;
		const sourceContext = figure.source === "Wikimedia Commons" ? 0 : 3;
		return [{ figure, score: entityScore + contextScore * 2 + sourceContext }];
	}).sort((a, b) => b.score - a.score).map(({ figure }) => figure);
}

type RasterMime = "image/png" | "image/jpeg" | "image/webp";
export interface FigurePreview {
	figure: ScienceFigure;
	image: Image;
	bytes: Buffer;
	mimeType: RasterMime;
	ext: "png" | "jpg" | "webp";
}

const rasterFormats = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
} as const;

function rasterMime(bytes: Buffer): RasterMime | undefined {
	const prefix = bytes.subarray(0, 8).toString("hex");
	if (prefix === "89504e470d0a1a0a") return "image/png";
	if (prefix.startsWith("ffd8ff")) return "image/jpeg";
	if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
}

async function fetchPreview(
	figure: ScienceFigure,
	request: ReturnType<typeof figureFetch>,
): Promise<FigurePreview | undefined> {
	const load = (url: string) => request(url, async (res) => {
		const bytes = Buffer.from(await res.arrayBuffer());
		const contentType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
		if (contentType === "image/svg+xml" || new URL(url).pathname.endsWith(".svg")) {
			const svg = sanitizeInlineSvg(bytes.toString("utf8"));
			if (!svg) throw new Error("The source SVG cannot be displayed.");
			const image = await loadImage(Buffer.from(svg));
			if (!fitsDimensions(image.width, image.height)) return;
			const scale = Math.min(1, 1200 / Math.max(image.width, image.height));
			const canvas = createCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
			canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
			return { figure, image, bytes: canvas.toBuffer("image/png"), mimeType: "image/png", ext: "png" } satisfies FigurePreview;
		}
		const mime = rasterMime(bytes);
		if (!mime) throw new Error("Unsupported image data: " + contentType);
		const image = await loadImage(bytes);
		if (!fitsDimensions(image.width, image.height)) return;
		// Reusing only decoded raster previews keeps the local route limited to displayable images.
		const ext = rasterFormats[mime];
		return { figure, image, bytes, mimeType: mime, ext } satisfies FigurePreview;
	});
	try {
		const preview = await load(figure.thumbnailUrl);
		if (preview || figure.thumbnailUrl === figure.originalUrl) return preview;
	} catch (error) {
		if (figure.thumbnailUrl === figure.originalUrl) throw error;
	}
	return load(figure.originalUrl);
}

export async function prepareSciencePreviews(
	candidates: ScienceFigure[],
	request: ReturnType<typeof figureFetch>,
	failures: string[],
): Promise<FigurePreview[]> {
	const previews: FigurePreview[] = [];
	while (previews.length < 6 && candidates.length) {
		const batch = candidates.splice(0, 6 - previews.length);
		const downloaded = await Promise.all(batch.map(async (figure) => {
			try {
				return await fetchPreview(figure, request);
			} catch (error) {
				failures.push(figure.source + " [" + figure.title + "]: " + String(error));
				return undefined;
			}
		}));
		previews.push(...downloaded.filter((preview) => preview !== undefined));
	}
	return previews;
}

export function scienceContactSheet(previews: FigurePreview[]): string {
	const cell = 400;
	const canvas = createCanvas(cell * 3, cell * 2);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#eeeeec";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	previews.forEach(({ image }, index) => {
		const left = (index % 3) * cell;
		const top = Math.floor(index / 3) * cell;
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(left + 3, top + 3, cell - 6, cell - 6);
		const ratio = Math.min(374 / image.width, 345 / image.height);
		const width = ratio * image.width;
		const height = ratio * image.height;
		ctx.drawImage(image, left + (cell - width) / 2, top + 40 + (345 - height) / 2, width, height);
		ctx.fillStyle = "#202020";
		ctx.font = "bold 23px sans-serif";
		ctx.fillText("#" + (index + 1), left + 14, top + 31);
	});
	return canvas.toBuffer("image/png").toString("base64");
}
