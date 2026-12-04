import { computeIndirectGlow, FIRE_ROUTE_CREDIT } from "./graph-learning.ts";
import { date_diff, default_w, forgetting_curve } from "ts-fsrs";
import type { ChatRecord, GraphChain, GraphNode, GraphSnapshot } from "./contracts.ts";
import type { LanguageContext } from "./contracts/language.ts";
import type { LhMessage } from "./native-messages.ts";
import { hasRecordedReviewTimestamp, type GraphHistoryPayload } from "./graph-history.ts";
import {
	reconstructGraphAtTime,
	type EpistemicRecord,
	type GraphMutationRecord,
} from "./graph-mutations.ts";
import {
	checkReviewEventsOf,
	isTaughtNode,
	reviewEventsOf,
	reviewSnapshotFromEvents,
	REVIEW_DEFAULTS,
	type ReviewEvent,
	type ReviewItem,
} from "./review.ts";
import { inferenceDepths } from "./layout.ts";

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

export interface TerrainSession {
	createdAt: string;
	kind?: string;
	language?: LanguageContext;
}

/** Only graded evidence and session metadata cross the graph API; never transcript content. */
export interface TerrainHistory {
	events: ReviewEvent[];
	sessions: Record<string, TerrainSession>;
}

export type TerrainHistoryChat = Pick<ChatRecord, "id" | "createdAt" | "kind" | "language"> & {
	messages: readonly LhMessage[];
};

export type TerrainGraphSnapshot = GraphSnapshot & {
	terrain: TerrainHistory;
	timeline?: GraphHistoryPayload;
	mutations?: GraphMutationRecord[];
	epistemic?: Record<string, EpistemicRecord>;
};
export type TerrainMemoryBand = "unpracticed" | "forgotten" | "due" | "stable" | "fading";

/** Tarjan SCC contraction followed by longest paths on the resulting DAG. */
export function computeElevations(
	nodes: readonly { id: string }[],
	chains: readonly Pick<GraphChain, "premises" | "conclusion">[],
): Map<string, TerrainElevation> {
	const levels = inferenceDepths(nodes, chains.flatMap(({ premises, conclusion }) =>
		premises.map((from) => ({ from, to: conclusion }))));
	let maximum = 0;
	for (const level of levels.values()) maximum = Math.max(maximum, level);
	return new Map(nodes.map(({ id }) => {
		const level = levels.get(id)!;
		return [id, { level, elevation: maximum === 0 ? 0 : level / maximum }];
	}));
}

/** Inverse-distance-squared interpolation; a sample at a node has that node's exact height. */
export function sampleTerrainField(
	points: readonly TerrainPoint[],
	bounds: TerrainBounds,
	columns: number,
	rows: number,
): TerrainField {
	function sample(x: number, y: number): number {
		let weighted = 0;
		let weights = 0;
		for (const point of points) {
			const distanceSquared = (x - point.x) ** 2 + (y - point.y) ** 2;
			if (distanceSquared === 0) return point.elevation;
			const weight = 1 / distanceSquared;
			weighted += point.elevation * weight;
			weights += weight;
		}
		return points.length === 0 ? 0 : weighted / weights;
	}
	const values: number[] = [];
	for (let row = 0; row < rows; row++) {
		const y = bounds.minY + (bounds.maxY - bounds.minY) * row / (rows - 1);
		for (let column = 0; column < columns; column++) {
			const x = bounds.minX + (bounds.maxX - bounds.minX) * column / (columns - 1);
			values.push(sample(x, y));
		}
	}
	return { columns, rows, values, bounds };
}

