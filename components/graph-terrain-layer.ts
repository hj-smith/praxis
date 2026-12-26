import { marchingSquares, sampleTerrainField, type TerrainGrid } from "@/src/core";
// eslint-disable-next-line import/no-restricted-paths
import { clampTerrainViewport, MAX_TERRAIN_BITMAP_DIM, terrainCovers, terrainGridForView, terrainIntersects, traceTerrainPath, type TerrainViewport } from "../src/core/graph-terrain-kernel.ts";
export { clampTerrainViewport, terrainGridForView, terrainIntersects, type TerrainViewport } from "../src/core/graph-terrain-kernel.ts";
import type { TerrainReply, TerrainRequest } from "./graph-terrain.worker.ts";

export interface TerrainPoint {
	x: number;
	y: number;
	elevation: number;
}

export interface TerrainProjection {
	centerX?: number;
	centerY: number;
	lift: number;
	angle: number;
	yaw?: number;
}

export function projectTerrainPoint(point: TerrainPoint, projection: TerrainProjection): { x: number; y: number } {
	const px = Number.isFinite(point.x) ? point.x : 0;
	const py = Number.isFinite(point.y) ? point.y : 0;
	const rawAngle = Number.isFinite(projection.angle) ? projection.angle : 0;
	const angle = Math.max(0, Math.min(1.32, rawAngle));
	if (angle === 0) {
		return { x: px, y: py };
	}
	const cx = Number.isFinite(projection.centerX) ? projection.centerX! : 0;
	const cy = Number.isFinite(projection.centerY) ? projection.centerY : 0;
	const yaw = Number.isFinite(projection.yaw) ? projection.yaw! : -0.45;
	const lift = Number.isFinite(projection.lift) ? Math.max(0, Math.min(10000, projection.lift)) : 0;
	const elevation = Number.isFinite(point.elevation) ? Math.max(-0.25, Math.min(1.5, point.elevation)) : 0;
	const dx = px - cx;
	const dy = py - cy;
	const cosY = Math.cos(yaw);
	const sinY = Math.sin(yaw);
	const rx = dx * cosY - dy * sinY;
	const ry = dx * sinY + dy * cosY;
	return {
		x: cx + rx,
		y: cy + ry * Math.cos(angle)
			- (elevation - 0.35) * lift * Math.sin(angle),
	};
}

export interface TerrainBitmap {
	canvas: HTMLCanvasElement;
	minX: number;
	minY: number;
	w: number;
	h: number;
}

function terrainPath(coords: Float64Array): Path2D {
	const path = new Path2D();
	traceTerrainPath(coords, path);
	return path;
}

interface PaintedTerrain {
	grid: TerrainGrid;
	canvas: HTMLCanvasElement;
	contours: Path2D;
	indices: Path2D;
}

const TERRAIN_FADE_MS = 160;
const TERRAIN_SETTLE_MS = 120;

/** Owns asynchronous work for one canvas. An input revision clears the layer
 *  and terminates its worker, so even a busy worker drops obsolete work. */
export class TerrainLayer {
	private worker?: Worker;
	private source?: Float64Array<ArrayBuffer>;
	private backupSource?: Float64Array<ArrayBuffer>;
	private dark = false;
	private memory?: Float64Array<ArrayBuffer>;
	private backupMemory?: Float64Array<ArrayBuffer>;
	private version = 0;
	private pending?: TerrainGrid;
	private current?: PaintedTerrain;
	private previous?: PaintedTerrain;
	private view?: TerrainViewport;
	private zoomAt = -Infinity;
	private receivedAt = -Infinity;
	private timer?: ReturnType<typeof setTimeout>;

	constructor(private readonly invalidate: () => void, private readonly startWorker = () =>
		new Worker(new URL("./graph-terrain.worker.ts", import.meta.url), { type: "module" })) {}

