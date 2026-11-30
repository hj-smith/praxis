"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	CheckCircle2,
	Compass,
	Crosshair,
	Eraser,
	GitCommitHorizontal,
	Keyboard,
	Play,
	RotateCcw,
	SlidersHorizontal,
	Sparkles,
} from "lucide-react";
import { useI18n, useT } from "@/lib/i18n";
import {
	BUILTIN_MICRO_LABS,
	comparePredictionCurve,
	defaultParameterValues,
	evaluateMicroLabSecondarySeries,
	evaluateMicroLabSeries,
	localizeMicroLabSpec,
	resolveSecondarySeries,
	synthesizeMicroLabForNode,
	type MicroLabComparison,
	type MicroLabCompletionPayload,
	type MicroLabLocale,
	type MicroLabPoint,
	type MicroLabSpec,
} from "@/src/core";

export type MicroLabPhase = "predict" | "observe" | "explain";
export type MicroLabConfidence = 25 | 50 | 75 | 95;

export interface MicroLabCardProps {
	spec?: MicroLabSpec;
	initialNodeId?: string;
	initialNodeName?: string;
	initialStatement?: string;
	onComplete?: (payload: MicroLabCompletionPayload) => void;
	onSelectNode?: (nodeId: string) => void;
	className?: string;
}

export interface MicroLabWorkbenchProps {
	initialSpecId?: string;
	initialNodeId?: string;
	initialNodeName?: string;
	initialStatement?: string;
	onComplete?: (payload: MicroLabCompletionPayload) => void;
	onSelectNode?: (nodeId: string) => void;
	className?: string;
}

const CONFIDENCE_LEVELS: readonly MicroLabConfidence[] = [25, 50, 75, 95];

const SVG_WIDTH = 680;
const SVG_HEIGHT = 340;
const PAD_LEFT = 62;
const PAD_RIGHT = 24;
const PAD_TOP = 22;
const PAD_BOTTOM = 46;
const PLOT_W = SVG_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = SVG_HEIGHT - PAD_TOP - PAD_BOTTOM;

interface CopyTable {
	phasePredict: string;
	phaseObserve: string;
	phaseExplain: string;
	drawCanvasAria: string;
	emptyCanvasHint: string;
	keyboardModeBtn: string;
	freehandModeBtn: string;
	keyboardStationHelp: string;
	applyFivePointBtn: string;
	markInflectionBtn: string;
	markingInflectionActive: string;
	clearInflectionBtn: string;
	clearCurveBtn: string;
	confidenceLabel: string;
	runSimulationBtn: string;
	formulaError: string;
	generationError: string;
	redrawPredictionBtn: string;
	revealExplanationBtn: string;
	resetParamsBtn: string;
	parametersHeading: string;
	mechanismHeading: string;
	governingLawLabel: string;
	linkedNodesLabel: string;
	legendPrediction: string;
	legendSimulated: string;
	legendBaseline: string;
	legendInflectionPin: string;
	legendMaxGap: string;
	metricCorrelation: string;
	metricInflectionDelta: string;
	metricNormalizedRmse: string;
	verdictAligned: string;
	verdictPartial: string;
	verdictInverted: string;
	confidenceStated: (pct: number) => string;
	presetPickerLabel: string;
	generateBespokeBtn: string;
	generatingBtn: string;
	stationLabel: (idx: number, xText: string) => string;
}

const COPY: Record<MicroLabLocale, CopyTable> = {
	"zh-CN": {
		phasePredict: "1 · 先猜走势",
		phaseObserve: "2 · 对比结果",
		phaseExplain: "3 · 看清原理",
		drawCanvasAria: "走势预测画板",
		emptyCanvasHint: "在图中按住拖动画出你猜的变化趋势，也可以用下方「5 点调节」",
		keyboardModeBtn: "5 点调节",
		freehandModeBtn: "手绘曲线",
		keyboardStationHelp: "拖动 5 个位置的高低，连成你猜测的曲线：",
		applyFivePointBtn: "先放一条平线",
		markInflectionBtn: "标出转折位置",
		markingInflectionActive: "在图中点一下标出转折点…",
		clearInflectionBtn: "取消转折标记",
		clearCurveBtn: "重画",
		confidenceLabel: "把握程度",
		runSimulationBtn: "看看真实走势",
		formulaError: "公式错误",
		generationError: "定制微实验失败",
		redrawPredictionBtn: "回去重猜一次",
		revealExplanationBtn: "查看原因分析",
		resetParamsBtn: "恢复默认参数",
		parametersHeading: "动手调参数看看怎么变",
		mechanismHeading: "背后的道理与公式",
		governingLawLabel: "计算关系式",
		linkedNodesLabel: "相关知识点",
		legendPrediction: "你猜的走势",
		legendSimulated: "实际计算走势",
		legendBaseline: "默认条件下的参考线",
		legendInflectionPin: "你标的转折点",
		legendMaxGap: "差距最大的一段",
		metricCorrelation: "趋势吻合度",
		metricInflectionDelta: "转折点偏差",
		metricNormalizedRmse: "整体误差",
		verdictAligned: "猜得很准",
		verdictPartial: "大方向对，细节有差",
		verdictInverted: "刚好想反了",
		confidenceStated: (pct) => `把握度 ${pct}%`,
		presetPickerLabel: "换个例子试试",
		generateBespokeBtn: "按当前知识点生成",
		generatingBtn: "正在生成…",
		stationLabel: (idx, xText) => `第 ${idx + 1} 点 (x = ${xText})`,
	},
	en: {
		phasePredict: "1 · Predict",
		phaseObserve: "2 · Observe",
		phaseExplain: "3 · Explain",
		drawCanvasAria: "Micro-Lab prediction coordinate plane",
		emptyCanvasHint: "Drag across the plane to sketch your prediction, or switch to 5-Point Keyboard Mode",
		keyboardModeBtn: "5-Point Keyboard",
		freehandModeBtn: "Freehand Draw",
		keyboardStationHelp: "Set vertical values at 5 evenly spaced x-stations to shape your prediction curve:",
		applyFivePointBtn: "Seed flat baseline",
		markInflectionBtn: "Mark inflection",
		markingInflectionActive: "Click plot to pin…",
		clearInflectionBtn: "Clear pin",
		clearCurveBtn: "Clear curve",
		confidenceLabel: "Confidence",
		runSimulationBtn: "Run simulation & compare",
		formulaError: "Formula error",
		generationError: "Could not generate the Micro-Lab",
		redrawPredictionBtn: "Redraw prediction",
		revealExplanationBtn: "Reveal causal mechanism",
		resetParamsBtn: "Reset defaults",
		parametersHeading: "Live Counterfactual Parameters",
		mechanismHeading: "Causal Mechanism & Governing Law",
		governingLawLabel: "Model law",
		linkedNodesLabel: "Anchored propositions",
		legendPrediction: "Your prediction",
		legendSimulated: "Simulated curve",
		legendBaseline: "Default baseline",
		legendInflectionPin: "Marked inflection",
		legendMaxGap: "Max intuition gap",
		metricCorrelation: "Shape corr.",
		metricInflectionDelta: "Feature Δx",
		metricNormalizedRmse: "Norm. RMSE",
		verdictAligned: "Trajectory aligned",
		verdictPartial: "Partial match",
		verdictInverted: "Intuition inverted",
		confidenceStated: (pct) => `Stated confidence ${pct}%`,
		presetPickerLabel: "Micro-Lab scenario",
		generateBespokeBtn: "Tailor to topic",
		generatingBtn: "Synthesizing…",
		stationLabel: (idx, xText) => `Station ${idx + 1} (x = ${xText})`,
	},
};

