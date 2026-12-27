"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeftIcon, ChevronDownIcon, Maximize2Icon, MinusIcon, PlusIcon } from "lucide-react";
import { buildSpaceSourcePalette, computeSpaceStageCounts, type SpaceGeometry, type SpaceInk, type SpaceInput, type SpaceShape } from "../src/core/graph-space-kernel.ts";
import { PaperGraphSpace, type SpaceCamera, type SpacePaint } from "./graph-space-renderer";
import { NodeLearningActions } from "./graph-learning";
import type { SpaceWorkerReply, SpaceWorkerRequest } from "./graph-space.worker";

type Props = {
	input: SpaceInput;
	worker: Worker | null;
	workerError?: string | null;
	onRetry?: () => void;
	paint: SpacePaint;
	shape: SpaceShape;
	onShape: (shape: SpaceShape) => void;
	onInk: (ink: SpaceInk) => void;
	onSelect: (id: string | null) => void;
	onContext: (id: string, anchor: { x: number; y: number }) => void;
	onUnavailable: () => void;
	onArea: (ids: string[]) => void;
	focus: { id: string } | null;
	camera: { current: SpaceCamera | undefined };
	viewingHistory: boolean;
	due: { id: string; name: string }[];
	withJourney: (node: { id: string; name: string }, href: string) => string;
};

const SHAPES = [["flat", "平面"], ["mountain", "山脉"], ["stars", "星图"], ["brain", "大脑"]] as const;
const INKS = [["stage", "学习阶段"], ["memory", "遗忘"], ["growth", "生长"], ["source", "来源"]] as const;
const STAGES = [["lit", "点亮"], ["due", "到期"], ["seen", "课堂见过"], ["frontier", "前沿可学"], ["fog", "雾区"]] as const;
const iconButton = "grid size-9 sm:size-8 place-items-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";
let nextGeneration = 0;

