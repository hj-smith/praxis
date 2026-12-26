// Geometry and scalar-field calculations shared by the browser and Praxis Mobile.

export interface TerrainElevation {
	level: number;
	elevation: number;
}

export interface TerrainPoint {
	x: number;
	y: number;
	elevation: number;
}

export interface TerrainBounds {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

/** Row-major samples, including the bounds' edges; columns and rows are at least two. */
export interface TerrainField<T extends ArrayLike<number> = number[]> {
	columns: number;
	rows: number;
	values: T;
	bounds: TerrainBounds;
}

export interface TerrainContour {
	level: number;
	from: { x: number; y: number };
	to: { x: number; y: number };
}

export function inferenceDepths(
	nodes: readonly { id: string }[],
	edges: readonly { from: string; to: string }[],
): Map<string, number> {
	const valid = new Set(nodes.map((n) => n.id));
	const adj = new Map<string, string[]>();
	for (const e of edges) {
		if (e.from === e.to || !valid.has(e.from) || !valid.has(e.to)) continue;
		let list = adj.get(e.from);
		if (!list) adj.set(e.from, (list = []));
		list.push(e.to);
	}

	// Iterative Tarjan SCC.
	const num = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const comp = new Map<string, number>();
	let counter = 0;
	let compCount = 0;
	for (const start of valid) {
		if (num.has(start)) continue;
		num.set(start, counter);
		low.set(start, counter);
		counter++;
		stack.push(start);
		onStack.add(start);
		const work: [string, number][] = [[start, 0]];
		while (work.length > 0) {
			const frame = work[work.length - 1]!;
			const v = frame[0];
			const outs = adj.get(v) ?? [];
			if (frame[1] < outs.length) {
				const i = frame[1];
				frame[1] = i + 1;
				const w = outs[i]!;
				if (!num.has(w)) {
					num.set(w, counter);
					low.set(w, counter);
					counter++;
					stack.push(w);
					onStack.add(w);
					work.push([w, 0]);
				} else if (onStack.has(w)) {
					low.set(v, Math.min(low.get(v)!, num.get(w)!));
				}
			} else {
				work.pop();
				if (low.get(v) === num.get(v)) {
					let w: string;
					do {
						w = stack.pop()!;
						onStack.delete(w);
						comp.set(w, compCount);
					} while (w !== v);
					compCount++;
				}
				if (work.length > 0) {
					const parent = work[work.length - 1]![0];
					low.set(parent, Math.min(low.get(parent)!, low.get(v)!));
				}
			}
		}
	}

	// Condensation predecessors, then longest path. Tarjan emits sinks
	// first, so descending comp index = topological order (sources first).
	const preds: Set<number>[] = Array.from({ length: compCount }, () => new Set<number>());
	for (const e of edges) {
		const a = comp.get(e.from);
		const b = comp.get(e.to);
		if (a == null || b == null || a === b) continue;
		preds[b]!.add(a);
	}
	const depth = new Array<number>(compCount).fill(0);
	for (let c = compCount - 1; c >= 0; c--) {
		let d = 0;
		for (const p of preds[c]!) d = Math.max(d, depth[p]! + 1);
		depth[c] = d;
	}
	const out = new Map<string, number>();
	for (const n of nodes) out.set(n.id, depth[comp.get(n.id)!] ?? 0);
	return out;
}

export function graphElevations(nodes: readonly { id: string }[], edges: readonly { from: string; to: string }[]) {
	const levels = inferenceDepths(nodes, edges);
	let maximum = 0;
	for (const level of levels.values()) maximum = Math.max(maximum, level);
	return new Map(nodes.map(({ id }) => {
		const level = levels.get(id)!;
		return [id, { level, elevation: maximum === 0 ? 0 : level / maximum }];
	}));
}

export function marchingSquares(field: TerrainField<ArrayLike<number>>, levels: readonly number[]): TerrainContour[] {
	"worklet";
	const { columns, rows, values, bounds } = field;
	const dx = (bounds.maxX - bounds.minX) / (columns - 1);
	const dy = (bounds.maxY - bounds.minY) / (rows - 1);
	const contours: TerrainContour[] = [];
	for (const level of levels) {
		for (let row = 0; row < rows - 1; row++) {
			for (let column = 0; column < columns - 1; column++) {
				const topLeft = row * columns + column;
				const z00 = values[topLeft]!, z10 = values[topLeft + 1]!;
				const z11 = values[topLeft + columns + 1]!, z01 = values[topLeft + columns]!;
				if (level <= Math.min(z00, z10, z11, z01) || level > Math.max(z00, z10, z11, z01)) continue;
				const heights = [z00, z10, z11, z01];
				const corners = [[column, row], [column + 1, row], [column + 1, row + 1], [column, row + 1]];
				const crossings = new Map<number, { x: number; y: number }>();
				for (let edge = 0; edge < 4; edge++) {
					const next = (edge + 1) % 4;
					const start = heights[edge]!;
					const end = heights[next]!;
					if ((start >= level) === (end >= level)) continue;
					const t = (level - start) / (end - start);
					const a = corners[edge]!;
					const b = corners[next]!;
					crossings.set(edge, {
						x: bounds.minX + (a[0]! + (b[0]! - a[0]!) * t) * dx,
						y: bounds.minY + (a[1]! + (b[1]! - a[1]!) * t) * dy,
					});
				}
				let pairs: number[][] = [];
				if (crossings.size === 2) pairs = [[...crossings.keys()]];
				if (crossings.size === 4) {
					const determinant = (heights[0]! - level) * (heights[2]! - level)
						- (heights[1]! - level) * (heights[3]! - level);
					pairs = determinant >= 0 ? [[0, 1], [2, 3]] : [[0, 3], [1, 2]];
				}
				for (const [from, to] of pairs) {
					contours.push({ level, from: crossings.get(from!)!, to: crossings.get(to!)! });
				}
			}
		}
	}
	return contours;
}

interface TerrainBin {
	bounds: TerrainBounds;
	x: number;
	y: number;
	radiusSquared: number;
	count: number;
	heightSum: number;
	children?: TerrainBin[];
	points?: number[];
}

/** Packed x/y/height triples. Near queries visit individual points. Distant
 *  bins contribute their total mass and height at their centroid. */
export function createTerrainSampler(points: Float64Array) {
	"worklet";
	const valid: number[] = [];
	for (let i = 0; i + 2 < points.length; i += 3) {
		if (Number.isFinite(points[i]!) && Number.isFinite(points[i + 1]!) && Number.isFinite(points[i + 2]!)) valid.push(i);
	}
	if (valid.length === 0) {
		return { bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 }, sample: () => 0 };
	}
	function bin(indices: number[]): TerrainBin {
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		let sumX = 0, sumY = 0, heightSum = 0;
		for (const i of indices) {
			const x = points[i]!, y = points[i + 1]!;
			minX = Math.min(minX, x); maxX = Math.max(maxX, x);
			minY = Math.min(minY, y); maxY = Math.max(maxY, y);
			sumX += x; sumY += y; heightSum += points[i + 2]!;
		}
		const count = indices.length, x = sumX / count, y = sumY / count;
		const radiusSquared = Math.max(x - minX, maxX - x) ** 2 + Math.max(y - minY, maxY - y) ** 2;
		const cell = { bounds: { minX, minY, maxX, maxY }, x, y, radiusSquared, count, heightSum };
		if (count <= 12 || (minX === maxX && minY === maxY)) return { ...cell, points: indices };
		const midX = minX + (maxX - minX) / 2, midY = minY + (maxY - minY) / 2;
		const quadrants: number[][] = [[], [], [], []];
		for (const i of indices) {
			const quadrant = (points[i]! > (midX === maxX ? minX : midX) ? 1 : 0) +
				(points[i + 1]! > (midY === maxY ? minY : midY) ? 2 : 0);
			quadrants[quadrant]!.push(i);
		}
		return { ...cell, children: quadrants.filter((region) => region.length > 0).map(bin) };
	}
	const root = bin(valid);
	const stack: TerrainBin[] = [];
	function sample(x: number, y: number): number {
		let weighted = 0, weights = 0;
		stack.length = 0;
		stack.push(root);
		while (stack.length > 0) {
			const cell = stack.pop()!;
			const dx = x - cell.x, dy = y - cell.y;
			const distance = dx * dx + dy * dy;
			if (distance > 9 * cell.radiusSquared) {
				weights += cell.count / distance;
				weighted += cell.heightSum / distance;
			} else if (cell.children) {
				for (const child of cell.children) stack.push(child);
			} else {
				for (const i of cell.points!) {
					const px = x - points[i]!, py = y - points[i + 1]!;
					const d2 = px * px + py * py;
					if (d2 === 0) return points[i + 2]!;
					const weight = 1 / d2;
					weights += weight;
					weighted += points[i + 2]! * weight;
				}
			}
		}
		return weights ? weighted / weights : 0;
	}
	return { bounds: root.bounds, sample };
}

