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
	reviewEventsOf,
	reviewSnapshotFromEvents,
	REVIEW_DEFAULTS,
	type ReviewEvent,
	type ReviewItem,
} from "./review.ts";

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
export interface TerrainField {
	columns: number;
	rows: number;
	values: number[];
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
	const successors = new Map(nodes.map(({ id }) => [id, new Set<string>()]));
	for (const chain of chains) {
		for (const premise of chain.premises) successors.get(premise)!.add(chain.conclusion);
	}
	const indices = new Map<string, number>();
	const lows = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const componentOf = new Map<string, number>();
	let componentCount = 0;
	function visit(id: string): void {
		const index = indices.size;
		indices.set(id, index);
		lows.set(id, index);
		stack.push(id);
		onStack.add(id);
		for (const next of successors.get(id)!) {
			if (!indices.has(next)) {
				visit(next);
				lows.set(id, Math.min(lows.get(id)!, lows.get(next)!));
			} else if (onStack.has(next)) {
				lows.set(id, Math.min(lows.get(id)!, indices.get(next)!));
			}
		}
		if (lows.get(id) === index) {
			let member: string;
			do {
				member = stack.pop()!;
				onStack.delete(member);
				componentOf.set(member, componentCount);
			} while (member !== id);
			componentCount++;
		}
	}
	for (const { id } of nodes) if (!indices.has(id)) visit(id);

	const parents = Array.from({ length: componentCount }, () => new Set<number>());
	for (const [from, targets] of successors) {
		for (const to of targets) {
			const parent = componentOf.get(from)!;
			const child = componentOf.get(to)!;
			if (parent !== child) parents[child]!.add(parent);
		}
	}
	const levels = new Map<number, number>();
	function levelOf(component: number): number {
		const known = levels.get(component);
		if (known !== undefined) return known;
		let level = 0;
		for (const parent of parents[component]!) level = Math.max(level, levelOf(parent) + 1);
		levels.set(component, level);
		return level;
	}
	for (let component = 0; component < componentCount; component++) levelOf(component);
	const maximum = Math.max(0, ...levels.values());
	return new Map(nodes.map(({ id }) => {
		const level = levels.get(componentOf.get(id)!)!;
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
export function marchingSquares(field: TerrainField, levels: readonly number[]): TerrainContour[] {
	const { columns, rows, values, bounds } = field;
	const dx = (bounds.maxX - bounds.minX) / (columns - 1);
	const dy = (bounds.maxY - bounds.minY) / (rows - 1);
	const contours: TerrainContour[] = [];
	for (const level of levels) {
		for (let row = 0; row < rows - 1; row++) {
			for (let column = 0; column < columns - 1; column++) {
				const topLeft = row * columns + column;
				const heights = [values[topLeft]!, values[topLeft + 1]!, values[topLeft + columns + 1]!, values[topLeft + columns]!];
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

export function memoryBand(item: ReviewItem | undefined, at: number): TerrainMemoryBand {
	if (item === undefined || item.reps === 0) return "unpracticed";
	if (item.lapses > 0) return "forgotten";
	if (Date.parse(item.due) <= at) return "due";
	return item.retrievability! >= 0.9 ? "stable" : "fading";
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
): Map<string, ReviewItem> {
	const sessions = Object.entries(history.sessions).filter(([, session]) => Date.parse(session.createdAt) <= at);
	const sessionIds = new Set(sessions.map(([id]) => id));
	const events = history.events.filter((event) => Number.isFinite(event.at) && event.at <= at && sessionIds.has(event.chatId));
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
	const lastChannels = new Map([...events].sort((a, b) => a.at - b.at).map((event) => [event.nodeId, event.channel]));
	const snapshot = reviewSnapshotFromEvents(visible, chats, events, at, REVIEW_DEFAULTS, teachStarts);
	return new Map(snapshot.scheduled.map((item) => [item.id, item.reps > 0
		? { ...item, lastChannel: lastChannels.get(item.id) } : item]));
}
