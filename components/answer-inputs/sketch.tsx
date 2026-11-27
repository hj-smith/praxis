"use client";
import { useT } from "@/lib/i18n";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Button } from "@/components/ui/button";
import type { OpenAnswerInputProps } from "./open";



const WIDTH = 960;
const HEIGHT = 540;
type Tool = "pen" | "eraser";
type Point = { x: number; y: number };
type Stroke = { kind: "stroke"; tool: Tool; points: Point[] };
type Action = Stroke | { kind: "clear" };
type Drawing = {
	ink: HTMLCanvasElement;
	background: HTMLCanvasElement;
	backgroundPixels: Uint8ClampedArray;
	backgroundKind: OpenAnswerInputProps["input"]["sketchBackground"];
	ready: boolean;
	base: HTMLImageElement | null;
	actions: Action[];
	active: { pointerId: number; stroke: Stroke } | null;
};

function makeCanvas(): HTMLCanvasElement {
	const canvas = document.createElement("canvas");
	canvas.width = WIDTH;
	canvas.height = HEIGHT;
	return canvas;
}

function paintBackground(canvas: HTMLCanvasElement, background: OpenAnswerInputProps["input"]["sketchBackground"]) {
	const context = canvas.getContext("2d")!;
	context.fillStyle = "#ffffff";
	context.fillRect(0, 0, WIDTH, HEIGHT);
	context.lineWidth = 1;
	if (background === "grid" || background === "axes") {
		context.strokeStyle = "#e2e8f0";
		context.beginPath();
		for (let x = 0; x < WIDTH; x += 30) { context.moveTo(x + 0.5, 0); context.lineTo(x + 0.5, HEIGHT); }
		for (let y = 0; y < HEIGHT; y += 30) { context.moveTo(0, y + 0.5); context.lineTo(WIDTH, y + 0.5); }
		context.stroke();
	}
	if (background === "axes") {
		context.strokeStyle = "#64748b";
		context.lineWidth = 2;
		context.beginPath();
		context.moveTo(0, HEIGHT / 2); context.lineTo(WIDTH, HEIGHT / 2);
		context.moveTo(WIDTH / 2, 0); context.lineTo(WIDTH / 2, HEIGHT);
		context.stroke();
	}
}

function drawSegment(canvas: HTMLCanvasElement, tool: Tool, from: Point, to: Point) {
	const context = canvas.getContext("2d")!;
	context.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
	context.fillStyle = "#172033";
	context.strokeStyle = "#172033";
	context.lineWidth = tool === "eraser" ? 24 : 4;
	context.lineCap = "round";
	context.lineJoin = "round";
	context.beginPath();
	if (from.x === to.x && from.y === to.y) {
		context.arc(to.x, to.y, context.lineWidth / 2, 0, Math.PI * 2);
		context.fill();
	} else {
		context.moveTo(from.x, from.y);
		context.lineTo(to.x, to.y);
		context.stroke();
	}
	context.globalCompositeOperation = "source-over";
}

function replay(drawing: Drawing) {
	const context = drawing.ink.getContext("2d")!;
	context.clearRect(0, 0, WIDTH, HEIGHT);
	if (drawing.base) context.drawImage(drawing.base, 0, 0, WIDTH, HEIGHT);
	for (const action of drawing.actions) {
		if (action.kind === "clear") context.clearRect(0, 0, WIDTH, HEIGHT);
		else {
			let previous = action.points[0]!;
			for (const point of action.points) {
				drawSegment(drawing.ink, action.tool, previous, point);
				previous = point;
			}
		}
	}
}

function paint(canvas: HTMLCanvasElement, drawing: Drawing) {
	const context = canvas.getContext("2d")!;
	context.drawImage(drawing.background, 0, 0);
	context.drawImage(drawing.ink, 0, 0);
}