export interface TerrainGrid extends TerrainBounds {
	step: number;
	pixelsPerCell: number;
}

export interface TerrainPatch {
	grid: TerrainGrid;
	width: number;
	height: number;
	pixels: Uint8ClampedArray<ArrayBuffer>;
	contourLines: Float64Array<ArrayBuffer>;
	indexLines: Float64Array<ArrayBuffer>;
}

const terrainLevels = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];

/** Each run of x/y pairs ends with NaN/NaN. Stitch by grid-relative coordinates
 *  so crossings computed from opposite edge directions share the same vertex. */
export function stitchTerrainContours(field: TerrainField<ArrayLike<number>>): Pick<TerrainPatch, "contourLines" | "indexLines"> {
	"worklet";
	const { bounds, columns, rows } = field;
	const xScale = (columns - 1) * 1e8 / (bounds.maxX - bounds.minX);
	const yScale = (rows - 1) * 1e8 / (bounds.maxY - bounds.minY);
	const key = (level: number, point: TerrainContour["from"]) =>
		`${level}:${Math.round((point.x - bounds.minX) * xScale)}:${Math.round((point.y - bounds.minY) * yScale)}`;
	const segments = marchingSquares(field, terrainLevels);
	const vertices = new Map<string, { x: number; y: number; edges: number[] }>();
	const links = segments.map(({ level, from, to }, index) => [from, to].map((point) => {
		const id = key(level, point);
		let vertex = vertices.get(id);
		if (!vertex) vertices.set(id, vertex = { ...point, edges: [] });
		vertex.edges.push(index);
		return vertex;
	}));
	const visited = new Uint8Array(segments.length);
	const lines: number[] = [], indexLines: number[] = [];
	function trace(vertex: (typeof links)[number][number], edge: number) {
		const level = segments[edge]!.level;
		const output = level === 0.2 || level === 0.5 || level === 0.8 ? indexLines : lines;
		output.push(vertex.x, vertex.y);
		while (edge !== -1) {
			visited[edge] = 1;
			const [a, b] = links[edge]!;
			vertex = a === vertex ? b! : a!;
			output.push(vertex.x, vertex.y);
			edge = vertex.edges.find((i) => !visited[i]) ?? -1;
		}
		output.push(NaN, NaN);
	}
	for (const vertex of vertices.values()) {
		if (vertex.edges.length === 1 && !visited[vertex.edges[0]!]) trace(vertex, vertex.edges[0]!);
	}
	for (const [i, [first]] of links.entries()) if (!visited[i]) trace(first!, i);
	return { contourLines: Float64Array.from(lines), indexLines: Float64Array.from(indexLines) };
}

