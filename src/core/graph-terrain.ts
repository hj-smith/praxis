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
	type ReviewSettings,
} from "./review.ts";
import { graphElevations, type TerrainBounds, type TerrainElevation, type TerrainField, type TerrainPoint } from "./graph-terrain-kernel.ts";

export {
	createTerrainSampler, marchingSquares, paintTerrainGrid, sampleTerrainGrid, stitchTerrainContours,
	type TerrainBounds, type TerrainContour, type TerrainElevation, type TerrainField, type TerrainGrid,
	type TerrainPatch, type TerrainPoint, type TerrainSampler,
} from "./graph-terrain-kernel.ts";

export interface TerrainSession {
	createdAt: string;
	kind?: string;
	language?: LanguageContext;
}

/** Only graded evidence and session metadata cross the graph API; never transcript content. */
export interface TerrainHistory {
	events: ReviewEvent[];
	sessions: Record<string, TerrainSession>;
	schedule?: Pick<ReviewSettings, "requestRetention" | "weights">;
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
	return graphElevations(nodes, chains.flatMap(({ premises, conclusion }) =>
		premises.map((from) => ({ from, to: conclusion }))));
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
	/** 0–1: current recall of a node with graded answers; 0 until there is answer evidence. */
	mastery: number;
	indirectGlow?: number;
}

export type NodeLearnMemory = Pick<ReviewItem, "reps" | "due" | "retrievability" | "state" | "routing" | "stability" | "lastReview"> & { verified?: false; lastAnswerCorrect?: boolean };

/** Advance a live overview between fetches using the same FSRS curve as memoryAtTime. */
export function liveRetrievability(item: NodeLearnMemory, at: number, weights = default_w): number | undefined {
	if (!item.lastReview || item.state === "new") return item.retrievability;
	const days = Math.max(date_diff(new Date(at), new Date(item.lastReview), "days"), 0);
	return forgetting_curve(weights, days, +item.stability.toFixed(8));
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
				masteredGold: !dueRing && !struggling && item.stability >= 30,
				// FSRS restarts recall near 1 right after any review, so a wrong last answer counts as not mastered.
				mastery: struggling || item.lastAnswerCorrect === false ? 0 : item.retrievability ?? 0 });
		} else {
			const stage = taughtSet.has(id) ? "seen" : !conclusions.has(id) || ready.has(id) ? "frontier" : "fog";
			const brightness = stage === "seen" ? 0.55 : stage === "frontier" ? 0.35 : 0.18;
			states.set(id, { stage, brightness: Math.max(brightness, indirectGlow ?? 0), ...inferred, dueRing: !!item && item.reps > 0 && Date.parse(item.due) <= at,
				struggling: item?.state === "relearning" || item?.routing === "teaching", masteredGold: false, mastery: 0 });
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
	const events = history.events.filter((event) => Number.isFinite(event.at) && event.at <= at && (event.source === "graph-quiz" || event.source === "xueban" || sessionIds.has(event.chatId)));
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
	const snapshot = reviewSnapshotFromEvents(visible, chats, events, at, { ...REVIEW_DEFAULTS, ...history.schedule }, teachStarts);
	const verified = new Set(events.filter((event) => event.source !== "graph-quiz" || event.correct).map(({ nodeId }) => nodeId));
	return new Map(snapshot.scheduled.map((item) => {
		if (!item.reps) return [item.id, item];
		const latest = lastEvents.get(item.id);
		return [item.id, { ...item, lastChannel: latest?.channel,
			...(includeLearningEvidence && latest?.correct !== undefined && { lastAnswerCorrect: latest.correct && latest.grade >= 3 && (!latest.rung || latest.rung === "R0") }),
			...(verified.has(item.id) ? {} : { verified: false as const }),
		}];
	}));
}