function formatTick(v: number, span: number): string {
	if (Math.abs(v) < 1e-9) return "0";
	if (span >= 100) return v.toFixed(0);
	if (span >= 10) return Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1);
	if (span >= 1) return Number.isInteger(v) ? v.toFixed(0) : v.toFixed(2);
	return v.toFixed(2);
}

function toSvgX(x: number, xMin: number, xMax: number): number {
	const span = Math.max(1e-9, xMax - xMin);
	return PAD_LEFT + ((x - xMin) / span) * PLOT_W;
}

function toSvgY(y: number, yMin: number, yMax: number): number {
	const span = Math.max(1e-9, yMax - yMin);
	const clamped = Math.min(Math.max(y, yMin - span * 0.2), yMax + span * 0.2);
	return PAD_TOP + (1 - (clamped - yMin) / span) * PLOT_H;
}

function fromSvgCoords(
	svgX: number,
	svgY: number,
	xMin: number,
	xMax: number,
	yMin: number,
	yMax: number,
): MicroLabPoint {
	const nx = Math.min(1, Math.max(0, (svgX - PAD_LEFT) / PLOT_W));
	const ny = Math.min(1, Math.max(0, 1 - (svgY - PAD_TOP) / PLOT_H));
	return {
		x: xMin + nx * (xMax - xMin),
		y: yMin + ny * (yMax - yMin),
	};
}

function buildPolylinePath(
	points: ReadonlyArray<MicroLabPoint>,
	xMin: number,
	xMax: number,
	yMin: number,
	yMax: number,
): string {
	if (points.length === 0) return "";
	let d = "";
	for (let i = 0; i < points.length; i++) {
		const pt = points[i]!;
		const sx = toSvgX(pt.x, xMin, xMax).toFixed(2);
		const sy = toSvgY(pt.y, yMin, yMax).toFixed(2);
		d += i === 0 ? `M ${sx} ${sy}` : ` L ${sx} ${sy}`;
	}
	return d;
}