export type TerrainSampler = ReturnType<typeof createTerrainSampler>;

/** One shared lattice per resolution. The extra sample border gives the same
 *  bilinear hillshade at an overlap, even at the edges of a patch. */
export function sampleTerrainGrid(sampler: TerrainSampler, grid: TerrainGrid, previous?: TerrainField<Float32Array>): TerrainField<Float32Array<ArrayBuffer>> {
	"worklet";
	const step = Number.isFinite(grid.step) && grid.step > 0 ? grid.step : 1;
	const columns = Math.max(4, Math.round((grid.maxX - grid.minX) / step) + 3);
	const rows = Math.max(4, Math.round((grid.maxY - grid.minY) / step) + 3);
	const bounds = { minX: grid.minX - step, minY: grid.minY - step, maxX: grid.maxX + step, maxY: grid.maxY + step };
	const values = new Float32Array(columns * rows);
	const prevColumn = previous ? Math.round((bounds.minX - previous.bounds.minX) / step) : 0;
	const prevRow = previous ? Math.round((bounds.minY - previous.bounds.minY) / step) : 0;
	for (let y = 0; y < rows; y++) {
		for (let x = 0; x < columns; x++) {
			const col = x + prevColumn, row = y + prevRow;
			values[y * columns + x] = previous && col >= 0 && col < previous.columns && row >= 0 && row < previous.rows
				? previous.values[row * previous.columns + col]!
				: sampler.sample(bounds.minX + x * step, bounds.minY + y * step);
		}
	}
	return { columns, rows, values, bounds };
}