/** Linear edge crossings; the bilinear asymptotic decider resolves saddle cells. */
export function marchingSquares(field: TerrainField<ArrayLike<number>>, levels: readonly number[]): TerrainContour[] {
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
	const root = bin(Array.from({ length: points.length / 3 }, (_, i) => i * 3));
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
	const { step } = grid;
	const columns = Math.round((grid.maxX - grid.minX) / step) + 3;
	const rows = Math.round((grid.maxY - grid.minY) / step) + 3;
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

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function paintTerrainGrid(field: TerrainField<Float32Array>, grid: TerrainGrid, source: TerrainBounds, dark: boolean): TerrainPatch {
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
	for (let y = 0, p = 0; y < height; y++) {
		const gy = (y + 0.5) / grid.pixelsPerCell;
		const row = Math.floor(gy), fy = gy - row;
		const wy = grid.minY + gy * grid.step;
		const alpha = 255 * Math.max(0, 1 - Math.max(source.minY - wy, wy - source.maxY, 0) / padding);
		for (let x = 0; x < width; x++, p += 4) {
			const gx = (x + 0.5) / grid.pixelsPerCell;
			const col = Math.floor(gx), fx = gx - col;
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

export function filterGraphAtTime(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
	at: number,
	mutations?: readonly GraphMutationRecord[],
): { nodes: GraphNode[]; chains: GraphChain[] } {
	if (mutations !== undefined && mutations.length > 0) {
		return reconstructGraphAtTime(nodes, chains, mutations, at);
	}
	const visibleNodes = nodes.filter((node) => Date.parse(node.createdAt) <= at);
	const ids = new Set(visibleNodes.map((node) => node.id));
	return {
		nodes: visibleNodes,
		chains: chains.filter((chain) => Date.parse(chain.createdAt) <= at
			&& ids.has(chain.conclusion) && chain.premises.every((id) => ids.has(id))),
	};
}

/** Shared display edges for a time-filtered chain set, used by both Canvas and WebGL. */
export function terrainViewEdges(chains: readonly Pick<GraphChain, "id" | "premises" | "conclusion">[]): Array<{ from: string; to: string }> {
	return chains.flatMap((chain) => chain.premises.length === 1
		? [{ from: chain.premises[0]!, to: chain.conclusion }]
		: [...chain.premises.map((from) => ({ from, to: chain.id })), { from: chain.id, to: chain.conclusion }]);
}

export function memoryBand(item: Pick<ReviewItem, "reps" | "state" | "due" | "retrievability"> | undefined, at: number): TerrainMemoryBand {
	if (item === undefined || item.reps === 0) return "unpracticed";
	const due = Date.parse(item.due) <= at;
	const recall = item.retrievability ?? 0;
	if (item.state === "relearning" || (due && recall < 0.5)) return "forgotten";
	if (due) return "due";
	return recall >= 0.9 ? "stable" : "fading";
}

export type NodeLearnStage = "fog" | "frontier" | "seen" | "lit";

export interface NodeLearnState {
	stage: NodeLearnStage;
	brightness: number;
	dueRing: boolean;
	struggling: boolean;
	masteredGold: boolean;
	indirectGlow?: number;
}

export type NodeLearnMemory = Pick<ReviewItem, "reps" | "due" | "retrievability" | "state" | "routing" | "stability" | "lastReview"> & { verified?: false; lastAnswerCorrect?: boolean };

/** Advance a live overview between fetches using the same FSRS curve as memoryAtTime. */
export function liveRetrievability(item: NodeLearnMemory, at: number): number | undefined {
	if (!item.lastReview || item.state === "new") return item.retrievability;
	const days = Math.max(date_diff(new Date(at), new Date(item.lastReview), "days"), 0);
	return forgetting_curve(default_w, days, +item.stability.toFixed(8));
}

/** Resolve teaching provenance against actual source sessions at the cursor. */
export function taughtNodeIds(
	nodes: readonly Pick<GraphNode, "id" | "provenance">[],
	sessions: TerrainHistory["sessions"],
	at: number,
): Set<string> {
	const teachingSessions = new Set(Object.entries(sessions)
		.filter(([, session]) => session.kind !== "practice" && Date.parse(session.createdAt) <= at)
		.map(([id]) => id));
	return new Set(nodes.filter((node) => isTaughtNode(node) &&
		node.provenance.some(({ chatId }) => teachingSessions.has(chatId))).map(({ id }) => id));
}

/** Nodes, chains, memories and teaching evidence are snapshots at the selected instant. */
export function computeNodeLearnStates(
	nodes: readonly Pick<GraphNode, "id">[],
	chains: readonly Pick<GraphChain, "premises" | "conclusion">[],
	memories: ReadonlyMap<string, NodeLearnMemory>,
	taughtSet: ReadonlySet<string>,
	at: number,
): Map<string, NodeLearnState> {
	const lit = new Set(nodes.filter(({ id }) => (memories.get(id)?.reps ?? 0) > 0 && memories.get(id)?.verified !== false).map(({ id }) => id));
	const direct = new Map<string, number>();
	for (const id of lit) {
		const item = memories.get(id)!;
		if (item.lastAnswerCorrect && item.state !== "relearning" && item.routing !== "teaching") {
			direct.set(id, item.retrievability ?? 0);
		}
	}
	const inherited = computeIndirectGlow(nodes, chains, direct);
	const conclusions = new Set<string>();
	const ready = new Set<string>();
	for (const { premises, conclusion } of chains) {
		conclusions.add(conclusion);
		if (premises.every((id) => lit.has(id) || (inherited.get(id) ?? 0) >= FIRE_ROUTE_CREDIT)) ready.add(conclusion);
	}

	const states = new Map<string, NodeLearnState>();
	for (const { id } of nodes) {
		const item = memories.get(id);
		const indirectGlow = inherited.get(id);
		const inferred = indirectGlow === undefined ? {} : { indirectGlow };
		if (item && lit.has(id)) {
			const recall = item.retrievability ?? 0.5;
			const brightness = Math.max(0.35, Math.min(1, 0.35 + 0.65 * recall));
			const dueRing = Date.parse(item.due) <= at || recall < 0.85;
			const struggling = item.state === "relearning" || item.routing === "teaching";
			states.set(id, { stage: "lit", brightness, dueRing, struggling, ...inferred,
				masteredGold: !dueRing && !struggling && item.stability >= 30 });
		} else {
			const stage = taughtSet.has(id) ? "seen" : !conclusions.has(id) || ready.has(id) ? "frontier" : "fog";
			const brightness = stage === "seen" ? 0.55 : stage === "frontier" ? 0.35 : 0.18;
			states.set(id, { stage, brightness: Math.max(brightness, indirectGlow ?? 0), ...inferred, dueRing: !!item && item.reps > 0 && Date.parse(item.due) <= at,
				struggling: item?.state === "relearning" || item?.routing === "teaching", masteredGold: false });
		}
	}
	return states;
}

export function createTerrainHistory(chats: readonly TerrainHistoryChat[], nodes: readonly GraphNode[] = []): TerrainHistory {
	const sessions: TerrainHistory["sessions"] = {};
	const events: ReviewEvent[] = [];
	for (const chat of chats) {
		sessions[chat.id] = {
			createdAt: chat.createdAt,
			...(chat.kind === undefined ? {} : { kind: chat.kind }),
			...(chat.language === undefined ? {} : { language: chat.language }),
		};
		// Metadata-only session adapters carry no graded evidence.
		const messages = Array.isArray(chat.messages) ? chat.messages : [];
		const graded = chat.kind === "practice"
			? reviewEventsOf(chat.id, messages) : checkReviewEventsOf({ ...chat, messages }, nodes);
		events.push(...graded.filter((event) => hasRecordedReviewTimestamp(event, messages)));
	}
	return { events, sessions };
}

/** FSRS at the requested instant, with future sessions, introductions, and encounters excluded. */
export function memoryAtTime(
	nodes: readonly GraphNode[],
	history: TerrainHistory,
	at: number,
	includeLearningEvidence = false,
): Map<string, ReviewItem & { verified?: false; lastAnswerCorrect?: boolean }> {
	const sessions = Object.entries(history.sessions).filter(([, session]) => Date.parse(session.createdAt) <= at);
	const sessionIds = new Set(sessions.map(([id]) => id));
	const events = history.events.filter((event) => Number.isFinite(event.at) && event.at <= at && (event.source === "graph-quiz" || sessionIds.has(event.chatId)));
	const chats = sessions.map(([id, session]) => ({ id, ...session }));
	const teachStarts = new Map(sessions
		.filter(([, session]) => session.kind !== "practice")
		.map(([id, session]) => [id, Date.parse(session.createdAt)]));
	const visible = nodes.filter((node) => Date.parse(node.createdAt) <= at).map((node) => ({
		...node,
		provenance: node.provenance.filter(({ chatId }) => {
			const session = history.sessions[chatId];
			return session === undefined || Date.parse(session.createdAt) <= at;
		}),
	}));
	const lastEvents = new Map([...events].sort((a, b) => a.at - b.at).map((event) => [event.nodeId, event]));
	const snapshot = reviewSnapshotFromEvents(visible, chats, events, at, REVIEW_DEFAULTS, teachStarts);
	const verified = new Set(events.filter((event) => event.source !== "graph-quiz" || event.correct).map(({ nodeId }) => nodeId));
	return new Map(snapshot.scheduled.map((item) => {
		if (!item.reps) return [item.id, item];
		const latest = lastEvents.get(item.id);
		return [item.id, { ...item, lastChannel: latest?.channel,
			...(includeLearningEvidence && latest?.correct === true && latest.grade >= 3 && !latest.rung && { lastAnswerCorrect: true }),
			...(verified.has(item.id) ? {} : { verified: false as const }),
		}];
	}));
}