export function SketchAnswerInput({ input, value, onChange, disabled, idPrefix }: OpenAnswerInputProps) {
 const t = useT();
 const labels = { sketch: t("answerInput.sketch"), pen: t("answerInput.pen"), eraser: t("answerInput.eraser"), undo: t("answerInput.undo"), clear: t("answerInput.clear"), hint: t("answerInput.hint"), loading: t("answerInput.loading"), canvas: t("answerInput.canvas"), tools: t("answerInput.tools") };
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const drawingRef = useRef<Drawing | null>(null);
	const publishedData = useRef<string | undefined>(undefined);
	const [tool, setTool] = useState<Tool>("pen");
	const [canUndo, setCanUndo] = useState(false);
	const [hasInk, setHasInk] = useState(Boolean(value.sketch));
	const [loading, setLoading] = useState(Boolean(value.sketch));
	const data = value.sketch?.data;
	const mimeType = value.sketch?.mimeType;
	const background = input.sketchBackground;

	useEffect(() => {
		if (drawingRef.current?.ready && data === publishedData.current && drawingRef.current.backgroundKind === background) return;
		const backgroundCanvas = makeCanvas();
		paintBackground(backgroundCanvas, background);
		const drawing: Drawing = {
			ink: makeCanvas(), background: backgroundCanvas,
			backgroundPixels: backgroundCanvas.getContext("2d")!.getImageData(0, 0, WIDTH, HEIGHT).data,
			backgroundKind: background, ready: data === undefined,
			base: null, actions: [], active: null,
		};
		drawingRef.current = drawing;
		publishedData.current = data;
		setCanUndo(false);
		setHasInk(data !== undefined);
		paint(canvasRef.current!, drawing);
		if (data === undefined) { setLoading(false); return; }
		setLoading(true);
		const image = new Image();
		image.onload = () => {
			drawing.base = image;
			drawing.ready = true;
			replay(drawing);
			paint(canvasRef.current!, drawing);
			setLoading(false);
		};
		image.src = `data:${mimeType};base64,${data}`;
		return () => { image.onload = null; };
	}, [data, mimeType, background]);

	function publish() {
		const drawing = drawingRef.current!;
		const canvas = canvasRef.current!;
		paint(canvas, drawing);
		const pixels = canvas.getContext("2d")!.getImageData(0, 0, WIDTH, HEIGHT).data;
		const answered = pixels.some((channel, index) => channel !== drawing.backgroundPixels[index]);
		const next = { ...value };
		if (answered) {
			const data = canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
			next.sketch = { mimeType: "image/png", data, width: WIDTH, height: HEIGHT };
		} else delete next.sketch;
		publishedData.current = next.sketch?.data;
		setHasInk(answered);
		setCanUndo(drawing.actions.length > 0);
		onChange(next);
	}

	function position(event: PointerEvent<HTMLCanvasElement>): Point {
		const rect = event.currentTarget.getBoundingClientRect();
		return { x: (event.clientX - rect.left) * WIDTH / rect.width, y: (event.clientY - rect.top) * HEIGHT / rect.height };
	}

	function start(event: PointerEvent<HTMLCanvasElement>) {
		if (disabled || loading || !event.isPrimary || event.button !== 0) return;
		const drawing = drawingRef.current!;
		if (drawing.active) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		const point = position(event);
		drawing.active = { pointerId: event.pointerId, stroke: { kind: "stroke", tool, points: [point] } };
		drawSegment(drawing.ink, tool, point, point);
		paint(canvasRef.current!, drawing);
	}

	function move(event: PointerEvent<HTMLCanvasElement>) {
		const drawing = drawingRef.current!;
		const active = drawing.active;
		if (!active || active.pointerId !== event.pointerId) return;
		const point = position(event);
		drawSegment(drawing.ink, active.stroke.tool, active.stroke.points.at(-1)!, point);
		active.stroke.points.push(point);
		paint(canvasRef.current!, drawing);
	}

	function finish(event: PointerEvent<HTMLCanvasElement>) {
		const drawing = drawingRef.current!;
		const active = drawing.active;
		if (!active || active.pointerId !== event.pointerId) return;
		if (event.type === "pointerup") move(event);
		drawing.actions.push(active.stroke);
		drawing.active = null;
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
		publish();
	}

	function undo() {
		const drawing = drawingRef.current!;
		drawing.actions.pop();
		replay(drawing);
		publish();
	}

	function clear() {
		const drawing = drawingRef.current!;
		drawing.actions.push({ kind: "clear" });
		replay(drawing);
		publish();
	}

	return (
		<div className="space-y-2" data-answer-type="sketch">
			<p id={`${idPrefix}-sketch-label`} className="text-sm font-medium">{labels.sketch}</p>
			<div role="group" aria-label={labels.tools} className="flex flex-wrap gap-2">
				<Button type="button" size="sm" variant={tool === "pen" ? "secondary" : "outline"} aria-pressed={tool === "pen"} disabled={disabled || loading} onClick={() => setTool("pen")}>{labels.pen}</Button>
				<Button type="button" size="sm" variant={tool === "eraser" ? "secondary" : "outline"} aria-pressed={tool === "eraser"} disabled={disabled || loading} onClick={() => setTool("eraser")}>{labels.eraser}</Button>
				<Button type="button" size="sm" variant="outline" disabled={disabled || loading || !canUndo} onClick={undo}>{labels.undo}</Button>
				<Button type="button" size="sm" variant="outline" disabled={disabled || loading || !hasInk} onClick={clear}>{labels.clear}</Button>
			</div>
			<canvas
				ref={canvasRef} width={WIDTH} height={HEIGHT}
				aria-label={labels.canvas} aria-describedby={`${idPrefix}-sketch-hint`} aria-disabled={disabled || loading}
				className="block h-auto w-full touch-none rounded-md border bg-white"
				style={{ aspectRatio: `${WIDTH} / ${HEIGHT}`, cursor: tool === "eraser" ? "cell" : "crosshair" }}
				onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
			/>
			<p id={`${idPrefix}-sketch-hint`} className="text-xs text-muted-foreground" role="status">{loading ? labels.loading : labels.hint}</p>
		</div>
	);
}