function lerp(a: number, b: number, t: number) {
	"worklet";
	return a + (b - a) * t;
}

export function paintTerrainGrid(field: TerrainField<Float32Array>, grid: TerrainGrid, source: TerrainBounds, dark: boolean,
	previous?: TerrainPatch): TerrainPatch {
	"worklet";
	const { columns, rows, values } = field;
	const width = (columns - 3) * grid.pixelsPerCell;
	const height = (rows - 3) * grid.pixelsPerCell;
	const pixels = new Uint8ClampedArray(width * height * 4);
	const inks = dark ? [[32, 44, 30], [46, 72, 44], [98, 69, 41], [134, 90, 52]]
		: [[252, 246, 218], [223, 237, 198], [222, 196, 156], [204, 162, 114]];
	const shades = new Float32Array(values.length);
	for (let y = 1; y < rows - 1; y++) {
		for (let x = 1; x < columns - 1; x++) {
			const i = y * columns + x;
			shades[i] = 32.5 * (0.72 * (values[i - 1]! - values[i + 1]!) + 0.68 * (values[i - columns]! - values[i + columns]!));
		}
	}
	const padding = 0.8 * Math.max(source.maxX - source.minX, source.maxY - source.minY, 120);
	const xAlpha = Float32Array.from({ length: width }, (_, x) => {
		const wx = grid.minX + (x + 0.5) * grid.step / grid.pixelsPerCell;
		return Math.max(0, 1 - Math.max(source.minX - wx, wx - source.maxX, 0) / padding);
	});
	const cellX = new Int32Array(width);
	const fractionX = new Float64Array(width);
	for (let x = 0; x < width; x++) {
		const gx = (x + 0.5) / grid.pixelsPerCell;
		cellX[x] = Math.floor(gx);
		fractionX[x] = gx - cellX[x]!;
	}
	const reuse = previous?.grid.step === grid.step && previous.grid.pixelsPerCell === grid.pixelsPerCell ? previous : undefined;
	const offsetX = reuse ? Math.round((grid.minX - reuse.grid.minX) / grid.step * grid.pixelsPerCell) : 0;
	const offsetY = reuse ? Math.round((grid.minY - reuse.grid.minY) / grid.step * grid.pixelsPerCell) : 0;
	const keepFrom = reuse ? Math.max(0, -offsetX) : 0;
	const keepTo = reuse ? Math.min(width, reuse.width - offsetX) : 0;
	for (let y = 0, p = 0; y < height; y++) {
		const gy = (y + 0.5) / grid.pixelsPerCell;
		const row = Math.floor(gy), fy = gy - row;
		const wy = grid.minY + gy * grid.step;
		const alpha = 255 * Math.max(0, 1 - Math.max(source.minY - wy, wy - source.maxY, 0) / padding);
		const oldRow = y + offsetY;
		const copy = reuse && keepFrom < keepTo && oldRow >= 0 && oldRow < reuse.height ? reuse : undefined;
		for (let x = 0; x < width; x++, p += 4) {
			if (copy && x === keepFrom) {
				const oldStart = (oldRow * copy.width + keepFrom + offsetX) * 4;
				const bytes = (keepTo - keepFrom) * 4;
				pixels.set(copy.pixels.subarray(oldStart, oldStart + bytes), p);
				x = keepTo - 1;
				p += bytes - 4;
				continue;
			}
			const col = cellX[x]!, fx = fractionX[x]!;
			const i = (row + 1) * columns + col + 1;
			const value = 3 * lerp(lerp(values[i]!, values[i + 1]!, fx), lerp(values[i + columns]!, values[i + columns + 1]!, fx), fy);
			const shade = lerp(lerp(shades[i]!, shades[i + 1]!, fx), lerp(shades[i + columns]!, shades[i + columns + 1]!, fx), fy);
			const band = Math.min(2, Math.floor(value));
			const a = inks[band]!, b = inks[band + 1]!;
			pixels[p] = lerp(a[0]!, b[0]!, value - band) + shade;
			pixels[p + 1] = lerp(a[1]!, b[1]!, value - band) + shade;
			pixels[p + 2] = lerp(a[2]!, b[2]!, value - band) + shade;
			pixels[p + 3] = alpha * xAlpha[x]!;
		}
	}
	return { grid, width, height, pixels, ...stitchTerrainContours(field) };
}