export function MicroLabCard({
	spec: externalSpec,
	initialNodeId,
	initialNodeName,
	initialStatement,
	onComplete,
	onSelectNode,
	className,
}: MicroLabCardProps) {
	const { locale } = useI18n();
 const t = useT();
	const activeLocale: MicroLabLocale = locale === "en" ? "en" : "zh-CN";
	const copy = COPY[activeLocale];
	const uid = useId();
	const clipId = `micro-lab-clip-${uid.replace(/[^A-Za-z0-9_-]/g, "")}`;

	const resolvedRawSpec = useMemo<MicroLabSpec>(() => {
		if (externalSpec) return externalSpec;
		if (initialNodeName || initialNodeId || initialStatement) {
			return synthesizeMicroLabForNode(
				{
					id: initialNodeId ?? "anchor-node",
					name: initialNodeName ?? initialNodeId ?? "Proposition",
					statement: initialStatement ?? initialNodeName ?? "",
				},
				activeLocale,
			);
		}
		return BUILTIN_MICRO_LABS[0]!;
	}, [externalSpec, initialNodeId, initialNodeName, initialStatement, activeLocale]);

	const spec = useMemo(
		() => localizeMicroLabSpec(resolvedRawSpec, activeLocale),
		[resolvedRawSpec, activeLocale],
	);

	const defaults = useMemo(() => defaultParameterValues(spec), [spec]);

	const [phase, setPhase] = useState<MicroLabPhase>("predict");
	const [drawnPoints, setDrawnPoints] = useState<MicroLabPoint[]>([]);
	const [keyboardMode, setKeyboardMode] = useState(false);
	const [stationYs, setStationYs] = useState<number[]>(() => {
		const mid = (spec.axes.yMin + spec.axes.yMax) / 2;
		return [mid, mid, mid, mid, mid];
	});
	const [pinningInflection, setPinningInflection] = useState(false);
	const [markedInflectionX, setMarkedInflectionX] = useState<number | null>(null);
	const [confidence, setConfidence] = useState<MicroLabConfidence>(50);
	const [paramValues, setParamValues] = useState<Record<string, number>>(defaults);
	const [completedOnce, setCompletedOnce] = useState(false);

	const svgRef = useRef<SVGSVGElement | null>(null);
	const activePointerId = useRef<number | null>(null);

	// Reset interactive state cleanly whenever the underlying spec id changes.
	useEffect(() => {
		const nextDefaults = defaultParameterValues(spec);
		const mid = (spec.axes.yMin + spec.axes.yMax) / 2;
		setPhase("predict");
		setDrawnPoints([]);
		setKeyboardMode(false);
		setStationYs([mid, mid, mid, mid, mid]);
		setPinningInflection(false);
		setMarkedInflectionX(null);
		setConfidence(50);
		setParamValues(nextDefaults);
		setCompletedOnce(false);
	}, [spec.id]);

	const stationXs = useMemo(() => {
		const { xMin, xMax } = spec.axes;
		return [0, 0.25, 0.5, 0.75, 1].map((t) => xMin + t * (xMax - xMin));
	}, [spec.axes]);

	const secondarySeriesMeta = useMemo(() => resolveSecondarySeries(spec), [spec]);
	const { baselineSeries, liveSimulatedSeries, liveSecondarySeries, formulaError } = useMemo(() => {
		try {
			return {
				baselineSeries: evaluateMicroLabSeries(spec, defaults, 120),
				liveSimulatedSeries: evaluateMicroLabSeries(spec, paramValues, 120),
				liveSecondarySeries: evaluateMicroLabSecondarySeries(spec, paramValues, 120),
				formulaError: null,
			};
		} catch (error) {
			return {
				baselineSeries: [], liveSimulatedSeries: [], liveSecondarySeries: null,
				formulaError: error instanceof Error ? error.message : String(error),
			};
		}
	}, [spec, defaults, paramValues]);

	const paramsModified = useMemo(
		() =>
			spec.parameters.some(
				(p) => Math.abs((paramValues[p.id] ?? p.defaultValue) - p.defaultValue) > p.step * 0.05,
			),
		[spec.parameters, paramValues],
	);

	const ySpan = Math.max(1e-9, spec.axes.yMax - spec.axes.yMin);
	const xSpan = Math.max(1e-9, spec.axes.xMax - spec.axes.xMin);

	const comparison = useMemo<MicroLabComparison | null>(() => {
		if (phase === "predict" || formulaError || drawnPoints.length < 2) return null;
		// Compare learner's prediction against the initial default simulation curve honestly.
		return comparePredictionCurve(drawnPoints, baselineSeries, ySpan, {
			markedInflectionX,
			locale: activeLocale,
		});
	}, [phase, formulaError, drawnPoints, baselineSeries, ySpan, markedInflectionX, activeLocale]);

	const sortedDrawnPoints = useMemo(
		() => [...drawnPoints].sort((a, b) => a.x - b.x),
		[drawnPoints],
	);

	const mapClientToPoint = useCallback(
		(clientX: number, clientY: number): MicroLabPoint => {
			const svgEl = svgRef.current;
			const rect = svgEl?.getBoundingClientRect();
			const width = rect && rect.width > 0 ? rect.width : SVG_WIDTH;
			const height = rect && rect.height > 0 ? rect.height : SVG_HEIGHT;
			const left = rect ? rect.left : 0;
			const top = rect ? rect.top : 0;
			const svgX = ((clientX - left) / width) * SVG_WIDTH;
			const svgY = ((clientY - top) / height) * SVG_HEIGHT;
			return fromSvgCoords(
				svgX,
				svgY,
				spec.axes.xMin,
				spec.axes.xMax,
				spec.axes.yMin,
				spec.axes.yMax,
			);
		},
		[spec.axes],
	);

	const handlePointerDown = (e: React.PointerEvent<SVGRectElement>) => {
		if (phase !== "predict") return;
		const pt = mapClientToPoint(e.clientX, e.clientY);
		if (pinningInflection) {
			setMarkedInflectionX(pt.x);
			setPinningInflection(false);
			return;
		}
		activePointerId.current = e.pointerId;
		try {
			e.currentTarget.setPointerCapture(e.pointerId);
		} catch {
			// Synthetic test DOMs without setPointerCapture proceed cleanly.
		}
		setDrawnPoints([pt]);
	};

	const handlePointerMove = (e: React.PointerEvent<SVGRectElement>) => {
		if (phase !== "predict" || activePointerId.current !== e.pointerId) return;
		const pt = mapClientToPoint(e.clientX, e.clientY);
		setDrawnPoints((prev) => {
			const last = prev[prev.length - 1];
			if (
				last &&
				Math.abs(pt.x - last.x) < xSpan * 0.004 &&
				Math.abs(pt.y - last.y) < ySpan * 0.004
			) {
				return prev;
			}
			return [...prev, pt];
		});
	};

	const finishStroke = (e: React.PointerEvent<SVGRectElement>) => {
		if (activePointerId.current !== e.pointerId) return;
		activePointerId.current = null;
		try {
			e.currentTarget.releasePointerCapture(e.pointerId);
		} catch {
			// Ignore in synthetic DOMs.
		}
	};

	const syncStationsToPrediction = useCallback(
		(nextYs: number[]) => {
			setStationYs(nextYs);
			setDrawnPoints(stationXs.map((x, idx) => ({ x, y: nextYs[idx]! })));
		},
		[stationXs],
	);

	const handleToggleKeyboardMode = () => {
		const next = !keyboardMode;
		setKeyboardMode(next);
		if (next && drawnPoints.length < 2) {
			syncStationsToPrediction(stationYs);
		}
	};

	const handleRunSimulation = () => {
		if (formulaError) return;
		setPinningInflection(false);
		setPhase("observe");
	};

	const handleRevealExplanation = () => {
		setPhase("explain");
		if (!formulaError && !completedOnce && sortedDrawnPoints.length >= 2) {
			const finalComparison = comparePredictionCurve(sortedDrawnPoints, baselineSeries, ySpan, {
				markedInflectionX,
				locale: activeLocale,
			});
			setCompletedOnce(true);
			onComplete?.({
				specId: spec.id,
				confidence,
				drawnPoints: sortedDrawnPoints,
				markedInflectionX,
				parameterValues: { ...paramValues },
				comparison: finalComparison,
			});
		}
	};

	const handleRedraw = () => {
		setPhase("predict");
		setParamValues(defaults);
	};

	const xTicks = useMemo(
		() => [0, 0.25, 0.5, 0.75, 1].map((t) => spec.axes.xMin + t * xSpan),
		[spec.axes.xMin, xSpan],
	);
	const yTicks = useMemo(
		() => [0, 0.25, 0.5, 0.75, 1].map((t) => spec.axes.yMin + t * ySpan),
		[spec.axes.yMin, ySpan],
	);

	const predictedPath = useMemo(
		() =>
			buildPolylinePath(
				sortedDrawnPoints,
				spec.axes.xMin,
				spec.axes.xMax,
				spec.axes.yMin,
				spec.axes.yMax,
			),
		[sortedDrawnPoints, spec.axes],
	);

	const simulatedPath = useMemo(
		() =>
			buildPolylinePath(
				liveSimulatedSeries,
				spec.axes.xMin,
				spec.axes.xMax,
				spec.axes.yMin,
				spec.axes.yMax,
			),
		[liveSimulatedSeries, spec.axes],
	);

	const baselinePath = useMemo(
		() =>
			buildPolylinePath(
				baselineSeries,
				spec.axes.xMin,
				spec.axes.xMax,
				spec.axes.yMin,
				spec.axes.yMax,
			),
		[baselineSeries, spec.axes],
	);

	const secondaryPath = useMemo(
		() =>
			liveSecondarySeries
				? buildPolylinePath(
						liveSecondarySeries,
						spec.axes.xMin,
						spec.axes.xMax,
						spec.axes.yMin,
						spec.axes.yMax,
					)
				: "",
		[liveSecondarySeries, spec.axes],
	);

	const axisXTitle = spec.axes.xUnit ? `${spec.axes.xLabel} (${spec.axes.xUnit})` : spec.axes.xLabel;
	const axisYTitle = spec.axes.yUnit ? `${spec.axes.yLabel} (${spec.axes.yUnit})` : spec.axes.yLabel;
	const yStep = Number((ySpan / 40).toPrecision(3)) || 0.1;

	return (
		<section
			data-testid="micro-lab-card"
			data-phase={phase}
			className={[
				"w-full rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)]",
				className ?? "",
			]
				.filter(Boolean)
				.join(" ")}
		>
			{/* Header: Heading speaks directly (no eyebrow/kicker), paired with Orienteering 3-checkpoint course bar */}
			<header className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
				<h3 className="font-title m-0 text-[1.125rem] font-semibold leading-[1.35] text-[var(--foreground)]">
					{spec.title}
				</h3>
				<ol
					aria-label={t("lab.phases")}
					className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0 text-xs"
				>
					{(
						[
							{ key: "predict", label: copy.phasePredict },
							{ key: "observe", label: copy.phaseObserve },
							{ key: "explain", label: copy.phaseExplain },
						] as const
					).map((step, idx) => {
						const order = { predict: 0, observe: 1, explain: 2 } as const;
						const currentIdx = order[phase];
						const isCurrent = idx === currentIdx;
						const isDone = idx < currentIdx;
						return (
							<li
								key={step.key}
								className={
									isCurrent
										? "lh-phase-chip"
										: "lh-label inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-1 text-xs text-[var(--muted-foreground)]"
								}
								aria-current={isCurrent ? "step" : undefined}
							>
								{isDone ? (
									<CheckCircle2
										className="h-3.5 w-3.5 shrink-0 text-[var(--lh-success)]"
										aria-hidden="true"
									/>
								) : null}
								<span>{step.label}</span>
							</li>
						);
					})}
				</ol>
			</header>

			{formulaError && (
				<p role="alert" data-testid="micro-lab-formula-error" className="px-5 py-2 text-sm text-destructive">
					{copy.formulaError}：{formulaError}
				</p>
			)}

			{/* Phenomenon & Prediction Prompt */}
			<div className="border-t border-[var(--border)] px-5 py-3.5">
				<p className="m-0 max-w-[70ch] text-[0.9375rem] leading-[1.7] text-[var(--foreground)]">
					{spec.phenomenon}
				</p>
				<p className="mt-2 mb-0 max-w-[70ch] text-[0.875rem] font-medium leading-[1.6] text-[var(--lh-course-ink)]">
					{spec.predictionPrompt}
				</p>
			</div>

			{/* Coordinate Plane */}
			<div className="border-t border-[var(--border)] px-5 py-4">
				<svg
					ref={svgRef}
					viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
					role="img"
					aria-label={`${copy.drawCanvasAria}: ${spec.title}`}
					data-testid="micro-lab-svg"
					className="block h-auto w-full select-none rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--lh-terrain-ground)]"
				>
					<defs>
						<clipPath id={clipId}>
							<rect x={PAD_LEFT} y={PAD_TOP} width={PLOT_W} height={PLOT_H} />
						</clipPath>
					</defs>

					{/* Gridlines & Tabular Ticks */}
					{xTicks.map((tx, idx) => {
						const sx = toSvgX(tx, spec.axes.xMin, spec.axes.xMax);
						return (
							<g key={`xt-${idx}`}>
								<line
									x1={sx}
									y1={PAD_TOP}
									x2={sx}
									y2={PAD_TOP + PLOT_H}
									stroke="var(--border)"
									strokeWidth={idx === 0 || idx === xTicks.length - 1 ? 1.25 : 1}
								/>
								<text
									x={sx}
									y={PAD_TOP + PLOT_H + 17}
									textAnchor="middle"
									fill="var(--muted-foreground)"
									fontSize="11.5"
									fontFamily="var(--font-label)"
								>
									{formatTick(tx, xSpan)}
								</text>
							</g>
						);
					})}
					{yTicks.map((ty, idx) => {
						const sy = toSvgY(ty, spec.axes.yMin, spec.axes.yMax);
						return (
							<g key={`yt-${idx}`}>
								<line
									x1={PAD_LEFT}
									y1={sy}
									x2={PAD_LEFT + PLOT_W}
									y2={sy}
									stroke="var(--border)"
									strokeWidth={idx === 0 || idx === yTicks.length - 1 ? 1.25 : 1}
								/>
								<text
									x={PAD_LEFT - 8}
									y={sy + 4}
									textAnchor="end"
									fill="var(--muted-foreground)"
									fontSize="11.5"
									fontFamily="var(--font-label)"
								>
									{formatTick(ty, ySpan)}
								</text>
							</g>
						);
					})}

					{/* Axis Titles */}
					<text
						x={PAD_LEFT + PLOT_W / 2}
						y={SVG_HEIGHT - 8}
						textAnchor="middle"
						fill="var(--foreground)"
						fontSize="12.5"
						fontWeight="600"
						fontFamily="var(--font-label)"
					>
						{axisXTitle}
					</text>
					<text
						x={16}
						y={PAD_TOP + PLOT_H / 2}
						textAnchor="middle"
						transform={`rotate(-90 16 ${PAD_TOP + PLOT_H / 2})`}
						fill="var(--foreground)"
						fontSize="12.5"
						fontWeight="600"
						fontFamily="var(--font-label)"
					>
						{axisYTitle}
					</text>

					{/* Clipped Curve Layer */}
					<g clipPath={`url(#${clipId})`}>
						{/* Maximum Intuition Gap Highlight Band (Phase 2 & 3) */}
						{phase !== "predict" && comparison ? (
							<g data-testid="micro-lab-gap-highlight">
								<rect
									x={toSvgX(comparison.maxGapRegion.xStart, spec.axes.xMin, spec.axes.xMax)}
									y={PAD_TOP}
									width={Math.max(
										6,
										toSvgX(comparison.maxGapRegion.xEnd, spec.axes.xMin, spec.axes.xMax) -
											toSvgX(comparison.maxGapRegion.xStart, spec.axes.xMin, spec.axes.xMax),
									)}
									height={PLOT_H}
									fill="var(--lh-open)"
									fillOpacity="0.2"
								/>
								<line
									x1={toSvgX(comparison.maxGapRegion.xCenter, spec.axes.xMin, spec.axes.xMax)}
									y1={PAD_TOP}
									x2={toSvgX(comparison.maxGapRegion.xCenter, spec.axes.xMin, spec.axes.xMax)}
									y2={PAD_TOP + PLOT_H}
									stroke="var(--lh-warning)"
									strokeWidth="1"
									strokeDasharray="3 3"
								/>
							</g>
						) : null}

						{/* Optional Secondary Reference Series */}
						{phase !== "predict" && secondaryPath ? (
							<path
								d={secondaryPath}
								fill="none"
								stroke="var(--lh-contour)"
								strokeWidth="1.5"
								strokeDasharray="3 4"
								data-testid="micro-lab-secondary-curve"
							/>
						) : null}

						{/* Faint Original Baseline Curve during Counterfactual Slider Manipulation */}
						{phase !== "predict" && paramsModified && baselinePath ? (
							<path
								d={baselinePath}
								fill="none"
								stroke="var(--lh-water)"
								strokeOpacity="0.35"
								strokeWidth="1.75"
								strokeDasharray="5 4"
								data-testid="micro-lab-baseline-curve"
							/>
						) : null}

						{/* True Simulated Curve (Phase 2 & 3) */}
						{phase !== "predict" && simulatedPath ? (
							<path
								d={simulatedPath}
								fill="none"
								stroke="var(--lh-water)"
								strokeWidth="2.75"
								strokeLinecap="round"
								strokeLinejoin="round"
								data-testid="micro-lab-simulated-curve"
							/>
						) : null}

						{/* Learner Prediction Curve */}
						{predictedPath ? (
							<path
								d={predictedPath}
								fill="none"
								stroke="var(--primary)"
								strokeWidth={phase === "predict" ? "2.6" : "2.2"}
								strokeDasharray={phase === "predict" ? undefined : "6 4"}
								strokeLinecap="round"
								strokeLinejoin="round"
								data-testid="micro-lab-predicted-curve"
							/>
						) : null}

						{/* 5-Point Keyboard Control Nodes when active in Phase 1 */}
						{phase === "predict" && keyboardMode
							? stationXs.map((sxVal, idx) => (
									<circle
										key={`kp-dot-${idx}`}
										cx={toSvgX(sxVal, spec.axes.xMin, spec.axes.xMax)}
										cy={toSvgY(stationYs[idx]!, spec.axes.yMin, spec.axes.yMax)}
										r="4.5"
										fill="var(--background)"
										stroke="var(--primary)"
										strokeWidth="2"
									/>
								))
							: null}

						{/* Marked Inflection Pin (Orienteering Double-Circle Notation) */}
						{markedInflectionX !== null ? (
							<g data-testid="micro-lab-inflection-marker">
								<line
									x1={toSvgX(markedInflectionX, spec.axes.xMin, spec.axes.xMax)}
									y1={PAD_TOP}
									x2={toSvgX(markedInflectionX, spec.axes.xMin, spec.axes.xMax)}
									y2={PAD_TOP + PLOT_H}
									stroke="var(--lh-course)"
									strokeWidth="1.25"
									strokeDasharray="4 3"
								/>
								<circle
									cx={toSvgX(markedInflectionX, spec.axes.xMin, spec.axes.xMax)}
									cy={PAD_TOP + 14}
									r="7"
									fill="none"
									stroke="var(--lh-course)"
									strokeWidth="1.5"
								/>
								<circle
									cx={toSvgX(markedInflectionX, spec.axes.xMin, spec.axes.xMax)}
									cy={PAD_TOP + 14}
									r="3"
									fill="var(--lh-course)"
								/>
							</g>
						) : null}
					</g>

					{/* Empty State Prompt inside Coordinate Plane */}
					{phase === "predict" && sortedDrawnPoints.length < 2 ? (
						<text
							x={PAD_LEFT + PLOT_W / 2}
							y={PAD_TOP + PLOT_H / 2}
							textAnchor="middle"
							fill="var(--muted-foreground)"
							fontSize="12.5"
							pointerEvents="none"
						>
							{copy.emptyCanvasHint}
						</text>
					) : null}

					{/* Interactive Pointer Surface in Phase 1 */}
					{phase === "predict" ? (
						<rect
							x={PAD_LEFT}
							y={PAD_TOP}
							width={PLOT_W}
							height={PLOT_H}
							fill="transparent"
							style={{
								touchAction: "none",
								cursor: pinningInflection ? "crosshair" : "crosshair",
							}}
							data-testid="micro-lab-draw-surface"
							onPointerDown={handlePointerDown}
							onPointerMove={handlePointerMove}
							onPointerUp={finishStroke}
							onPointerCancel={finishStroke}
						/>
					) : null}
				</svg>

				{/* Redundant Shape + Color Legend */}
				<div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--muted-foreground)]">
					<span className="inline-flex items-center gap-1.5">
						<span
							aria-hidden="true"
							className="inline-block h-0 w-4 border-t-2 border-dashed border-[var(--primary)]"
						/>
						<span>{copy.legendPrediction}</span>
					</span>
					{phase !== "predict" ? (
						<>
							<span className="inline-flex items-center gap-1.5">
								<span
									aria-hidden="true"
									className="inline-block h-0.5 w-4 bg-[var(--lh-water)]"
								/>
								<span>{spec.model.label ?? copy.legendSimulated}</span>
							</span>
							{paramsModified ? (
								<span className="inline-flex items-center gap-1.5">
									<span
										aria-hidden="true"
										className="inline-block h-0 w-4 border-t-2 border-dashed border-[var(--lh-water)] opacity-50"
									/>
									<span>{copy.legendBaseline}</span>
								</span>
							) : null}
							{secondarySeriesMeta ? (
								<span className="inline-flex items-center gap-1.5">
									<span
										aria-hidden="true"
										className="inline-block h-0 w-4 border-t-2 border-dotted border-[var(--lh-contour)]"
									/>
									<span>{secondarySeriesMeta.label}</span>
								</span>
							) : null}
							<span className="inline-flex items-center gap-1.5">
								<span
									aria-hidden="true"
									className="inline-block h-2.5 w-2.5 rounded-[2px] border border-[var(--border)] bg-[var(--lh-open)] opacity-60"
								/>
								<span>{copy.legendMaxGap}</span>
							</span>
						</>
					) : null}
					{markedInflectionX !== null ? (
						<span className="inline-flex items-center gap-1.5">
							<GitCommitHorizontal
								className="h-3.5 w-3.5 text-[var(--lh-course)]"
								aria-hidden="true"
							/>
							<span>
								{copy.legendInflectionPin}: x = {formatTick(markedInflectionX, xSpan)}
							</span>
						</span>
					) : null}
				</div>
			</div>

			{/* Phase 1 Controls: Predict Toolbar, Keyboard 5-Point Stepper, Confidence & Run Action */}
			{phase === "predict" ? (
				<div className="border-t border-[var(--border)] px-5 py-4">
					<div className="flex flex-wrap items-center justify-between gap-2.5">
						<div className="flex flex-wrap items-center gap-2">
							<button
								type="button"
								onClick={handleToggleKeyboardMode}
								aria-pressed={keyboardMode}
								data-testid="micro-lab-keyboard-toggle"
								className="lh-button min-h-[2.75rem] sm:min-h-[2.25rem]"
							>
								<Keyboard className="h-4 w-4 shrink-0" aria-hidden="true" />
								<span>{keyboardMode ? copy.freehandModeBtn : copy.keyboardModeBtn}</span>
							</button>

							<button
								type="button"
								onClick={() => setPinningInflection((v) => !v)}
								aria-pressed={pinningInflection}
								data-testid="micro-lab-pin-toggle"
								className="lh-button min-h-[2.75rem] sm:min-h-[2.25rem]"
							>
								<Crosshair className="h-4 w-4 shrink-0" aria-hidden="true" />
								<span>
									{pinningInflection ? copy.markingInflectionActive : copy.markInflectionBtn}
								</span>
							</button>

							{markedInflectionX !== null ? (
								<button
									type="button"
									onClick={() => setMarkedInflectionX(null)}
									className="lh-button min-h-[2.75rem] sm:min-h-[2.25rem]"
								>
									<span>{copy.clearInflectionBtn}</span>
								</button>
							) : null}

							<button
								type="button"
								onClick={() => {
									setDrawnPoints([]);
									setMarkedInflectionX(null);
								}}
								disabled={drawnPoints.length === 0 && markedInflectionX === null}
								data-testid="micro-lab-clear-btn"
								className="lh-button min-h-[2.75rem] sm:min-h-[2.25rem]"
							>
								<Eraser className="h-4 w-4 shrink-0" aria-hidden="true" />
								<span>{copy.clearCurveBtn}</span>
							</button>
						</div>
					</div>

					{/* Accessible 5-Point Keyboard Prediction Stepper */}
					{keyboardMode ? (
						<div
							data-testid="micro-lab-keyboard-stepper"
							className="mt-4 border-t border-[var(--border)] pt-3.5"
						>
							<div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
								<span className="text-xs text-[var(--muted-foreground)]">
									{copy.keyboardStationHelp}
								</span>
								<button
									type="button"
									onClick={() => syncStationsToPrediction(stationYs)}
									className="lh-button text-xs"
								>
									<span>{copy.applyFivePointBtn}</span>
								</button>
							</div>
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
								{stationXs.map((sxVal, idx) => {
									const inputId = `${uid}-kp-${idx}`;
									const xText = formatTick(sxVal, xSpan);
									return (
										<div key={inputId} className="flex flex-col gap-1">
											<label
												htmlFor={inputId}
												className="lh-label flex items-center justify-between text-xs text-[var(--foreground)]"
											>
												<span>{copy.stationLabel(idx, xText)}</span>
												<span className="tabular-nums text-[var(--lh-course-ink)]">
													{formatTick(stationYs[idx]!, ySpan)}
												</span>
											</label>
											<input
												id={inputId}
												type="range"
												min={spec.axes.yMin}
												max={spec.axes.yMax}
												step={yStep}
												value={stationYs[idx]!}
												data-testid={`micro-lab-station-${idx}`}
												onChange={(e) => {
													const next = [...stationYs];
													next[idx] = Number(e.currentTarget.value);
													syncStationsToPrediction(next);
												}}
												onInput={(e) => {
													const next = [...stationYs];
													next[idx] = Number(e.currentTarget.value);
													syncStationsToPrediction(next);
												}}
												className="min-h-[2.75rem] w-full accent-[var(--primary)] sm:min-h-[1.75rem]"
											/>
										</div>
									);
								})}
							</div>
						</div>
					) : null}

					{/* Confidence Rating + Primary Run Action */}
					<div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-3.5">
						<div className="flex flex-wrap items-center gap-2" role="group" aria-label={copy.confidenceLabel}>
							<span className="lh-label text-xs text-[var(--muted-foreground)]">
								{copy.confidenceLabel}
							</span>
							{CONFIDENCE_LEVELS.map((pct) => {
								const selected = confidence === pct;
								return (
									<button
										key={pct}
										type="button"
										aria-pressed={selected}
										data-testid={`micro-lab-confidence-${pct}`}
										onClick={() => setConfidence(pct)}
										className={
											selected
												? "lh-button lh-button-primary min-h-[2.75rem] px-3 tabular-nums sm:min-h-[2.25rem]"
												: "lh-button min-h-[2.75rem] px-3 tabular-nums sm:min-h-[2.25rem]"
										}
									>
										{pct}%
									</button>
								);
							})}
						</div>

						<button
							type="button"
							disabled={Boolean(formulaError)}
							onClick={handleRunSimulation}
							data-testid="micro-lab-run-btn"
							className="lh-button lh-button-primary min-h-[2.75rem] sm:min-h-[2.25rem]"
						>
							<Play className="h-4 w-4 shrink-0" aria-hidden="true" />
							<span>{copy.runSimulationBtn}</span>
						</button>
					</div>
				</div>
			) : null}

			{/* Phase 2 & 3: Honest Geometric Curve Comparison + Live Parameter Sliders */}
			{phase !== "predict" ? (
				<div className="border-t border-[var(--border)]" data-testid="micro-lab-observe-panel">
					{comparison && <>
					{/* Flat Orienteering Comparison Readout Strip */}
					<div className="grid grid-cols-1 divide-y divide-[var(--border)] border-b border-[var(--border)] bg-[var(--muted)] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
						<div className="flex flex-col justify-center gap-1 px-4 py-3">
							<div className="flex items-center gap-1.5 text-sm font-semibold">
								{comparison.verdict === "aligned" ? (
									<CheckCircle2
										className="h-4 w-4 shrink-0 text-[var(--lh-success)]"
										aria-hidden="true"
									/>
								) : (
									<Compass
										className="h-4 w-4 shrink-0 text-[var(--lh-course-ink)]"
										aria-hidden="true"
									/>
								)}
								<span
									data-testid="micro-lab-verdict"
									className={
										comparison.verdict === "aligned"
											? "text-[var(--lh-success)]"
											: "text-[var(--foreground)]"
									}
								>
									{comparison.verdict === "aligned"
										? copy.verdictAligned
										: comparison.verdict === "inverted_intuition"
											? copy.verdictInverted
											: copy.verdictPartial}
								</span>
							</div>
							<span className="text-xs tabular-nums text-[var(--muted-foreground)]">
								{copy.confidenceStated(confidence)}
							</span>
						</div>

						<div className="flex flex-col justify-center gap-0.5 px-4 py-3">
							<span className="lh-label text-xs text-[var(--muted-foreground)]">
								{copy.metricCorrelation}
							</span>
							<span
								data-testid="micro-lab-metric-correlation"
								className="text-base font-semibold tabular-nums text-[var(--foreground)]"
							>
								{comparison.shapeCorrelation >= 0 ? "+" : ""}
								{comparison.shapeCorrelation.toFixed(2)}
							</span>
						</div>

						<div className="flex flex-col justify-center gap-0.5 px-4 py-3">
							<span className="lh-label text-xs text-[var(--muted-foreground)]">
								{copy.metricInflectionDelta}
							</span>
							<span
								data-testid="micro-lab-metric-inflection"
								className="text-base font-semibold tabular-nums text-[var(--foreground)]"
							>
								{comparison.peakOrInflectionDeltaX >= 0 ? "+" : ""}
								{formatTick(comparison.peakOrInflectionDeltaX, xSpan)}
								{spec.axes.xUnit ? ` ${spec.axes.xUnit}` : ""}
							</span>
						</div>

						<div className="flex flex-col justify-center gap-0.5 px-4 py-3">
							<span className="lh-label text-xs text-[var(--muted-foreground)]">
								{copy.metricNormalizedRmse}
							</span>
							<span
								data-testid="micro-lab-metric-rmse"
								className="text-base font-semibold tabular-nums text-[var(--foreground)]"
							>
								{(comparison.normalizedRmse * 100).toFixed(1)}%
							</span>
						</div>
					</div>

					{/* Honest Geometric Diagnostic */}
					<div className="px-5 py-3.5">
						<p
							data-testid="micro-lab-diagnostic"
							className="m-0 max-w-[70ch] text-[0.875rem] leading-[1.65] text-[var(--foreground)]"
						>
							{comparison.diagnostics[activeLocale]}
						</p>
					</div>
					</>}

					{/* Live Parameter Sliders */}
					<div
						className="border-t border-[var(--border)] px-5 py-4"
						data-testid="micro-lab-sliders"
					>
						<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
							<h4 className="m-0 inline-flex items-center gap-2 text-sm font-semibold text-[var(--foreground)]">
								<SlidersHorizontal
									className="h-4 w-4 shrink-0 text-[var(--lh-water)]"
									aria-hidden="true"
								/>
								<span>{copy.parametersHeading}</span>
							</h4>
							{paramsModified ? (
								<button
									type="button"
									onClick={() => setParamValues(defaults)}
									data-testid="micro-lab-reset-params"
									className="lh-button min-h-[2.75rem] text-xs sm:min-h-[2rem]"
								>
									<RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
									<span>{copy.resetParamsBtn}</span>
								</button>
							) : null}
						</div>

						<div className="grid grid-cols-1 gap-x-6 gap-y-3.5 sm:grid-cols-2">
							{spec.parameters.map((param) => {
								const sliderId = `${uid}-param-${param.id}`;
								const currentVal = paramValues[param.id] ?? param.defaultValue;
								return (
									<div key={param.id} className="flex flex-col gap-1">
										<label
											htmlFor={sliderId}
											className="flex items-center justify-between gap-2 text-sm font-medium text-[var(--foreground)]"
										>
											<span>{param.label}</span>
											<span className="lh-label tabular-nums text-[var(--lh-water)]">
												{currentVal}
												{param.unit ? ` ${param.unit}` : ""}
											</span>
										</label>
										<input
											id={sliderId}
											type="range"
											min={param.min}
											max={param.max}
											step={param.step}
											value={currentVal}
											data-testid={`micro-lab-slider-${param.id}`}
											onChange={(e) => {
												const nextVal = Number(e.currentTarget.value);
												setParamValues((prev) => ({
													...prev,
													[param.id]: nextVal,
												}));
											}}
											onInput={(e) => {
												const nextVal = Number(e.currentTarget.value);
												setParamValues((prev) => ({
													...prev,
													[param.id]: nextVal,
												}));
											}}
											className="min-h-[2.75rem] w-full accent-[var(--lh-water)] sm:min-h-[1.75rem]"
										/>
									</div>
								);
							})}
						</div>

						{/* Phase 2 Footer Actions */}
						<div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-3.5">
							<button
								type="button"
								onClick={handleRedraw}
								data-testid="micro-lab-redraw-btn"
								className="lh-button min-h-[2.75rem] sm:min-h-[2.25rem]"
							>
								<RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" />
								<span>{copy.redrawPredictionBtn}</span>
							</button>

							{phase === "observe" ? (
								<button
									type="button"
									onClick={handleRevealExplanation}
									data-testid="micro-lab-explain-btn"
									className="lh-button lh-button-primary min-h-[2.75rem] sm:min-h-[2.25rem]"
								>
									<span>{copy.revealExplanationBtn}</span>
								</button>
							) : null}
						</div>
					</div>
				</div>
			) : null}

			{/* Phase 3: Causal Mechanism Explanation & Proposition Node Links */}
			{phase === "explain" ? (
				<div
					data-testid="micro-lab-explain-panel"
					className="border-t border-[var(--border)] bg-[var(--muted)] px-5 py-4"
				>
					<h4 className="m-0 text-sm font-semibold text-[var(--foreground)]">
						{copy.mechanismHeading}
					</h4>
					<p className="mt-2 mb-0 max-w-[70ch] text-[0.9375rem] leading-[1.75] text-[var(--foreground)]">
						{spec.explanation}
					</p>

					<div className="mt-3 flex flex-wrap items-baseline gap-2 border-t border-[var(--border)] pt-3 text-xs">
						<span className="lh-label text-[var(--muted-foreground)]">
							{copy.governingLawLabel}:
						</span>
						<code className="font-mono text-xs text-[var(--foreground)]">
							y(x) = {spec.model.expression}
						</code>
					</div>

					{spec.anchorNodeIds && spec.anchorNodeIds.length > 0 ? (
						<div className="mt-3 flex flex-wrap items-center gap-2">
							<span className="lh-label text-xs text-[var(--muted-foreground)]">
								{copy.linkedNodesLabel}:
							</span>
							{spec.anchorNodeIds.map((nodeId) => (
								<button
									key={nodeId}
									type="button"
									onClick={() => onSelectNode?.(nodeId)}
									data-testid={`micro-lab-node-${nodeId}`}
									className="lh-button min-h-[2.75rem] px-2.5 py-1 text-xs sm:min-h-[1.875rem]"
								>
									<span>{nodeId}</span>
								</button>
							))}
						</div>
					) : null}
				</div>
			) : null}
		</section>
	);
}

