import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas";
import { Resvg } from "@resvg/resvg-js";
import { parseChemFence, sanitizeInlineSvg } from "../core/visual-blocks.ts";
import { plotSpec, renderPlotSvg, type PlotSpec } from "./plot.ts";

export type FigureLocale = "zh-CN" | "en";
export interface ScienceFallback {
	kind?: "plot" | "chem" | "diagram";
	caption: string;
	plot?: PlotSpec;
	chem?: string;
	svg?: string;
	panels?: { title: string; labels: string[] }[];
	link?: string;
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

function svgPng(svg: string): Buffer {
	const portableSvg = svg.replace(/font-family=(["'])(.*?)\1/gi, 'font-family="' + canvasFont + '"');
	return Buffer.from(new Resvg(portableSvg, {
		fitTo: { mode: "width", value: 960 },
		font: { defaultFontFamily: canvasFont, sansSerifFamily: canvasFont },
	}).render().asPng());
}

export async function renderQuestionDiagram(
	svg: string,
	locale: FigureLocale,
	caption?: string,
	sourceLabel?: string,
): Promise<FigureFallbackAsset> {
	const zh = locale === "zh-CN";
	return {
		bytes: svgPng(svg),
		sourceLabel: sourceLabel ?? (zh ? "题目原图" : "Question diagram"),
		caption: caption?.trim() || (zh ? "题目给出的情境示意。" : "The setup shown in the question."),
	};
}

export function extractDiagramMarkdown(markdown: string): { svg: string; caption?: string } | undefined {
	const match = /```svg\s*\r?\n([\s\S]*?)```/i.exec(markdown);
	if (!match?.[1]) return undefined;
	const clean = sanitizeInlineSvg(match[1]);
	if (!clean) return undefined;
	const trailing = markdown.slice(match.index + match[0].length)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0 && !line.startsWith("```"));
	return { svg: clean, caption: trailing };
}

export function renderScienceSchematic(plan: ScienceFallback, locale: FigureLocale, generated = true): FigureFallbackAsset | undefined {
	const panels = plan.panels?.filter(({ title, labels }) => title && labels.length).slice(0, 3);
	if (!panels?.length) return undefined;
	const canvas = createCanvas(960, 420);
	const ctx = canvas.getContext("2d");
	const zh = locale === "zh-CN";
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.fillStyle = "#202b2b";
	ctx.font = 'bold 30px "' + canvasFont + '"';
	ctx.textAlign = "center";
	ctx.fillText(zh ? "机制示意" : "Mechanism sketch", 480, 54, 850);
	const width = (880 - (panels.length - 1) * 68) / panels.length;
	panels.forEach(({ title, labels }, i) => {
		const x = 40 + (width + 68) * i;
		ctx.fillStyle = i % 2 ? "#e9f3f1" : "#f1edf8";
		ctx.fillRect(x, 95, width, 238);
		ctx.fillStyle = "#202b2b";
		ctx.font = 'bold 25px "' + canvasFont + '"';
		ctx.fillText(title, x + width / 2, 145, width - 24);
		ctx.font = '22px "' + canvasFont + '"';
		labels.slice(0, 3).forEach((label, j) => ctx.fillText(label, x + width / 2, 200 + 43 * j, width - 24));
		if (i < panels.length - 1) {
			ctx.fillStyle = "#315f58";
			ctx.font = 'bold 36px "' + canvasFont + '"';
			ctx.fillText("→", x + width + 34, 220);
		}
	});
	if (plan.link) {
		ctx.fillStyle = "#385452";
		ctx.font = '23px "' + canvasFont + '"';
		ctx.fillText(plan.link, 480, 383, 880);
	}
	return {
		bytes: canvas.toBuffer("image/png"),
		caption: plan.caption,
		sourceLabel: generated ? (zh ? "AI 示意" : "AI schematic") : (zh ? "程序示意" : "Programmatic schematic"),
	};
}

export function renderQuestionSetup(text: string, locale: FigureLocale): FigureFallbackAsset | undefined {
	const zh = locale === "zh-CN";
	const [setup, ...details] = text.split(/(?<=[。？！？!?])\s*|\n{2,}/).map((entry) => entry.trim()).filter(Boolean);
	if (!setup) return undefined;
	return renderScienceSchematic({
		caption: zh ? "题目条件与观察要点。" : "Question setup and points to examine.",
		panels: [
			{ title: zh ? "已知条件" : "Given setup", labels: [setup.slice(0, 88)] },
			{ title: zh ? "观察要点" : "What to examine", labels: [details.at(-1)?.slice(0, 88) ?? (zh ? "找出影响结果的量与关系" : "Identify the quantity and its relationship")] },
		],
	}, locale, false);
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
		const species = [...course.reactants, ...course.products].slice(0, 4);
		if (!species.length) return undefined;
		const { Molecule } = await import("openchemlib");
		const svgs: string[] = [];
		for (const { smiles } of species) {
			const mol = Molecule.fromSmiles(smiles);
			if (mol.getAllAtoms() === 0) throw new Error(`Invalid SMILES: ${smiles}`);
			svgs.push(mol.toSVG(420, 270));
		}
		const images = await Promise.all(svgs.map((svg) => loadImage(svgPng(svg))));
		const canvas = createCanvas(960, 370);
		const ctx = canvas.getContext("2d");
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		const width = 940 / images.length;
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