export interface TerrainViewport {
	x: number;
	y: number;
	k: number;
	width: number;
	height: number;
	dpr: number;
}

export const MAX_TERRAIN_BITMAP_DIM = 2048;

export function clampTerrainViewport(view: TerrainViewport): TerrainViewport {
	"worklet";
	const width = Number.isFinite(view.width) ? Math.max(1, Math.min(4096, view.width)) : 1;
	const height = Number.isFinite(view.height) ? Math.max(1, Math.min(4096, view.height)) : 1;
	const k = Number.isFinite(view.k) && view.k > 0 ? Math.max(0.005, Math.min(80, view.k)) : 1;
	const dpr = Number.isFinite(view.dpr) && view.dpr > 0 ? Math.max(0.5, Math.min(3, view.dpr)) : 1;
	const x = Number.isFinite(view.x) ? Math.max(-1e7, Math.min(1e7, view.x)) : 0;
	const y = Number.isFinite(view.y) ? Math.max(-1e7, Math.min(1e7, view.y)) : 0;
	return { x, y, k, width, height, dpr };
}

function visibleBounds(raw: TerrainViewport): TerrainBounds {
	"worklet";
	const { x, y, k, width, height } = clampTerrainViewport(raw);
	return { minX: -x / k, minY: -y / k, maxX: (width - x) / k, maxY: (height - y) / k };
}

function terrainDetail(raw: TerrainViewport) {
	"worklet";
	const { k, dpr } = clampTerrainViewport(raw);
	const step = 2 ** Math.round(Math.log2(18 / (k * dpr)));
	return { step, pixelsPerCell: Math.max(1, Math.round(step * k * dpr)) };
}