export function MicroLabWorkbench({
	initialSpecId,
	initialNodeId,
	initialNodeName,
	initialStatement,
	onComplete,
	onSelectNode,
	className,
}: MicroLabWorkbenchProps) {
	const { locale } = useI18n();
	const activeLocale: MicroLabLocale = locale === "en" ? "en" : "zh-CN";
	const copy = COPY[activeLocale];
	const selectId = useId();

	const localizedPresets = useMemo(
		() => BUILTIN_MICRO_LABS.map((preset) => localizeMicroLabSpec(preset, activeLocale)),
		[activeLocale],
	);

	const [customSpec, setCustomSpec] = useState<MicroLabSpec | null>(() => {
		if (initialNodeName || initialNodeId || initialStatement) {
			return synthesizeMicroLabForNode(
				{
					id: initialNodeId ?? "anchor-node",
					name: initialNodeName ?? initialNodeId ?? "Proposition",
					statement: initialStatement ?? initialNodeName ?? "",
				},
				activeLocale,
			);
		}
		return null;
	});
	const [selectedPresetId, setSelectedPresetId] = useState<string>(
		initialSpecId ?? BUILTIN_MICRO_LABS[0]!.id,
	);
	const [generating, setGenerating] = useState(false);
	const [generationError, setGenerationError] = useState<string | null>(null);

	const activeSpec = useMemo(() => {
		if (customSpec) return localizeMicroLabSpec(customSpec, activeLocale);
		const found = localizedPresets.find((p) => p.id === selectedPresetId);
		return found ?? localizedPresets[0]!;
	}, [customSpec, localizedPresets, selectedPresetId, activeLocale]);

	const handleGenerateBespoke = async () => {
		setGenerating(true);
		setGenerationError(null);
		try {
			const res = await fetch("/api/micro-lab", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					nodeId: initialNodeId,
					topic: initialNodeName ?? activeSpec.title,
					statement: initialStatement ?? activeSpec.phenomenon,
					language: activeLocale,
					generate: true,
				}),
			});
			const data = (await res.json()) as { spec?: MicroLabSpec; error?: string };
			if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
			if (!data.spec) throw new Error("Response is missing the Micro-Lab specification");
			setCustomSpec(data.spec);
		} catch (error) {
			setGenerationError(error instanceof Error ? error.message : String(error));
		} finally {
			setGenerating(false);
		}
	};

	return (
		<div className={["flex w-full flex-col gap-3", className ?? ""].filter(Boolean).join(" ")}>
			<div className="flex flex-wrap items-center justify-between gap-2.5">
				<div className="flex flex-wrap items-center gap-2">
					<label htmlFor={selectId} className="lh-label text-xs text-[var(--muted-foreground)]">
						{copy.presetPickerLabel}
					</label>
					<select
						id={selectId}
						value={customSpec ? "__custom__" : selectedPresetId}
						onChange={(e) => {
							const val = e.target.value;
							if (val !== "__custom__") {
								setCustomSpec(null);
								setSelectedPresetId(val);
							}
						}}
						className="lh-field min-h-[2.75rem] py-1 text-sm sm:min-h-[2.25rem]"
					>
						{customSpec ? <option value="__custom__">{customSpec.title}</option> : null}
						{localizedPresets.map((preset) => (
							<option key={preset.id} value={preset.id}>
								{preset.title}
							</option>
						))}
					</select>
				</div>

				<button
					type="button"
					disabled={generating}
					onClick={handleGenerateBespoke}
					className="lh-button min-h-[2.75rem] sm:min-h-[2.25rem]"
				>
					<Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
					<span>{generating ? copy.generatingBtn : copy.generateBespokeBtn}</span>
				</button>
			</div>

			{generationError && (
				<p role="alert" className="text-sm text-destructive">{copy.generationError}：{generationError}</p>
			)}
			<MicroLabCard
				spec={activeSpec}
				onComplete={onComplete}
				onSelectNode={onSelectNode}
			/>
		</div>
	);
}
