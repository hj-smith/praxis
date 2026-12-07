import { z } from "zod";
import { compileMathExpression, MathExpressionError } from "../core/micro-lab.ts";
import { BUILTIN_THEMES, PRAXIS_LIGHT_THEME_ID, PRAXIS_DARK_THEME_ID } from "../core/themes.ts";

const axisLabel = z.string().trim().min(1).max(80);
const plotSpec = z.object({
	x: z.object({ label: axisLabel, min: z.number(), max: z.number() }).refine(({ min, max }) => min < max && Number.isFinite(max - min)),
	y: z.object({ label: axisLabel, log: z.boolean().optional() }),
	series: z.array(z.object({
		label: z.string().trim().min(1).max(36),
		expr: z.string().min(1).max(400),
		params: z.record(z.string(), z.number()).optional(),
	})).min(1).max(6),
	marks: z.array(z.object({ x: z.number(), label: z.string().trim().min(1).max(28) })).max(8).optional(),
});

export type PlotSpec = z.infer<typeof plotSpec>;
type Tick = { value: number; label: string };
const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const powerLabel = (exponent: number) => "10" + String(exponent).replace(/\d/g, (digit) => SUPERSCRIPT[Number(digit)]!).replace("-", "⁻");
const numberLabel = (value: number) => Number(value.toPrecision(5)).toString().replace("e+", "e");
const xml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);

function linearTicks(min: number, max: number, target: number): Tick[] {
	const rough = (max - min) / target;
	const magnitude = 10 ** Math.floor(Math.log10(rough));
	const step = magnitude * ([1, 2, 2.5, 5, 10].find((factor) => factor >= rough / magnitude) ?? 10);
	const first = Math.ceil(min / step - 1e-10);
	const last = Math.floor(max / step + 1e-10);
	if (!Number.isFinite(first) || !Number.isFinite(last)) return [{ value: min, label: numberLabel(min) }, { value: max, label: numberLabel(max) }];
	return Array.from({ length: Math.min(target + 1, last - first + 1) }, (_, i) => {
		const value = (first + i) * step;
		return { value, label: numberLabel(value) };
	});
}

function logTicks(minPower: number, maxPower: number): Tick[] {
	const first = Math.ceil(minPower);
	const last = Math.floor(maxPower);
	if (last - first < 1) {
		return linearTicks(10 ** minPower, 10 ** maxPower, 5).map(({ value, label }) => ({ value: Math.log10(value), label }));
	}
	const stride = Math.ceil((last - first) / 7);
	return Array.from({ length: Math.floor((last - first) / stride) + 1 }, (_, i) => {
		const value = first + i * stride;
		return { value, label: powerLabel(value) };
	});
}

export function evaluatePlot(spec: PlotSpec) {
	const { min, max } = spec.x;
	const marks = (spec.marks ?? []).filter(({ x }) => min <= x && x <= max);
	const samples = Array.from({ length: 257 }, (_, i) => i === 256 ? max : min + (max - min) * (i / 256));
	return spec.series.map(({ label, expr, params }) => {
		const evaluate = compileMathExpression(expr);
		const calculate = (x: number) => {
			const y = evaluate({ ...params, x });
			return Number.isFinite(y) && (!spec.y.log || y > 0) ? y : undefined;
		};
		return {
			label,
			points: samples.map((x) => ({ x, y: calculate(x) })),
			marks: marks.map((mark) => ({ ...mark, y: calculate(mark.x) })),
		};
	});
}