export function terrainGridForView(raw: TerrainViewport): TerrainGrid {
	"worklet";
	const view = clampTerrainViewport(raw);
	const { minX, minY, maxX, maxY } = visibleBounds(view);
	let { step, pixelsPerCell } = terrainDetail(view);
	const dx = Math.max(step, (maxX - minX) / 5), dy = Math.max(step, (maxY - minY) / 5);
	let gridMinX = Math.floor((minX - dx) / step) * step;
	let gridMinY = Math.floor((minY - dy) / step) * step;
	let gridMaxX = Math.ceil((maxX + dx) / step) * step;
	let gridMaxY = Math.ceil((maxY + dy) / step) * step;
	if (gridMaxX <= gridMinX) gridMaxX = gridMinX + step;
	if (gridMaxY <= gridMinY) gridMaxY = gridMinY + step;
	// Guard offscreen bitmap dimensions so extreme zoom/viewport never exceeds canvas limits.
	let cols = Math.max(1, Math.round((gridMaxX - gridMinX) / step));
	let rows = Math.max(1, Math.round((gridMaxY - gridMinY) / step));
	while (Math.max(cols, rows) * pixelsPerCell > MAX_TERRAIN_BITMAP_DIM && pixelsPerCell > 1) {
		pixelsPerCell = Math.max(1, Math.floor(pixelsPerCell / 2));
	}
	while (Math.max(cols, rows) * pixelsPerCell > MAX_TERRAIN_BITMAP_DIM) {
		step *= 2;
		gridMinX = Math.floor((minX - dx) / step) * step;
		gridMinY = Math.floor((minY - dy) / step) * step;
		gridMaxX = Math.ceil((maxX + dx) / step) * step;
		gridMaxY = Math.ceil((maxY + dy) / step) * step;
		if (gridMaxX <= gridMinX) gridMaxX = gridMinX + step;
		if (gridMaxY <= gridMinY) gridMaxY = gridMinY + step;
		cols = Math.max(1, Math.round((gridMaxX - gridMinX) / step));
		rows = Math.max(1, Math.round((gridMaxY - gridMinY) / step));
	}
	return { step, pixelsPerCell, minX: gridMinX, minY: gridMinY, maxX: gridMaxX, maxY: gridMaxY };
}

export function terrainCovers(grid: TerrainGrid, raw: TerrainViewport): boolean {
	"worklet";
	const view = clampTerrainViewport(raw);
	const bounds = visibleBounds(view);
	const expected = terrainGridForView(view);
	return grid.step === expected.step && grid.pixelsPerCell === expected.pixelsPerCell &&
		grid.minX <= bounds.minX && grid.minY <= bounds.minY && grid.maxX >= bounds.maxX && grid.maxY >= bounds.maxY;
}

export function terrainIntersects(grid: TerrainGrid, raw: TerrainViewport): boolean {
	"worklet";
	const bounds = visibleBounds(raw);
	return Number.isFinite(grid.minX) && Number.isFinite(grid.maxX) && Number.isFinite(grid.minY) && Number.isFinite(grid.maxY) &&
		grid.maxX > bounds.minX && grid.minX < bounds.maxX && grid.maxY > bounds.minY && grid.minY < bounds.maxY;
}

/** Smooth turns through edge intersections. The working viewport sits inside
 *  the padded grid, so path endpoints remain beyond the visible area. */
export function traceTerrainPath(coords: Float64Array, path: {
	moveTo(x: number, y: number): void;
	lineTo(x: number, y: number): void;
	quadraticCurveTo(x1: number, y1: number, x: number, y: number): void;
	closePath(): void;
}) {
	for (let start = 0; start < coords.length;) {
		let end = start;
		while (!Number.isNaN(coords[end]!)) end += 2;
		const last = end - 2;
		const isClosed = last > start && coords[start] === coords[last] && coords[start + 1] === coords[last + 1];
		const firstSegment = isClosed ? last - 2 : start;
		const midpoint = (a: number, b: number, axis: number) => (coords[a + axis]! + coords[b + axis]!) / 2;
		path.moveTo(isClosed ? midpoint(firstSegment, start, 0) : coords[start]!, isClosed ? midpoint(firstSegment, start, 1) : coords[start + 1]!);
		for (let pos = isClosed ? start : start + 2; pos < last; pos += 2) {
			path.quadraticCurveTo(coords[pos]!, coords[pos + 1]!, midpoint(pos, pos + 2, 0), midpoint(pos, pos + 2, 1));
		}
		if (isClosed) path.closePath();
		else path.lineTo(coords[last]!, coords[last + 1]!);
		start = end + 2;
	}
}

