"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, Maximize2Icon, MinusIcon, PlusIcon } from "lucide-react";
import type { SpaceGeometry, SpaceInk, SpaceInput, SpaceShape } from "../src/core/graph-space-kernel.ts";
import { PaperGraphSpace, type SpaceCamera, type SpacePaint } from "./graph-space-renderer";
import type { SpaceWorkerReply, SpaceWorkerRequest } from "./graph-space.worker";

type Props = {
	input: SpaceInput;
	worker: Worker | null;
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
};

const SHAPES = [["flat", "平面"], ["mountain", "山脉"], ["stars", "星图"]] as const;
const INKS = [["stage", "学习阶段"], ["memory", "遗忘"], ["growth", "生长"], ["source", "来源"]] as const;
const STAGES = [["lit", "点亮"], ["due", "到期"], ["seen", "课堂见过"], ["frontier", "前沿可学"], ["fog", "雾区"]] as const;
const iconButton = "grid size-8 place-items-center rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring";
let nextGeneration = 0;

export function GraphPaperSpace(props: Props) {
	const host = useRef<HTMLDivElement>(null);
	const labels = useRef<HTMLCanvasElement>(null);
	const renderer = useRef<PaperGraphSpace>(null);
	const current = useRef(props);
	const [ready, setReady] = useState(false);
	current.current = props;
	const geometry = useRef<SpaceGeometry>(null);
	const worker = useRef<Worker>(null);
	const generation = useRef(0);
	const pending = useRef<Extract<SpaceWorkerRequest, { type: "terrain" }> | null>(null);
	const working = useRef(false);
	const latest = useRef(0);
	const fieldPaint = useRef<Pick<SpacePaint, "active" | "chains" | "states">>(null);
	const queueTerrain = () => {
		const { active, chains, states } = current.current.paint;
		const before = fieldPaint.current;
		const g = geometry.current;
		if (!worker.current || !g || before && before.active === active && before.chains === chains && before.states === states) return;
		fieldPaint.current = { active, chains, states };
		const { ids, importance } = g;
		const learning = new Float32Array(importance.length), due = new Float32Array(importance.length);
		for (let i = 0; i < importance.length; i++) {
			const state = states.get(ids[i]!);
			learning[i] = state?.stage === "seen" ? 0.57 : state?.stage === "lit" ? 0.62 + state.mastery * 0.38 : 0;
			due[i] = state?.dueRing ? 1 : 0;
		}
		pending.current = { type: "terrain", generation: generation.current, version: ++latest.current, input: { active: [...active], chains: [...chains], learning, due } };
		sendTerrain();
	};
	const sendTerrain = () => {
		if (working.current || !pending.current || !worker.current) return;
		const next = pending.current;
		working.current = true;
		pending.current = null;
		worker.current.postMessage(next, [next.input.learning.buffer, next.input.due.buffer]);
	};

	useEffect(() => {
		if (!host.current || !labels.current) return;
		let view: PaperGraphSpace;
		try {
			view = new PaperGraphSpace(host.current, labels.current, current.current.shape, {
				select: (id) => current.current.onSelect(id),
				context: (id, point) => current.current.onContext(id, point),
				lift: () => current.current.onShape("mountain"),
				ready: () => setReady(true),
				lost: () => current.current.onUnavailable(),
				area: (ids) => current.current.onArea(ids),
			}, current.current.camera.current);
		} catch (error) {
			console.error(error);
			current.current.onUnavailable();
			return;
		}
		renderer.current = view;
		view.setPaint(current.current.paint);
		return () => { current.current.camera.current = view.getCamera(); renderer.current = null; view.dispose(); };
	}, []);

	useEffect(() => {
		const job = props.worker;
		if (!renderer.current || !job) return;
		worker.current = job;
		const expected = ++nextGeneration;
		generation.current = expected;
		const onError = (event: ErrorEvent) => {
			console.error(event.error ?? event.message);
			current.current.onUnavailable();
		};
		const onMessage = ({ data }: MessageEvent<SpaceWorkerReply>) => {
			if (data.generation !== expected) return;
			if (data.type === "geometry") {
				geometry.current = data.geometry;
				renderer.current?.setGeometry(data.geometry);
				fieldPaint.current = null;
				queueTerrain();
				if (current.current.focus) renderer.current?.flyTo(current.current.focus.id);
			} else {
				working.current = false;
				if (data.version === latest.current) renderer.current?.setTerrain(data.field);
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
	}, [props.input, props.worker]);
	useEffect(() => { renderer.current?.setPaint(props.paint); queueTerrain(); }, [props.paint]);
	useEffect(() => { renderer.current?.setShape(props.shape); }, [props.shape]);
	useEffect(() => { if (props.focus) renderer.current?.flyTo(props.focus.id); }, [props.focus]);

	const counts = { fog: 0, frontier: 0, seen: 0, lit: 0, due: 0 };
	for (const id of props.paint.active) {
		const s = props.paint.states.get(id);
		counts[s?.stage ?? "fog"]++;
		if (s?.dueRing) counts.due++;
	}
	const colors = props.paint.dark ? ["#b8d6a0", "#efbd72", "#92ba87", "#8bb8a9", "#9ca89d"] : ["#235524", "#a95610", "#568347", "#396859", "#8b9b90"];
	return <div className="absolute inset-0" data-shape={props.shape} data-testid="graph-paper-space">
		<div ref={host} className="absolute inset-0" data-testid="graph-paper-canvas">
			<canvas ref={labels} aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" />
		</div>
		{!ready && <p role="status" className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-xs text-muted-foreground">正在铺开图谱</p>}
		{props.shape === "stars" && props.paint.ink === "stage" && <ul aria-label="学习阶段图例" className="pointer-events-none absolute bottom-[3.85rem] left-[10.4rem] z-10 hidden flex-wrap gap-x-3 gap-y-1 rounded-md border bg-card/95 px-2.5 py-1.5 text-[11px] text-foreground lg:flex">
			{STAGES.map(([key, label], i) => <li key={key} className="flex items-center gap-1.5"><span aria-hidden="true" className="size-2 rounded-full border" style={{ borderColor: colors[i], background: key === "frontier" ? "transparent" : key === "due" ? `radial-gradient(circle, ${colors[0]} 35%, transparent 40%)` : colors[i] }} />{label} {counts[key]}</li>)}
		</ul>}
		<div className="lh-no-drag absolute inset-x-3 bottom-4 z-10 flex flex-wrap items-center justify-center gap-2 sm:bottom-4 sm:left-3 sm:right-auto sm:justify-start">
			<div role="group" aria-label="图谱形态" className="flex rounded-lg border bg-card p-1 shadow-sm" data-testid="graph-paper-shapes">
				{SHAPES.map(([shape, label]) => <button type="button" key={shape} aria-pressed={props.shape === shape}
					className="min-h-8 rounded-md px-3 text-xs text-muted-foreground hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold aria-pressed:text-foreground"
					onClick={() => props.onShape(shape)}>{label}</button>)}
			</div>
			<label className="rounded-lg border bg-card px-2 text-xs shadow-sm">
				<span className="sr-only">上色口径</span>
				<select className="h-9 bg-transparent text-foreground outline-none" value={props.paint.ink} onChange={(event) => props.onInk(event.target.value as SpaceInk)}>
					{INKS.map(([ink, label]) => <option value={ink} key={ink}>{label}</option>)}
				</select>
			</label>
			{props.shape === "mountain" && <span className="hidden text-[11px] text-muted-foreground lg:inline">山高是推理深度 · 按住 Shift 拖动框选</span>}
		</div>
		<div className="pointer-events-none absolute bottom-14 right-3 hidden text-[11px] tabular-nums text-muted-foreground sm:block">
			{props.paint.active.size} 个知识点 · {props.paint.chains.length} 条推理链
		</div>
		<div className="lh-no-drag absolute bottom-4 right-3 z-10 hidden rounded-md border bg-card shadow-sm sm:flex">
			<button className={iconButton} type="button" title="上一视角" aria-label="上一视角" onClick={() => renderer.current?.goBack()}><ArrowLeftIcon size={14} /></button>
			<button className={iconButton} type="button" title="全图" aria-label="全图" onClick={() => renderer.current?.reset()}><Maximize2Icon size={14} /></button>
			<button className={iconButton} type="button" title="缩小" aria-label="缩小" onClick={() => renderer.current?.zoom(false)}><MinusIcon size={14} /></button>
			<button className={iconButton} type="button" title="放大" aria-label="放大" onClick={() => renderer.current?.zoom(true)}><PlusIcon size={14} /></button>
		</div>
	</div>;
}
