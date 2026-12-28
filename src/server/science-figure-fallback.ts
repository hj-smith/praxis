import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { renderAsync, Resvg } from "@resvg/resvg-js";
import { parseChemFence, sanitizeInlineSvg } from "../core/visual-blocks.ts";
import { plotSpec, renderPlotSvg, type PlotSpec } from "./plot.ts";

export type FigureLocale = "zh-CN" | "en";
export interface ScienceFallback {
	kind?: "plot" | "chem" | "diagram";
	caption: string;
	plot?: PlotSpec;
	chem?: string;
	svg?: string;
}
export type FigureFallbackAsset = { bytes: Buffer; caption: string; sourceLabel: string };

const fenced = (text: string, name: string) =>
	text.match(new RegExp("^\\x60{3}" + name + "\\s*\\r?\\n([\\s\\S]*?)^\\x60{3}", "m"))?.[1];

const canvasFont = ["Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "WenQuanYi Zen Hei"]
	.find((name) => GlobalFonts.has(name)) ?? "sans-serif";

/** Extract only explicit visual blocks already authored inline inside the question text
 *  (```plot or ```chem). Never hardcode topic- or question-specific rules. */
export function inlineScienceFallback(text: string, locale: FigureLocale): ScienceFallback | undefined {
	const zh = locale === "zh-CN";
	const inlinePlot = fenced(text, "plot");
	if (inlinePlot) {
		try {
			const parsed = plotSpec.safeParse(JSON.parse(inlinePlot));
			if (parsed.success) {
				return {
					kind: "plot",
					plot: parsed.data,
					caption: zh ? "按题目所给关系绘制的定量曲线。" : "A numerical plot of the relationship in the question.",
				};
			}
		} catch {
			// Ignore malformed inline plot block and let model-driven fallback handle it.
		}
	}
	const chem = fenced(text, "chem");
	if (chem) {
		return {
			kind: "chem",
			chem,
			caption: zh ? "题目中的分子或反应结构。" : "Molecular or reaction structure from the question.",
		};
	}
	return undefined;
}

export function inlineScienceDiagram(text: string): string | undefined {
	const svg = fenced(text, "svg");
	return svg ? sanitizeInlineSvg(svg) ?? undefined : undefined;
}

const portableSvg = (svg: string) => svg.replace(/font-family=(["'])(.*?)\1/gi, 'font-family="' + canvasFont + '"');
const renderOptions = {
	fitTo: { mode: "width", value: 960 },
	font: { defaultFontFamily: canvasFont, sansSerifFamily: canvasFont },
} as const;

function svgPng(svg: string): Buffer {
	return Buffer.from(new Resvg(portableSvg(svg), renderOptions).render().asPng());
}

export async function renderQuestionDiagram(
	svg: string,
	locale: FigureLocale,
	caption?: string,
	sourceLabel?: string,
): Promise<FigureFallbackAsset> {
	const zh = locale === "zh-CN";
	return {
		bytes: Buffer.from((await renderAsync(portableSvg(svg), renderOptions)).asPng()),
		sourceLabel: sourceLabel ?? (zh ? "题目原图" : "Question diagram"),
		caption: caption?.trim() || (zh ? "题目给出的情境示意。" : "The setup shown in the question."),
	};
}

export async function renderScienceFallback(
	plan: ScienceFallback,
	locale: FigureLocale,
): Promise<FigureFallbackAsset | undefined> {
	const zh = locale === "zh-CN";
	if (plan.plot) {
		const spec = plotSpec.parse(plan.plot);
		return {
			bytes: svgPng(renderPlotSvg(spec)),
			caption: plan.caption || (zh ? "按题目关系绘制的定量曲线。" : "A numerical plot of the relationship in the question."),
			sourceLabel: zh ? "程序绘图" : "Computed plot",
		};
	}
	if (plan.chem) {
		const course = parseChemFence(plan.chem);
		const species = [...course.reactants, ...course.products];
		if (!species.length) return undefined;
		const { Molecule } = await import("openchemlib");
		const svgs: string[] = [];
		for (const { smiles } of species) {
			const mol = Molecule.fromSmiles(smiles);
			if (mol.getAllAtoms() === 0) throw new Error(`Invalid SMILES: ${smiles}`);
			svgs.push(mol.toSVG(420, 270));
		}
		const images = await Promise.all(svgs.map((svg) => loadImage(svgPng(svg))));
		const canvas = createCanvas(Math.max(960, images.length * 235 + 20), 370);
		const ctx = canvas.getContext("2d");
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		const width = (canvas.width - 20) / images.length;
		images.forEach((image, i) => {
			const scale = Math.min((width - 75) / image.width, 256 / image.height);
			const center = 10 + (i + 0.5) * width;
			ctx.drawImage(image, center - image.width * scale / 2, 14, image.width * scale, image.height * scale);
			ctx.fillStyle = "#29261f";
			ctx.font = 'bold 25px "' + canvasFont + '"';
			ctx.textAlign = "center";
			if (species[i]?.label) ctx.fillText(species[i]!.label!, center, 316, width - 55);
			if (i < images.length - 1) {
				const boundary = (i + 1) * width + 10;
				const arrow = course.kind === "reaction" ? (i + 1 === course.reactants.length ? "→" : "+") : "·";
				ctx.fillText(arrow, boundary, 145);
			}
		});
		return {
			bytes: canvas.toBuffer("image/png"),
			caption: plan.caption || (zh ? "分子或反应结构示意。" : "Rendered molecular or reaction structure."),
			sourceLabel: zh ? "化学结构绘图" : "Rendered chemical structure",
		};
	}
	if (plan.svg) {
		const clean = sanitizeInlineSvg(plan.svg);
		if (!clean) return undefined;
		return renderQuestionDiagram(
			clean,
			locale,
			plan.caption || (zh ? "概念原理示意图。" : "Concept diagram."),
			zh ? "原理示意图" : "Concept diagram",
		);
	}
	return undefined;
}