/** Raw samples are x, y, retrievability, due, and struggling. When recall is
 *  unknown the caller supplies a neutral value, so an unstudied area stays neutral. */
export function memoryWeaknessPoints(memory: Float64Array) {
	"worklet";
	const points = new Float64Array(memory.length / 5 * 3);
	for (let i = 0, p = 0; i < memory.length; i += 5) {
		points[p++] = memory[i]!;
		points[p++] = memory[i + 1]!;
		points[p++] = graphMemoryWeakness(memory[i + 2]!, memory[i + 3]!, memory[i + 4]!);
	}
	return points;
}

export function memoryWeaknessSampler(memory: Float64Array) {
	return createTerrainSampler(memoryWeaknessPoints(memory));
}

/** Tint using the same bilinear grid as elevation. Contour coordinates and
 *  hillshade still come from elevation, even at maximum weakness. */
export function tintMemoryWeakness(patch: TerrainPatch, field: TerrainField<Float32Array>, dark: boolean): void {
	"worklet";
	const { pixels, width, height, grid: { pixelsPerCell } } = patch;
	const { values, columns } = field;
	const red = dark ? 181 : 182, green = dark ? 72 : 66, blue = dark ? 78 : 87;
	for (let y = 0, p = 0; y < height; y++) {
		const gy = (y + 0.5) / pixelsPerCell;
		const row = Math.floor(gy), fy = gy - row;
		for (let x = 0; x < width; x++, p += 4) {
			const gx = (x + 0.5) / pixelsPerCell;
			const col = Math.floor(gx), fx = gx - col;
			const i = (row + 1) * columns + col + 1;
			const top = values[i]! * (1 - fx) + values[i + 1]! * fx;
			const bottom = values[i + columns]! * (1 - fx) + values[i + columns + 1]! * fx;
			const tint = 0.76 * (top * (1 - fy) + bottom * fy);
			pixels[p] = pixels[p]! + (red - pixels[p]!) * tint;
			pixels[p + 1] = pixels[p + 1]! + (green - pixels[p + 1]!) * tint;
			pixels[p + 2] = pixels[p + 2]! + (blue - pixels[p + 2]!) * tint;
		}
	}
}

export function graphMemoryWeakness(recall: number, due: number, struggling: number) {
	"worklet";
	return 0.55 * (1 - Math.max(0, Math.min(1, recall))) + 0.30 * due + 0.15 * struggling;
}

/** Shared work queue state, used by the browser worker and the native worklet. */
export function createTerrainPatchBuilder(points: Float64Array, dark: boolean, weaknessPoints?: Float64Array, retainPixels = true) {
	"worklet";
	const sampler = createTerrainSampler(points);
	const weakness = weaknessPoints?.length ? createTerrainSampler(weaknessPoints) : undefined;
	let previous: TerrainField<Float32Array> | undefined;
	let previousWeakness: TerrainField<Float32Array> | undefined;
	let previousPatch: TerrainPatch | undefined;
	let step = 0;
	return (grid: TerrainGrid) => {
		const field = sampleTerrainGrid(sampler, grid, step === grid.step ? previous : undefined);
		previous = field;
		const patch = paintTerrainGrid(field, grid, sampler.bounds, dark, previousPatch);
		if (weakness) {
			previousWeakness = sampleTerrainGrid(weakness, grid, step === grid.step ? previousWeakness : undefined);
			tintMemoryWeakness(patch, previousWeakness, dark);
		} else if (retainPixels) {
			previousPatch = patch;
		}
		step = grid.step;
		return patch;
	};
}