export function renderPlotSvg(spec: PlotSpec, { dark = false, compact = false } = {}) {
	const series = evaluatePlot(spec);
	const log = spec.y.log;
	const scale = (y: number) => log ? Math.log10(y) : y;
	const yValues = series.flatMap(({ points, marks }) => [...points, ...marks].flatMap(({ y }) => y === undefined ? [] : [scale(y)]));
	if (yValues.length === 0) throw new MathExpressionError(log ? "对数轴需要正数结果。" : "公式在横轴范围内没有可绘制的数值。");
	const rawMin = Math.min(...yValues);
	const rawMax = Math.max(...yValues);
	const pad = rawMax === rawMin ? (Math.abs(rawMin) * 0.1 || 1) : (rawMax / 25 - rawMin / 25);
	const yMin = Math.max(-Number.MAX_VALUE, rawMin - pad);
	const yMax = Math.min(Number.MAX_VALUE, rawMax + pad);
	const marks = series[0]!.marks;
	const width = compact ? 420 : 580;
	const left = 83, right = width - 19;
	const px = (x: number) => left + (x - spec.x.min) / (spec.x.max - spec.x.min) * (right - left);
	const rowEnds: number[] = [];
	const markLabels = [...marks].sort((a, b) => a.x - b.x).map((mark) => {
		const x = px(mark.x);
		const halfWidth = [...mark.label].reduce((sum, char) => sum + (/[^\u0000-\u00ff]/u.test(char) ? 13 : 8), 0) / 2;
		const center = Math.max(10 + halfWidth, Math.min(width - 10 - halfWidth, x));
		const openRow = rowEnds.findIndex((end) => center - halfWidth >= end + 8);
		const row = openRow === -1 ? rowEnds.length : openRow;
		rowEnds[row] = center + halfWidth;
		return { x, center, row, label: mark.label };
	});
	const top = rowEnds.length ? 15 + 19 * rowEnds.length : 18;
	const bottom = top + (compact ? 202 : 234);
	const legendRows = Math.ceil(series.length / 2);
	const height = bottom + 64 + legendRows * 23;
	const py = (y: number) => bottom - ((y / 2 - yMin / 2) / (yMax / 2 - yMin / 2)) * (bottom - top);
	const { colors, vars } = BUILTIN_THEMES.find((theme) => theme.id === (dark ? PRAXIS_DARK_THEME_ID : PRAXIS_LIGHT_THEME_ID))!;
	const inks = [colors.accent, vars?.["--ring"] ?? colors.text, colors.success, colors.warning, colors.error, colors.text];
	const styles = ["", "", "6 3", "6 3", "3 3", "3 3"];
	const font = 'system-ui, "Microsoft YaHei", "PingFang SC", sans-serif';
	const line = (x1: number, y1: number, x2: number, y2: number, stroke: string, dash?: string) =>
		`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`;
	const label = (x: number, y: number, text: string, anchor = "middle", extra = "") =>
		`<text x="${x}" y="${y}" text-anchor="${anchor}"${extra}>${xml(text)}</text>`;
	const out = [
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${xml(`${spec.y.label} — ${spec.x.label}`)}">`,
		`<rect width="${width}" height="${height}" rx="10" fill="${colors.surface}"/>`,
		`<g font-family='${font}' font-size="13" fill="${colors.text}">`,
	];
	for (const { value, label: tick } of log ? logTicks(yMin, yMax) : linearTicks(yMin, yMax, 6)) {
		const y = py(value);
		out.push(line(left, y, right, y, colors.border), label(left - 7, y + 4, tick, "end"));
	}
	for (const { value, label: tick } of linearTicks(spec.x.min, spec.x.max, compact ? 5 : 7)) {
		const x = px(value);
		out.push(line(x, top, x, bottom, colors.border), label(x, bottom + 18, tick));
	}
	out.push(line(left, top, left, bottom, colors.textMuted), line(left, bottom, right, bottom, colors.textMuted));
	for (const mark of markLabels) {
		out.push(line(mark.x, top, mark.x, bottom, colors.textMuted, "4 4"), label(mark.center, 18 + mark.row * 19, mark.label));
	}
	for (const [i, item] of series.entries()) {
		const color = inks[i]!;
		const dash = styles[i];
		let pen = false;
		const curve = item.points.map(({ x, y }) => {
			if (y === undefined) { pen = false; return ""; }
			const command = pen ? "L" : "M";
			pen = true;
			return `${command}${px(x).toFixed(2)} ${py(scale(y)).toFixed(2)}`;
		}).filter(Boolean).join(" ");
		out.push(`<path d="${curve}" fill="none" stroke="${color}" stroke-width="2.6"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`);
		for (const mark of item.marks) {
			if (mark.y === undefined) continue;
			out.push(`<circle cx="${px(mark.x)}" cy="${py(scale(mark.y))}" r="4" fill="${color}" stroke="${colors.surface}" data-x="${mark.x}" data-y="${mark.y}" data-series="${xml(item.label)}"><title>${xml(`${item.label}，x=${mark.x}，y=${numberLabel(mark.y)}`)}</title></circle>`);
		}
		const keyX = left + (i % 2) * ((right - left) / 2);
		const keyY = bottom + 58 + Math.floor(i / 2) * 23;
		out.push(line(keyX, keyY - 4, keyX + 19, keyY - 4, color, dash), label(keyX + 25, keyY, item.label, "start"));
	}
	const yCenter = (top + bottom) / 2;
	out.push(label((left + right) / 2, bottom + 40, spec.x.label, "middle", ' font-size="15"'));
	out.push(label(21, yCenter, spec.y.label, "middle", ` font-size="15" transform="rotate(-90 21 ${yCenter})"`));
	return out.join("") + "</g></svg>";
}

export async function plotResponse(request: Request) {
	const body: unknown = await request.json().catch(() => null);
	const spec = plotSpec.safeParse(body);
	if (!spec.success) return Response.json({ error: "曲线图需要横纵轴标签、递增的横轴范围及至少一条公式。" }, { status: 400 });
	const options = new URL(request.url).searchParams;
	try {
		const svg = renderPlotSvg(spec.data, { dark: options.get("theme") === "dark", compact: options.has("compact") });
		return new Response(svg, { headers: { "Content-Type": "image/svg+xml; charset=utf-8" } });
	} catch (error) {
		if (!(error instanceof MathExpressionError)) throw error;
		return Response.json({ error: error.message }, { status: 400 });
	}
}