export function GraphPaperSpace(props: Props) {
	const host = useRef<HTMLDivElement>(null);
	const labels = useRef<HTMLCanvasElement>(null);
	const dueCanvas = useRef<HTMLCanvasElement>(null);
	const dueList = useId();
	const [dueOpen, setDueOpen] = useState(false);
	const [dueSelection, setDueSelection] = useState<string>();
	const renderer = useRef<PaperGraphSpace>(null);
	const current = useRef(props);
	const [ready, setReady] = useState(false);
	const [renderError, setRenderError] = useState<string | null>(null);
	const [retryAttempt, setRetryAttempt] = useState(0);
	current.current = props;
	const geometry = useRef<SpaceGeometry>(null);
	const worker = useRef<Worker>(null);
	const generation = useRef(0);
	const pending = useRef<Extract<SpaceWorkerRequest, { type: "terrain" }> | null>(null);
	const working = useRef(false);
	const latest = useRef(0);
	const fieldPaint = useRef<Pick<SpacePaint, "active" | "chains" | "states" | "due">>(null);
	const queueTerrain = () => {
		const { active, chains, states, due: dueIds } = current.current.paint;
		const before = fieldPaint.current;
		const g = geometry.current;
		if (!worker.current || !g || before && before.active === active && before.chains === chains && before.states === states && before.due === dueIds) return;
		fieldPaint.current = { active, chains, states, due: dueIds };
		const { ids, importance } = g;
		const learning = new Float32Array(importance.length), due = new Float32Array(importance.length), lit = new Uint8Array(importance.length);
		for (let i = 0; i < importance.length; i++) {
			const id = ids[i]!;
			const state = states.get(id);
			learning[i] = state?.stage === "seen" ? 0.57 : state?.stage === "lit" ? 0.62 + state.mastery * 0.38 : 0;
			const isDue = dueIds !== undefined ? dueIds.has(id) : Boolean(state?.dueRing);
			due[i] = isDue ? 1 : 0;
			lit[i] = Number(state?.stage === "lit" && active.has(id));
		}
		pending.current = { type: "terrain", generation: generation.current, version: ++latest.current, input: { active: [...active], chains: [...chains], learning, due, lit } };
		sendTerrain();
	};
	const sendTerrain = () => {
		if (working.current || !pending.current || !worker.current) return;
		const next = pending.current;
		working.current = true;
		pending.current = null;
		worker.current.postMessage(next, [next.input.learning.buffer, next.input.due.buffer, next.input.lit.buffer]);
	};

	useEffect(() => {
		if (!host.current || !labels.current || !dueCanvas.current) return;
		setRenderError(null);
		let view: PaperGraphSpace;
		try {
			view = new PaperGraphSpace(host.current, labels.current, dueCanvas.current, current.current.shape, {
				select: (id) => current.current.onSelect(id),
				context: (id, point) => current.current.onContext(id, point),
				lift: () => current.current.onShape("mountain"),
				ready: () => setReady(true),
				lost: () => setRenderError("三维渲染上下文已丢失（WebGL context lost），请重试或切回平面图。"),
				area: (ids) => current.current.onArea(ids),
			}, current.current.camera.current);
		} catch (error) {
			console.error(error);
			setRenderError(`三维渲染初始化失败：${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		renderer.current = view;
		view.setPaint(current.current.paint);
		return () => { current.current.camera.current = view.getCamera(); renderer.current = null; view.dispose(); };
	}, [retryAttempt]);

	useEffect(() => {
		const job = props.worker;
		if (!renderer.current || !job) return;
		worker.current = job;
		const expected = ++nextGeneration;
		generation.current = expected;
		const onError = (event: ErrorEvent) => {
			console.error(event.error ?? event.message);
			const message = event.error instanceof Error ? event.error.message : event.message || "三维图谱工作线程发生未知错误。";
			setRenderError(`三维图谱几何构建失败：${message}`);
		};
		const onMessage = ({ data }: MessageEvent<SpaceWorkerReply>) => {
			if (data.generation !== expected) return;
			if (data.type === "geometry") {
				geometry.current = data.geometry;
				renderer.current?.setGeometry(data.geometry, data.mesh);
				fieldPaint.current = null;
				queueTerrain();
				if (current.current.focus) renderer.current?.flyTo(current.current.focus.id);
			} else {
				working.current = false;
				if (data.version === latest.current) renderer.current?.setTerrain(data.field, data.coverage);
				sendTerrain();
			}
		};
		job.addEventListener("message", onMessage);
		job.addEventListener("error", onError);
		job.postMessage({ type: "geometry", generation: expected, input: props.input } satisfies SpaceWorkerRequest);
		return () => {
			job.removeEventListener("message", onMessage);
			job.removeEventListener("error", onError);
			geometry.current = null; worker.current = null; pending.current = null; working.current = false;
		};
	}, [props.input, props.worker, retryAttempt]);
	useEffect(() => { renderer.current?.setPaint(props.paint); queueTerrain(); }, [props.paint]);
	useEffect(() => { renderer.current?.setShape(props.shape); }, [props.shape]);
	useEffect(() => { if (props.focus) renderer.current?.flyTo(props.focus.id); }, [props.focus]);
	useEffect(() => {
		const canvas = host.current, view = renderer.current;
		if (!canvas || !view || props.shape === "flat") return;
		const layout = canvas.closest(".lh-graph-layout") ?? canvas.parentElement;
		const controls = Array.from(layout?.querySelectorAll("[data-graph-label-obstacle]") ?? []);
		const measure = () => {
			const { left, top } = canvas.getBoundingClientRect();
			view.setLabelObstacles(controls.flatMap((control) => {
				const { x, y, width, height } = control.getBoundingClientRect();
				return width && height ? [{ x: x - left, y: y - top, w: width, h: height }] : [];
			}));
		};
		const observer = new ResizeObserver(measure);
		observer.observe(canvas);
		for (const control of controls) observer.observe(control);
		measure();
		const raf = requestAnimationFrame(measure);
		return () => { cancelAnimationFrame(raf); observer.disconnect(); };
	});

	const counts = computeSpaceStageCounts(props.paint.active, props.paint.states, props.viewingHistory ? undefined : props.paint.due);
	const sourcePalette = props.paint.ink === "source"
		? buildSpaceSourcePalette(props.paint.active, props.paint.sources, props.paint.sourceLabels, props.paint.dark, 8)
		: null;
	const duePosition = Math.max(0, props.due.findIndex(({ id }) => id === dueSelection));
	const dueNode = props.due[duePosition];
	const litPercent = counts.total ? Math.round(100 * counts.litTotal / counts.total) : 0;
	const stepDue = (direction: number) => {
		const target = props.due[duePosition + direction];
		if (target) { setDueSelection(target.id); props.onSelect(target.id); }
	};
	const spatial = props.shape !== "flat";
	const brainLabelGuide = "远景显示脑区名，中景显示正面知识点名，近景也显示内部点名，悬停看任意点";
	const colors = props.paint.dark ? ["#b8d6a0", "#efbd72", "#92ba87", "#8bb8a9", "#9ca89d"] : ["#235524", "#a95610", "#568347", "#396859", "#8b9b90"];
	const activeError = renderError ?? props.workerError ?? (!props.worker ? "当前运行环境不支持 Web Worker，无法构建三维图谱。" : null);
	return <div className="absolute inset-0" data-shape={props.shape} data-testid="graph-paper-space">
		<div ref={host} className="absolute inset-0" data-testid="graph-paper-canvas">
			<canvas ref={dueCanvas} hidden aria-hidden="true" className="lh-brain-due pointer-events-none absolute inset-0 h-full w-full" />
			<canvas ref={labels} aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" />
		</div>
		{activeError ? <div role="alert" data-testid="graph-space-error" className="lh-no-drag absolute inset-0 z-20 grid place-items-center bg-background/85 p-4 backdrop-blur-xs">
			<div className="max-w-md space-y-3 rounded-xl border bg-card p-4 text-center shadow-lg">
				<p className="text-sm font-medium text-foreground">三维图谱未能正常启动</p>
				<p className="break-words text-xs text-destructive">{activeError}</p>
				<div className="flex flex-wrap items-center justify-center gap-2">
					<button type="button" className="lh-button lh-button-primary" onClick={() => {
						setRenderError(null);
						setReady(false);
						setRetryAttempt((n) => n + 1);
						props.onRetry?.();
					}}>重试三维视图</button>
					<button type="button" className="lh-button" onClick={props.onUnavailable}>切回平面图</button>
				</div>
			</div>
		</div> : !ready && <p role="status" className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-xs text-muted-foreground">正在铺开图谱</p>}
		{(props.shape === "stars" || props.shape === "brain" || props.shape === "mountain") && props.paint.ink === "stage" && <ul data-graph-label-obstacle data-testid="graph-space-legend" aria-label="学习阶段图例"
			className={`pointer-events-none absolute z-10 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md border bg-card/95 px-2 py-1 text-[10px] text-foreground shadow-xs sm:px-2.5 sm:py-1.5 sm:text-[11px] lg:bottom-[3.85rem] lg:left-[10.4rem] lg:right-auto lg:max-w-none ${props.shape === "brain" ? "bottom-[10.1rem] left-2 right-14 sm:bottom-[9.9rem] sm:left-3 sm:right-auto" : "bottom-[4.85rem] left-2 right-14 sm:bottom-[4.25rem] sm:left-3 sm:right-auto"}`}>
			{STAGES.map(([key, label], i) => <li key={key} className="flex items-center gap-1 tabular-nums"><span aria-hidden="true" className="size-2 shrink-0 rounded-full border" style={{ borderColor: colors[i], background: key === "frontier" ? "transparent" : key === "due" ? `radial-gradient(circle, ${colors[0]} 35%, transparent 40%)` : colors[i] }} />{label} {counts[key]}</li>)}
			<li className="text-muted-foreground tabular-nums sm:hidden">共 {counts.total}</li>
			{props.shape === "brain" && <li className="hidden basis-full text-muted-foreground lg:block">{brainLabelGuide}</li>}
		</ul>}
		{props.paint.ink === "source" && sourcePalette && sourcePalette.legend.length > 0 && (
			<ul
				data-graph-label-obstacle
				data-testid="graph-space-source-legend"
				aria-label="来源配色图例"
				className={`pointer-events-none absolute z-10 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md border bg-card/95 px-2 py-1 text-[10px] text-foreground shadow-xs backdrop-blur-sm sm:px-2.5 sm:py-1.5 sm:text-[11px] lg:bottom-[3.85rem] lg:right-auto ${props.shape === "brain" ? "bottom-[10.1rem] left-2 right-14 sm:bottom-[10.2rem] sm:left-3 sm:right-auto sm:max-w-[calc(100%-18rem)] lg:left-[20.5rem] lg:max-w-[min(36rem,calc(100%-41rem))]" : "bottom-[4.85rem] left-2 right-14 sm:bottom-[4.25rem] sm:left-3 sm:right-auto sm:max-w-[min(44rem,calc(100%-13rem))] lg:left-[10.4rem]"}`}
			>
				{sourcePalette.legend.map((entry) => (
					<li key={entry.id} className="flex max-w-[8.5rem] items-center gap-1 sm:max-w-[11rem]">
						<span
							aria-hidden="true"
							className="size-2.5 shrink-0 rounded-full border border-foreground/15"
							style={{ backgroundColor: entry.color }}
						/>
						<span className="truncate" title={entry.label}>{entry.label}</span>
						<span className="shrink-0 tabular-nums text-muted-foreground">{entry.count}</span>
					</li>
				))}
				{sourcePalette.otherCount > 0 && (
					<li className="shrink-0 tabular-nums text-muted-foreground">其他 {sourcePalette.otherCount}</li>
				)}
			</ul>
		)}
		{props.shape === "brain" && props.paint.ink !== "stage" && props.paint.ink !== "source" && <p data-graph-label-obstacle className="pointer-events-none absolute bottom-[3.85rem] left-[10.4rem] hidden text-[11px] text-muted-foreground lg:block">{brainLabelGuide}</p>}
		{props.shape === "brain" && <section data-graph-label-obstacle className="lh-no-drag pointer-events-auto absolute bottom-[6.8rem] left-2 right-14 z-20 w-auto max-w-[calc(100%-4rem)] rounded-md border bg-card px-2.5 py-1.5 text-xs shadow-sm sm:bottom-[6.95rem] sm:left-3 sm:right-auto sm:w-max sm:max-w-[calc(100%-1.5rem)] sm:px-3 sm:py-2"
			aria-label="第二大脑学习进度">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<p className="font-medium" data-testid="brain-lit" title={`${counts.litTotal} / ${counts.total} 个命题`}>你的第二大脑已点亮 <span className="tabular-nums">{litPercent}%</span></p>
				{!props.viewingHistory && <button type="button" aria-expanded={dueOpen} aria-controls={dueList} data-testid="brain-due-toggle"
					className="flex min-h-7 items-center gap-1 rounded px-1.5 font-medium text-warning hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
					onClick={() => { setDueOpen(!dueOpen); if (!dueOpen && dueNode) props.onSelect(dueNode.id); }}>今天到期 {props.due.length} 个 <ChevronDownIcon className={`size-3 ${dueOpen ? "rotate-180" : ""}`} aria-hidden="true" /></button>}
			</div>
			{dueOpen && !props.viewingHistory && <div id={dueList} className="mt-2 max-w-80 space-y-2 border-t pt-2">
				{dueNode ? <>
					<button type="button" className="block w-full text-left font-semibold text-foreground hover:underline" onClick={() => props.onSelect(dueNode.id)}>{dueNode.name}</button>
					<NodeLearningActions key={dueNode.id} node={dueNode} due fromMap withJourney={(href) => props.withJourney(dueNode, href)} />
					{props.due.length > 1 && <div className="flex items-center justify-between gap-2 text-muted-foreground">
						<button type="button" className="min-h-7 hover:text-foreground disabled:opacity-40" disabled={duePosition === 0} onClick={() => stepDue(-1)}>上一个</button>
						<span className="tabular-nums">{duePosition + 1} / {props.due.length}</span>
						<button type="button" className="min-h-7 hover:text-foreground disabled:opacity-40" disabled={duePosition + 1 === props.due.length} onClick={() => stepDue(1)}>下一个</button>
					</div>}
				</> : <p className="text-muted-foreground">今天没有到期的神经元。</p>}
			</div>}
		</section>}
		<div data-graph-label-obstacle className="lh-no-drag absolute inset-x-2 bottom-3 z-10 flex flex-wrap items-center justify-center gap-1.5 sm:inset-x-3 sm:bottom-4 sm:left-3 sm:right-auto sm:justify-start sm:gap-2">
			<div role="group" aria-label="图谱形态" className="flex rounded-lg border bg-card p-1 shadow-sm" data-testid="graph-paper-shapes">
				{SHAPES.map(([shape, label]) => <button type="button" key={shape} aria-pressed={props.shape === shape}
					className="min-h-8 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold aria-pressed:text-foreground sm:px-3"
					onClick={() => props.onShape(shape)}>{label}</button>)}
			</div>
			<label className="rounded-lg border bg-card px-2 text-xs shadow-sm">
				<span className="sr-only">上色口径</span>
				<select className="h-9 bg-transparent text-foreground outline-none" value={props.paint.ink} onChange={(event) => props.onInk(event.target.value as SpaceInk)}>
					{INKS.map(([ink, label]) => <option value={ink} key={ink}>{label}</option>)}
				</select>
			</label>
			{props.shape === "mountain" && <span className="hidden text-[11px] text-muted-foreground lg:inline">山高是推理深度 · 按住 Alt＋Shift 拖动框选</span>}
		</div>
		<div
			data-graph-label-obstacle
			className="pointer-events-none absolute bottom-[3.65rem] right-3 z-10 hidden flex-col items-end gap-1 sm:flex"
		>
			<div
				data-testid="graph-space-total"
				className="rounded-md border border-border/50 bg-background/85 px-2 py-0.5 text-[11px] tabular-nums text-foreground/80 shadow-xs backdrop-blur-sm"
			>
				{counts.total} 个知识点 · {props.paint.chains.length} 条推理链
			</div>
			{spatial && (
				<p
					data-testid="graph-space-hint"
					className="hidden rounded-md border border-border/50 bg-background/85 px-2 py-0.5 text-[11px] text-muted-foreground shadow-xs backdrop-blur-sm md:block"
				>
					左键转动 · 右键平移 · 滚轮缩放 · 双击飞到 · Home 回全图
				</p>
			)}
		</div>
		<div data-graph-label-obstacle data-testid="graph-space-controls" className="lh-no-drag absolute bottom-[4.85rem] right-2 z-20 flex flex-col rounded-md border bg-card/95 shadow-sm backdrop-blur-xs sm:bottom-4 sm:right-3 sm:flex-row">
			<button className={iconButton} type="button" title="上一视角" aria-label="上一视角" data-testid="graph-space-back" onClick={() => renderer.current?.goBack()}><ArrowLeftIcon size={14} /></button>
			<button className={iconButton} type="button" title="回全图" aria-label="回全图" data-testid="graph-space-reset" onClick={() => renderer.current?.reset()}><Maximize2Icon size={14} /></button>
			<button className={iconButton} type="button" title="缩小" aria-label="缩小" data-testid="graph-space-zoom-out" onClick={() => renderer.current?.zoom(false)}><MinusIcon size={14} /></button>
			<button className={iconButton} type="button" title="放大" aria-label="放大" data-testid="graph-space-zoom-in" onClick={() => renderer.current?.zoom(true)}><PlusIcon size={14} /></button>
		</div>
	</div>;
}