	reset(points?: Float64Array<ArrayBuffer>, dark = false, memory?: Float64Array<ArrayBuffer>): void {
		this.version++;
		this.worker?.terminate();
		this.worker = undefined;
		this.source = points?.length ? points : undefined;
		this.backupSource = points?.length ? new Float64Array(points) : undefined;
		this.dark = dark;
		this.memory = memory?.length ? memory : undefined;
		this.backupMemory = memory?.length ? new Float64Array(memory) : undefined;
		this.pending = this.current = this.previous = undefined;
		this.view = undefined;
		this.zoomAt = -Infinity;
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	get fading(): boolean {
		return this.current !== undefined && performance.now() - this.receivedAt < TERRAIN_FADE_MS;
	}

	private recoverWorker(): void {
		this.worker?.terminate();
		this.worker = undefined;
		this.pending = undefined;
		if (this.backupSource?.length) this.source = new Float64Array(this.backupSource);
		if (this.backupMemory?.length) this.memory = new Float64Array(this.backupMemory);
	}

	private request(): void {
		const view = this.view;
		if (!view || (!this.source && !this.worker) || this.pending || (this.current && terrainCovers(this.current.grid, view))) return;
		const settle = this.current && terrainIntersects(this.current.grid, view) ? this.zoomAt + TERRAIN_SETTLE_MS - performance.now() : 0;
		if (settle > 0) {
			clearTimeout(this.timer);
			this.timer = setTimeout(() => this.request(), settle);
			return;
		}
		const grid = terrainGridForView(view);
		if (!this.worker) {
			const worker = this.startWorker();
			this.worker = worker;
			worker.onerror = () => {
				if (this.worker !== worker) return;
				this.recoverWorker();
			};
			worker.onmessage = ({ data }: MessageEvent<TerrainReply>) => {
				if (data.version !== this.version) return;
				this.pending = undefined;
				if (data.error) {
					this.recoverWorker();
					return;
				}
				const activeView = this.view;
				// Accept patches that cover or intersect the live viewport so continuous pan/zoom never blanks out.
				const useful = activeView && data.width > 0 && data.height > 0 && (
					!this.current
					|| terrainCovers(data.grid, activeView)
					|| terrainIntersects(data.grid, activeView)
				);
				if (useful) {
					try {
						const canvas = document.createElement("canvas");
						canvas.width = data.width;
						canvas.height = data.height;
						const ctx = canvas.getContext("2d");
						if (ctx) {
							ctx.putImageData(new ImageData(data.pixels, data.width, data.height), 0, 0);
							this.previous = this.current;
							this.current = { canvas, grid: data.grid, contours: terrainPath(data.contourLines), indices: terrainPath(data.indexLines) };
							this.receivedAt = performance.now();
							this.invalidate();
						}
					} catch {
						// Ignore transient offscreen allocation errors and retry on next viewport request.
					}
				}
				this.request();
			};
		}
		const request: TerrainRequest = { version: ++this.version, grid, dark: this.dark, points: this.source, memory: this.memory };
		this.pending = grid;
		const transfer = this.source ? [this.source.buffer] : [];
		if (this.memory) transfer.push(this.memory.buffer);
		this.worker.postMessage(request, transfer);
		this.source = this.memory = undefined;
	}

	paint(ctx: CanvasRenderingContext2D, rawView: TerrainViewport): boolean {
		if (!Number.isFinite(rawView.width) || !Number.isFinite(rawView.height) || rawView.width <= 0 || rawView.height <= 0) return false;
		const view = clampTerrainViewport(rawView);
		if (this.view && (this.view.k !== view.k || this.view.dpr !== view.dpr)) this.zoomAt = performance.now();
		this.view = view;
		this.request();
		if (!this.current) return false;
		const alpha = Math.min(1, (performance.now() - this.receivedAt) / TERRAIN_FADE_MS);
		if (alpha >= 1) this.previous = undefined;
		ctx.save();
		ctx.imageSmoothingEnabled = true;
		ctx.lineJoin = "round";
		ctx.lineCap = "round";
		const paint = ({ canvas, grid, contours, indices }: PaintedTerrain, opacity: number) => {
			const gw = grid.maxX - grid.minX;
			const gh = grid.maxY - grid.minY;
			if (canvas.width <= 0 || canvas.height <= 0 || !Number.isFinite(gw) || !Number.isFinite(gh) || gw <= 0 || gh <= 0) return;
			ctx.globalAlpha = opacity;
			ctx.drawImage(canvas, grid.minX, grid.minY, gw, gh);
			ctx.strokeStyle = this.dark ? "#c89056" : "#b5651d";
			ctx.lineWidth = 0.7 / view.k;
			ctx.globalAlpha = opacity * (this.dark ? 0.42 : 0.28);
			ctx.stroke(contours);
			ctx.strokeStyle = this.dark ? "#e0a86e" : "#9c5114";
			ctx.lineWidth = 1.15 / view.k;
			ctx.globalAlpha = opacity * (this.dark ? 0.68 : 0.48);
			ctx.stroke(indices);
		};
		if (this.previous) paint(this.previous, 1 - alpha);
		paint(this.current, alpha);
		ctx.restore();
		return true;
	}
}

function clampChannel(v: number): number {
	return Math.max(0, Math.min(255, Math.round(v)));
}

/** Sample and rasterize in world coordinates; camera changes only blit this bitmap. */
export function buildTerrainBitmap(
	rawPoints: readonly TerrainPoint[],
	dark: boolean,
	projection: TerrainProjection,
): TerrainBitmap | null {
	const points = rawPoints.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.elevation));
	if (points.length === 0) return null;
	const rawMinX = Math.min(...points.map((p) => p.x));
	const rawMaxX = Math.max(...points.map((p) => p.x));
	const rawMinY = Math.min(...points.map((p) => p.y));
	const rawMaxY = Math.max(...points.map((p) => p.y));
	const is3D = projection.angle > 0.01;
	const padding = Math.max(rawMaxX - rawMinX, rawMaxY - rawMinY, 120) * (is3D ? 0.55 : 0.8);
	const bounds = {
		minX: rawMinX - padding,
		minY: rawMinY - padding,
		maxX: rawMaxX + padding,
		maxY: rawMaxY + padding,
	};
	const cols = is3D ? 89 : 121;
	const rows = is3D ? 73 : 97;
	const field = sampleTerrainField(points, bounds, cols, rows);

	// Compute projected bounding box across all 8 corners of the 3D terrain volume [minX..maxX] × [minY..maxY] × [-0.1..1.05]
	const cornerCandidates: Array<{ x: number; y: number }> = [];
	for (const x of [bounds.minX, bounds.maxX]) {
		for (const y of [bounds.minY, bounds.maxY]) {
			for (const elevation of [-0.1, 0, 1.05]) {
				cornerCandidates.push(projectTerrainPoint({ x, y, elevation }, projection));
			}
		}
	}
	const projMinX = Math.min(...cornerCandidates.map((p) => p.x)) - 24;
	const projMaxX = Math.max(...cornerCandidates.map((p) => p.x)) + 24;
	const projMinY = Math.min(...cornerCandidates.map((p) => p.y)) - 24;
	const projMaxY = Math.max(...cornerCandidates.map((p) => p.y)) + 24;
	const w = Math.max(1, projMaxX - projMinX);
	const h = Math.max(1, projMaxY - projMinY);
	if (!Number.isFinite(w) || !Number.isFinite(h)) return null;

	const canvas = document.createElement("canvas");
	const scale = Math.min(1500, MAX_TERRAIN_BITMAP_DIM) / Math.max(w, h);
	if (!Number.isFinite(scale) || scale <= 0) return null;
	canvas.width = Math.max(1, Math.min(MAX_TERRAIN_BITMAP_DIM, Math.ceil(w * scale)));
	canvas.height = Math.max(1, Math.min(MAX_TERRAIN_BITMAP_DIM, Math.ceil(h * scale)));
	const ctx = canvas.getContext("2d")!;
	ctx.scale(scale, scale);
	ctx.translate(-projMinX, -projMinY);

	const dx = (bounds.maxX - bounds.minX) / (field.columns - 1);
	const dy = (bounds.maxY - bounds.minY) / (field.rows - 1);

	// 1. In 3D relief mode, draw a surveyor datum platform and perspective grid at elevation = 0.
	if (is3D) {
		const slabDrop = 0.085;
		const g00 = projectTerrainPoint({ x: bounds.minX, y: bounds.minY, elevation: 0 }, projection);
		const g10 = projectTerrainPoint({ x: bounds.maxX, y: bounds.minY, elevation: 0 }, projection);
		const g11 = projectTerrainPoint({ x: bounds.maxX, y: bounds.maxY, elevation: 0 }, projection);
		const g01 = projectTerrainPoint({ x: bounds.minX, y: bounds.maxY, elevation: 0 }, projection);

		const b00 = projectTerrainPoint({ x: bounds.minX, y: bounds.minY, elevation: -slabDrop }, projection);
		const b10 = projectTerrainPoint({ x: bounds.maxX, y: bounds.minY, elevation: -slabDrop }, projection);
		const b11 = projectTerrainPoint({ x: bounds.maxX, y: bounds.maxY, elevation: -slabDrop }, projection);
		const b01 = projectTerrainPoint({ x: bounds.minX, y: bounds.maxY, elevation: -slabDrop }, projection);

		// Extruded side walls of the topographic block
		const edges: Array<[{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }, string]> = [
			[g01, g11, b11, b01, dark ? "rgba(28, 42, 32, 0.92)" : "rgba(181, 154, 118, 0.85)"],
			[g10, g11, b11, b10, dark ? "rgba(22, 34, 26, 0.92)" : "rgba(162, 134, 98, 0.88)"],
			[g00, g01, b01, b00, dark ? "rgba(33, 49, 37, 0.85)" : "rgba(196, 172, 138, 0.82)"],
		];
		for (const [p1, p2, p3, p4, fill] of edges) {
			ctx.fillStyle = fill;
			ctx.beginPath();
			ctx.moveTo(p1.x, p1.y);
			ctx.lineTo(p2.x, p2.y);
			ctx.lineTo(p3.x, p3.y);
			ctx.lineTo(p4.x, p4.y);
			ctx.closePath();
			ctx.fill();
		}
	}

	const at = (gx: number, gy: number) => projectTerrainPoint({
		x: bounds.minX + gx * dx,
		y: bounds.minY + gy * dy,
		elevation: field.values[gy * field.columns + gx]!,
	}, projection);

	// Low ground uses open yellow, middle ground thicket green, high ground contour brown/amber.
	const inks = dark
		? [[32, 44, 30], [46, 72, 44], [98, 69, 41], [134, 90, 52]]
		: [[252, 246, 218], [223, 237, 198], [222, 196, 156], [204, 162, 114]];

	// Draw cells in back-to-front order according to projected Y so 3D ridges occlude valleys behind them.
	const cellOrder: Array<{ x: number; y: number; sortY: number }> = [];
	for (let y = 0; y < field.rows - 1; y++) {
		for (let x = 0; x < field.columns - 1; x++) {
			const c = projectTerrainPoint({
				x: bounds.minX + (x + 0.5) * dx,
				y: bounds.minY + (y + 0.5) * dy,
				elevation: 0,
			}, projection);
			cellOrder.push({ x, y, sortY: c.y });
		}
	}
	if (is3D) cellOrder.sort((a, b) => a.sortY - b.sortY);

	for (const { x, y } of cellOrder) {
		const z00 = field.values[y * field.columns + x]!;
		const z10 = field.values[y * field.columns + x + 1]!;
		const z01 = field.values[(y + 1) * field.columns + x]!;
		const z11 = field.values[(y + 1) * field.columns + x + 1]!;
		const value = (z00 + z10 + z01 + z11) / 4;

		const scaled = Math.max(0, Math.min(0.999, value)) * (inks.length - 1);
		const band = Math.floor(scaled);
		const mix = scaled - band;
		const baseRgb = inks[band]!.map((v, i) => v + (inks[band + 1]![i]! - v) * mix);

		// Hillshading: compute local slope in (x, y) and dot with northwest sun direction
		const dzdx = ((z10 - z00) + (z11 - z01)) * 0.5;
		const dzdy = ((z01 - z00) + (z11 - z10)) * 0.5;
		const shadeStrength = is3D ? 220 : 65;
		const sunShade = (-dzdx * 0.72 - dzdy * 0.68) * shadeStrength;
		const rgb = baseRgb.map((v) => clampChannel(v + sunShade));

		ctx.fillStyle = `rgb(${rgb.join(",")})`;
		ctx.beginPath();
		const corners = [at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1)];
		corners.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
		ctx.closePath();
		ctx.fill();
		ctx.lineWidth = 0.55 / scale;
		ctx.strokeStyle = ctx.fillStyle;
		ctx.stroke();
	}

	// In 3D mode, overlay a subtle surveyor datum grid across the terrain surface
	if (is3D) {
		const gridSteps = 8;
		ctx.save();
		ctx.strokeStyle = dark ? "rgba(216, 232, 210, 0.11)" : "rgba(83, 97, 79, 0.13)";
		ctx.lineWidth = 0.75 / scale;
		ctx.beginPath();
		for (let i = 0; i <= gridSteps; i++) {
			const gx = Math.round((i / gridSteps) * (field.columns - 1));
			for (let gy = 0; gy < field.rows; gy++) {
				const p = at(gx, gy);
				if (gy === 0) ctx.moveTo(p.x, p.y);
				else ctx.lineTo(p.x, p.y);
			}
			const gy = Math.round((i / gridSteps) * (field.rows - 1));
			for (let gx2 = 0; gx2 < field.columns; gx2++) {
				const p = at(gx2, gy);
				if (gx2 === 0) ctx.moveTo(p.x, p.y);
				else ctx.lineTo(p.x, p.y);
			}
		}
		ctx.stroke();
		ctx.restore();
	}

	const levels = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
	const contours = marchingSquares(field, levels);

	if (is3D) {
		// Draw 3D stepped terrace shadow walls beneath each contour line first
		ctx.save();
		ctx.strokeStyle = dark ? "rgba(10, 16, 12, 0.55)" : "rgba(128, 78, 32, 0.26)";
		ctx.lineWidth = 2.4 / scale;
		ctx.beginPath();
		for (const segment of contours) {
			const lowLevel = Math.max(0, segment.level - 0.022);
			const from = projectTerrainPoint({ ...segment.from, elevation: lowLevel }, projection);
			const to = projectTerrainPoint({ ...segment.to, elevation: lowLevel }, projection);
			ctx.moveTo(from.x, from.y);
			ctx.lineTo(to.x, to.y);
		}
		ctx.stroke();
		ctx.restore();
	}

	// Regular contour lines and thicker index contours (0.2, 0.5, 0.8)
	for (const isIndex of [false, true]) {
		ctx.save();
		ctx.strokeStyle = dark ? (isIndex ? "#e0a86e" : "#c89056") : (isIndex ? "#9c5114" : "#b5651d");
		ctx.lineWidth = (isIndex ? (is3D ? 1.45 : 1.05) : (is3D ? 0.9 : 0.65)) / scale;
		ctx.globalAlpha = isIndex ? (dark ? 0.68 : 0.48) : (dark ? 0.42 : 0.28);
		ctx.beginPath();
		for (const segment of contours) {
			const indexMatch = Math.abs(segment.level - 0.2) < 0.01 || Math.abs(segment.level - 0.5) < 0.01 || Math.abs(segment.level - 0.8) < 0.01;
			if (indexMatch !== isIndex) continue;
			const from = projectTerrainPoint({ ...segment.from, elevation: segment.level }, projection);
			const to = projectTerrainPoint({ ...segment.to, elevation: segment.level }, projection);
			ctx.moveTo(from.x, from.y);
			ctx.lineTo(to.x, to.y);
		}
		ctx.stroke();
		ctx.restore();
	}

	if (!is3D) {
		ctx.globalAlpha = 1;
		ctx.globalCompositeOperation = "destination-in";
		const fadeX = ctx.createLinearGradient(projMinX, 0, projMaxX, 0);
		fadeX.addColorStop(0, "transparent");
		fadeX.addColorStop(padding / w, "#000");
		fadeX.addColorStop(1 - padding / w, "#000");
		fadeX.addColorStop(1, "transparent");
		ctx.fillStyle = fadeX;
		ctx.fillRect(projMinX, projMinY, w, h);
		const fadeY = ctx.createLinearGradient(0, projMinY, 0, projMaxY);
		const yStop = Math.min(0.45, Math.max(0.05, (padding * Math.cos(projection.angle)) / h));
		fadeY.addColorStop(0, "transparent");
		fadeY.addColorStop(yStop, "#000");
		fadeY.addColorStop(1 - yStop, "#000");
		fadeY.addColorStop(1, "transparent");
		ctx.fillStyle = fadeY;
		ctx.fillRect(projMinX, projMinY, w, h);
	} else {
		// In 3D mode, frame the base platform with a crisp topographic border
		const g00 = projectTerrainPoint({ x: bounds.minX, y: bounds.minY, elevation: 0 }, projection);
		const g10 = projectTerrainPoint({ x: bounds.maxX, y: bounds.minY, elevation: 0 }, projection);
		const g11 = projectTerrainPoint({ x: bounds.maxX, y: bounds.maxY, elevation: 0 }, projection);
		const g01 = projectTerrainPoint({ x: bounds.minX, y: bounds.maxY, elevation: 0 }, projection);
		ctx.save();
		ctx.strokeStyle = dark ? "rgba(200, 144, 86, 0.48)" : "rgba(148, 92, 38, 0.42)";
		ctx.lineWidth = 1.4 / scale;
		ctx.beginPath();
		ctx.moveTo(g00.x, g00.y);
		ctx.lineTo(g10.x, g10.y);
		ctx.lineTo(g11.x, g11.y);
		ctx.lineTo(g01.x, g01.y);
		ctx.closePath();
		ctx.stroke();
		ctx.restore();
	}

	return { canvas, minX: projMinX, minY: projMinY, w, h };
}
