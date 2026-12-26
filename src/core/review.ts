/**
 * SPACED REVIEW (fork feature, 2026-11-09): FSRS scheduling over the
 * knowledge graph's propositions.
 *
 * Desktop evidence derives from graph/transcripts; app callers merge the
 * companion event ledger before replay. Saved profile settings select FSRS parameters.
 *
 *   - the graph's nodes — a proposition ENTERS the queue when it was born
 *     from a teaching session (any provenance point that is not an
 *     imported-notes source "src_…"); its first review falls due one day
 *     after `createdAt`;
 *   - practice transcripts — every clean `conclude` whose pose carried
 *     `target` ids is one review of each target, graded from the outcome
 *     and the hint rung it needed (gradeForConclude);
 *   - answered teaching checks with one unambiguous proposition anchor.
 *
 * Replaying the review events through FSRS gives each proposition its
 * stability, difficulty and next due time. Deleting a practice session
 * therefore also removes its reviews — the record stays the only truth.
 *
 * Pure: callers pass nodes + chats in; no store, clock or fs access.
 */

import { createEmptyCard, fsrs, generatorParameters, State, type Card, type Grade } from "ts-fsrs";
import type { GraphChain, GraphNode } from "./contracts/graph.ts";
import { graphAliases } from "./graph-refactor.ts";
import type { LanguageContext, SceneLine, SceneSpec } from "./contracts/language.ts";
import type { QuestionAnswerData } from "./question-core.ts";
import {
	cleanToolCallIds,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	sourceLessonContext,
	type LhMessage,
} from "./native-messages.ts";

// ─── defaults (one place; adjustable) ────────────────────────────────────────

export const REVIEW_DEFAULTS = {
	/** Target probability of recall at the due moment. */
	requestRetention: 0.9,
	/** New propositions released into the queue per local day. */
	newPerDay: 20,
	/** Propositions handed to one review practice session. */
	perSession: 8,
	/** Delay before a freshly taught proposition's first review. */
	firstReviewDelayMs: 24 * 60 * 60 * 1000,
} as const;

export type ReviewSettings = {
	weights?: number[];
	requestRetention: number;
	newPerDay: number;
	perSession: number;
	firstReviewDelayMs: number;
	/** Optional personalized CMRR values. Missing values use the tier defaults. */
	recommendedRetention?: { hub: number; standard: number; cmrr?: number };
};

// ─── grading ─────────────────────────────────────────────────────────────────

/** 1 again · 2 hard · 3 good · 4 easy (FSRS ratings). */
export type ReviewGrade = 1 | 2 | 3 | 4;
export type ReviewMissClass = "cue" | "discrimination" | "execution" | "careless" | "structural";

/** Confidence calibrates retrieval; slips are evidence of execution, not forgetting. */
export function calibratedReviewGrade(
	grade: ReviewGrade, correct: boolean, confidence?: number, missClass?: ReviewMissClass | null,
): ReviewGrade {
	if (!correct && confidence !== undefined && confidence >= 70) return 1;
	if (missClass === "careless" || missClass === "execution") return 2;
	if (correct && confidence !== undefined && confidence <= 30) return 2;
	return grade;
}

/** The conclude → FSRS rating map:
 *  - solved with no hint (rung null or R0)           → good
 *  - solved with a light hint (R1–R2)                → hard
 *  - solved only with heavy hints (R3–R5)            → again
 *  - movedOn / surrendered                           → again
 *  - dismissed (the learner skipped; synthesized)    → no review */
export function gradeForConclude(outcome: unknown, rung: unknown): ReviewGrade | null {
	if (outcome === "solved") {
		if (rung === "R1" || rung === "R2") return 2;
		if (rung === "R3" || rung === "R4" || rung === "R5") return 1;
		return 3;
	}
	if (outcome === "solvedWithHints") {
		if (rung === "R3" || rung === "R4" || rung === "R5") return 1;
		return 2;
	}
	if (outcome === "movedOn" || outcome === "surrendered") return 1;
	return null;
}

/** One graded encounter of one proposition. */
export interface ReviewEvent {
	missClass?: ReviewMissClass | null;
	rung?: string | null;
	confidence?: number;
	correct?: boolean;
	confusionPair?: [string, string];
	questionType?: string;
	source?: "practice" | "check" | "probe" | "xueban" | "graph-quiz";
	client?: "web" | "mobile";
	channel?: "spoken" | "heard" | "typed";
	/** User-only answer time, excluding model and network waiting. */
	latencySeconds?: number;
	/** A conservative FIRe credit generated from a directly invoked premise. */
	implicit?: boolean;
	nodeId: string;
	/** Epoch ms of the concluding assistant message. */
	at: number;
	grade: ReviewGrade;
	chatId: string;
	concludeCallId: string;
}

/** Every review event in one practice transcript, in transcript order.
 *  One forward walk: a clean `problem` block becomes the current pose, a
 *  clean `conclude` grades that pose's targets and clears it — so a
 *  conclude → problem pair inside one reply grades the EARLIER problem. */
export function reviewEventsOf(chatId: string, messages: readonly LhMessage[]): ReviewEvent[] {
	const clean = cleanToolCallIds(messages);
	const events: ReviewEvent[] = [];
	type Pose = { target?: string[]; mode?: string; statement?: string; scene?: SceneSpec; confidence?: number };
	let pose: Pose | null = null;
	let problemCallId: string | null = null;
	let channel: ReviewEvent["channel"];
	let targetChannels = new Map<string, ReviewEvent["channel"]>();
	for (const m of messages) {
		if (m.role === "custom" && m.customType === "scene-line") {
			const line = m.details as SceneLine;
			if (line.problemCallId === problemCallId && line.role === "learner") {
				channel = line.via === "speech" ? "spoken" : "typed";
				const beat = pose!.scene!.beats.find((b) => b.id === line.beat)!;
				for (const id of beat.target ?? pose!.target ?? []) targetChannels.set(id, channel);
			}
			continue;
		}
		const role = (m as { role?: string }).role;
		if (role === "custom" && (m as { customType?: string }).customType === "problem-dismissed") {
			pose = null;
			continue;
		}
		if (role !== "assistant") continue;
		const assistant = m as LhMessage & { content: unknown[]; timestamp?: number };
		if (!Array.isArray(assistant.content)) continue;
		for (const block of assistant.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
			if (block.type !== "toolCall" || !block.id || !clean.has(block.id)) continue;
			if (block.name === PRACTICE_PROBLEM_TOOL) {
				pose = block.arguments as Pose;
				problemCallId = block.id;
				channel = pose.statement?.includes("```listen") ? "heard" : "typed";
				targetChannels = new Map();
				continue;
			}
			if (block.name !== PRACTICE_CONCLUDE_TOOL) continue;
			const current = pose;
			pose = null;
			const args = block.arguments as {
				outcome: string; rung: string | null; missClass: ReviewMissClass | null; confidence?: number;
			};
			const rawGrade = gradeForConclude(args.outcome, args.rung);
			if (rawGrade === null || !current || current.mode === "worked") continue;
			const correct = args.outcome === "solved" || args.outcome === "solvedWithHints";
			const confidence = args.confidence ?? current.confidence;
			const grade = calibratedReviewGrade(rawGrade, correct, confidence, args.missClass);
			const targets = [...new Set([
				...(current.target ?? []), ...(current.scene?.beats.flatMap((b) => b.target ?? []) ?? []),
			])];
			const confusionPair: [string, string] | undefined = args.missClass === "discrimination" && targets.length === 2
				? [targets[0]!, targets[1]!] : undefined;
			const at = typeof assistant.timestamp === "number" ? assistant.timestamp : 0;
			for (const nodeId of new Set(targets)) {
				events.push({
					nodeId, at, grade, chatId, concludeCallId: block.id, channel: targetChannels.get(nodeId) ?? channel,
					missClass: args.missClass, rung: args.rung, correct, confidence, confusionPair,
					questionType: current.mode, source: "practice",
				});
			}
		}
	}
	return events;
}

// ─── scheduling ──────────────────────────────────────────────────────────────

export type ReviewCardState = "new" | "learning" | "review" | "relearning";

export interface ReviewItem {
	lastMissClass?: ReviewMissClass | null;
	lastConfidence?: number;
	routing?: "recall" | "discrimination" | "execution" | "teaching";
	confusionWith?: string[];
	diagnosticPremises?: string[];
	language?: LanguageContext;
	lastChannel?: ReviewEvent["channel"];
	id: string;
	name: string;
	statement: string;
	state: ReviewCardState;
	/** ISO — when it falls (or fell) due. */
	due: string;
	/** ISO of the last graded review, if any. */
	lastReview?: string;
	reps: number;
	lapses: number;
	/** FSRS stability in days (0 for never reviewed). */
	stability: number;
	/** Probability of recall right now, 0–1 (undefined when never reviewed). */
	retrievability?: number;
	/** Estimated user answer time in seconds for a light-review card. */
	expectedSeconds?: number;
	/** Number of direct downstream conclusions supported by this node. */
	graphCoverage?: number;
	/** True when the node is a high-value graph hub. */
	isHub?: boolean;
	/** Value per expected answer second at the current snapshot. */
	valueDensity?: number;
	/** Target recall probability used by the tiered scheduler. */
	targetRetention?: number;
}

export type DueEntry = { nodeId: string; due: number; doneAt?: number };

export interface ReviewDueBreakdown {
	/** Already-reviewed propositions due right now (`dueReviews.length`). */
	dueReviews: number;
	/** Never-reviewed propositions released in today's new quota (`dueNew.length`). */
	dueNew: number;
	/** Authoritative total due right now (`dueReviews + dueNew`). */
	dueTotal: number;
	/** Never-reviewed propositions waiting beyond today's daily new quota (`newBacklog`). */
	newBacklog: number;
}

export function reviewDueBreakdown(
	snapshot: Pick<ReviewSnapshot, "dueReviews" | "dueNew" | "newBacklog">,
): ReviewDueBreakdown {
	const dueReviews = snapshot.dueReviews.length;
	const dueNew = snapshot.dueNew.length;
	return { dueReviews, dueNew, dueTotal: dueReviews + dueNew, newBacklog: snapshot.newBacklog };
}

export interface OnTimeMetrics {
	on_time: number;
	late: number;
	missed: number;
	pending: number;
	total: number;
	rate: number | null;
}

const SHANGHAI_TZ = "Asia/Shanghai";

function shanghaiDateOf(ms: number): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: SHANGHAI_TZ,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(ms));
}

/** Seven Shanghai calendar days `[startMs, endMs)` ending on `endDate` (default: local day of `nowMs`). */
export function shanghaiWeekWindow(nowMs: number = Date.now(), endDate?: string): {
	startDate: string;
	endDate: string;
	startMs: number;
	endMs: number;
} {
	const resolvedEnd = endDate ?? shanghaiDateOf(nowMs);
	const endStartMs = Date.parse(`${resolvedEnd}T00:00:00+08:00`);
	const startMs = endStartMs - 6 * 86400000;
	const startDate = shanghaiDateOf(startMs);
	const endMs = endStartMs + 86400000;
	return { startDate, endDate: resolvedEnd, startMs, endMs };
}

export function onTimeStats(log: readonly DueEntry[], startMs: number, endMs: number, nowMs: number) {
	let on_time = 0, late = 0, missed = 0, pending = 0;
	for (const entry of log) {
		if (entry.due < startMs || entry.due >= endMs) continue;
		if (entry.doneAt !== undefined) {
			if (entry.doneAt <= entry.due + 86400000) on_time++; else late++;
		} else if (nowMs > entry.due + 86400000) missed++; else pending++;
	}
	const total = on_time + late + missed;
	return { on_time, late, missed, pending, rate: total ? on_time / total : null };
}

/** Single authoritative weekly on-time calculation shared by `/progress` and `/today` weekly review. */
export function weeklyOnTimeMetrics(
	snapshot: Pick<ReviewSnapshot, "dueLog" | "now">,
	nowMs: number = Date.parse(snapshot.now),
	endDate?: string,
): OnTimeMetrics {
	const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
	const { startMs, endMs } = shanghaiWeekWindow(safeNow, endDate);
	const stats = onTimeStats(snapshot.dueLog, startMs, endMs, safeNow);
	return { ...stats, total: stats.on_time + stats.late + stats.missed };
}

export interface ReviewSnapshot {
	dueLog: DueEntry[];
	events: ReviewEvent[];
	needsTeaching: ReviewItem[];
	overconfident: ReviewItem[];
	confusionPairs: Array<{ a: string; b: string; count: number }>;
	groups: Array<{ key: string; language?: LanguageContext; due: number; picks: ReviewItem[] }>;
	now: string;
	/** Propositions due now that have been reviewed before. */
	dueReviews: ReviewItem[];
	/** Never-reviewed propositions released today (capped by newPerDay). */
	dueNew: ReviewItem[];
	/** Never-reviewed propositions past their first-review time but beyond today's cap. */
	newBacklog: number;
	/** The picks for the next review session, review-first then new. */
	sessionPicks: ReviewItem[];
	/** Every scheduled proposition (queue members), soonest due first. */
	scheduled: ReviewItem[];
	stats: {
		onTimeReviews: number;
		scheduledReviews: number;
		dailyNewLimit: number;
		scheduled: number;
		reviewedToday: number;
		newStartedToday: number;
		totalReviews: number;
	};
}

const STATE_NAME: Record<State, ReviewCardState> = {
	[State.New]: "new",
	[State.Learning]: "learning",
	[State.Review]: "review",
	[State.Relearning]: "relearning",
};

/** Does a node belong in the queue: born (at least partly) in a session,
 *  not only in imported notes. */
export function isTaughtNode(node: Pick<GraphNode, "provenance">): boolean {
	return node.provenance.some((p) => !p.chatId.startsWith("src_"));
}

/** Local-midnight bounds of the calendar day containing `ms` (server
 *  timezone; DST days are 23 or 25 hours long). */
function localDayBounds(ms: number): [number, number] {
	const d = new Date(ms);
	d.setHours(0, 0, 0, 0);
	const start = d.getTime();
	d.setDate(d.getDate() + 1);
	return [start, d.getTime()];
}

export interface ReviewChatInput {
	title?: string;
	id: string;
	kind?: string;
	language?: LanguageContext;
	createdAt?: string;
	messages: readonly LhMessage[];
}

/** Plan ids are session-local. A unique anchored proposition is required for a check. */
export function checkReviewEventsOf(chat: ReviewChatInput, nodes: readonly GraphNode[]): ReviewEvent[] {
	const sourceIds = new Set(sourceLessonContext(chat.messages)?.propositions.map(({ id }) => id));
	const clean = cleanToolCallIds(chat.messages);
	const calls = chat.messages.flatMap((message) => message.role === "assistant"
		? message.content.flatMap((block) => block.type === "toolCall" && clean.has(block.id)
			? [{ messageId: message.id, block }] : []) : []);
	const events: ReviewEvent[] = [];
	for (const [index, { messageId, block }] of calls.entries()) {
		if (block.name !== "quiz" && block.name !== "probe") continue;
		const input = block.arguments as { nodeId?: string; sourceNodeId?: string; type?: string; answerType?: string; question?: string };
		if (block.name === "quiz" && (input.type !== "check" || input.nodeId === undefined)) continue;
		const result = chat.messages.find((m) => m.role === "toolResult" && m.toolCallId === block.id);
		if (result?.role !== "toolResult" || result.isError) continue;
		const answer = result.details as QuestionAnswerData | undefined;
		if (answer === undefined || answer.dismissed || answer.correct === undefined) continue;
		const sourceId = block.name === "probe" ? input.sourceNodeId : input.nodeId;
		const sourceNode = sourceId && sourceIds.has(sourceId) ? nodes.find(({ id }) => id === sourceId) : undefined;
		const exact = sourceNode ? [sourceNode] : nodes.filter((node) => node.provenance.some((p) =>
			p.chatId === chat.id && p.messageId === messageId));
		const relatedMessages = new Set(calls.slice(0, index + 1).filter((call) => {
			const args = call.block.arguments as { nodeId?: string };
			return input.nodeId !== undefined && args.nodeId === input.nodeId;
		}).map((call) => call.messageId));
		const candidates = exact.length > 0 ? exact : nodes.filter((node) => node.provenance.some((p) =>
			p.chatId === chat.id && relatedMessages.has(p.messageId)));
		if (candidates.length !== 1) continue;
		const correct = answer.correct && !answer.dontKnow;
		events.push({
			nodeId: candidates[0]!.id, at: result.timestamp, chatId: chat.id, concludeCallId: block.id,
			grade: calibratedReviewGrade(correct ? 3 : 1, correct, answer.confidence),
			correct, confidence: answer.confidence, rung: null,
			channel: answer.spoken ? "spoken" : input.question?.includes("```listen") ? "heard" : "typed",
			questionType: answer.answerType ?? input.answerType ?? "single",
			source: block.name === "probe" ? "probe" : "check",
		});
	}
	return events;
}

export function collectReviewEvents(nodes: readonly GraphNode[], chats: readonly ReviewChatInput[]): ReviewEvent[] {
	const ids = new Set(nodes.map((node) => node.id));
	const aliases = graphAliases(nodes);
	return chats.flatMap((chat) => chat.kind === "practice"
		? reviewEventsOf(chat.id, chat.messages) : checkReviewEventsOf(chat, nodes))
		.map((event) => aliases.has(event.nodeId) ? { ...event, nodeId: aliases.get(event.nodeId)! } : event)
		.filter((event) => ids.has(event.nodeId))
		.sort((a, b) => a.at - b.at);
}

export function isOverconfidentReview(event: ReviewEvent): boolean {
	return event.correct === false && event.confidence !== undefined && event.confidence >= 70;
}

export function reviewRouting(event: ReviewEvent | undefined): ReviewItem["routing"] {
	if (event?.missClass === "structural") return "teaching";
	if (event?.missClass === "discrimination") return "discrimination";
	if (event?.missClass === "careless" || event?.missClass === "execution") return "execution";
	return "recall";
}

export interface LatencyHistoryEntry {
	cardKind?: string;
	latencySeconds: number;
}

const CARD_TIME_PRIORS: Record<string, number> = {
	perturbation: 20,
	boundary: 22,
	spot_error: 18,
	discrimination: 24,
	single_step: 17,
	reverse_mechanism: 28,
	recall_flip: 15,
	recall: 20,
};

function median(values: readonly number[]): number | undefined {
	const finite = values.filter((value) => Number.isFinite(value) && value >= 0).toSorted((a, b) => a - b);
	if (finite.length === 0) return undefined;
	const middle = Math.floor(finite.length / 2);
	return finite.length % 2 === 1 ? finite[middle] : (finite[middle - 1]! + finite[middle]!) / 2;
}

/** Estimate the user-facing answer time from a card-kind prior and prior answers. */
export function estimateExpectedSeconds(
	cardKind: string,
	latencyHistory: readonly (number | LatencyHistoryEntry)[] = [],
): number {
	const prior = CARD_TIME_PRIORS[cardKind] ?? 20;
	const sameKind = latencyHistory.flatMap((entry) => {
		if (typeof entry === "number") return [entry];
		return entry.cardKind === undefined || entry.cardKind === cardKind ? [entry.latencySeconds] : [];
	});
	const observed = median(sameKind);
	if (observed === undefined) return prior;
	return Math.max(15, Math.min(45, observed));
}

/**
 * Calibrate a light-card grade with ARTS-style answer time. The timer belongs
 * to the learner's reading and answer interval, so model waiting never affects
 * this decision. A deliberate low self-rating on a flip card remains intact.
 */
export function artsCalibratedGrade(input: {
	grade: ReviewGrade;
	correct: boolean;
	latencySeconds: number;
	usedHint?: boolean;
	cardKind: string;
}): ReviewGrade {
	if (input.cardKind === "recall_flip" && input.grade < 3) return input.grade;
	if (!input.correct) return 1;
	if (input.usedHint) return Math.min(2, input.grade) as ReviewGrade;
	if (!Number.isFinite(input.latencySeconds)) return input.grade;
	if (input.latencySeconds < 8) return 4;
	if (input.latencySeconds <= 25) return 3;
	if (input.latencySeconds > 35) return 2;
	return input.grade;
}

type ReviewQueueNode = Pick<GraphNode, "id" | "provenance">;
type ReviewQueueChain = Pick<GraphChain, "premises" | "conclusion">;

function directGraphStats(nodes: readonly ReviewQueueNode[], chains: readonly ReviewQueueChain[]) {
	const nodeIds = new Set(nodes.map((node) => node.id));
	const downstream = new Map<string, Set<string>>();
	const upstream = new Map<string, Set<string>>();
	for (const chain of chains) {
		if (!nodeIds.has(chain.conclusion)) continue;
		for (const premise of chain.premises) {
			if (!nodeIds.has(premise) || premise === chain.conclusion) continue;
			const downstreamSet = downstream.get(premise) ?? new Set<string>();
			downstreamSet.add(chain.conclusion);
			downstream.set(premise, downstreamSet);
			const upstreamSet = upstream.get(chain.conclusion) ?? new Set<string>();
			upstreamSet.add(premise);
			upstream.set(chain.conclusion, upstreamSet);
		}
	}
	return { downstream, upstream };
}

/** Select due review cards by value per user second, with source siblings spread out. */
export function selectTimeBudgetedReviewQueue(input: {
	items: readonly ReviewItem[];
	nodes: readonly ReviewQueueNode[];
	chains: readonly ReviewQueueChain[];
	budgetMinutes: number;
	latencyHistory?: readonly (number | LatencyHistoryEntry)[];
}): { picked: ReviewItem[]; deferredCount: number; estimatedTotalSeconds: number } {
	const { downstream, upstream } = directGraphStats(input.nodes, input.chains);
	const itemById = new Map(input.items.map((item) => [item.id, item]));
	const nodeById = new Map(input.nodes.map((node) => [node.id, node]));
	const scored = input.items.map((item, order) => {
		const outDeg = downstream.get(item.id)?.size ?? 0;
		const dueAncestors = [...(upstream.get(item.id) ?? [])]
			.filter((id) => Date.parse(itemById.get(id)?.due ?? "") <= Date.parse(item.due)).length;
		const retrievability = item.retrievability ?? 0;
		const expectedSeconds = item.expectedSeconds ?? estimateExpectedSeconds(item.routing ?? "recall", input.latencyHistory);
		const valueDensity = (1 + Math.log1p(outDeg)) * (1 - retrievability) * (1 + 0.5 * dueAncestors)
			/ Math.max(10, expectedSeconds);
		const sourceKey = nodeById.get(item.id)?.provenance[0]?.chatId ?? "unknown";
		return { item, order, sourceKey, expectedSeconds, valueDensity };
	}).toSorted((a, b) => b.valueDensity - a.valueDensity || Date.parse(a.item.due) - Date.parse(b.item.due) || a.order - b.order);

	const budgetSeconds = Math.max(0, input.budgetMinutes * 60);
	const picked: ReviewItem[] = [];
	let estimatedTotalSeconds = 0;
	let previousSource: string | undefined;
	const remaining = [...scored];
	while (remaining.length > 0) {
		const index = remaining.findIndex((candidate) => candidate.sourceKey !== previousSource);
		const candidate = remaining.splice(index < 0 ? 0 : index, 1)[0]!;
		if (estimatedTotalSeconds + candidate.expectedSeconds <= budgetSeconds) {
			picked.push({ ...candidate.item, expectedSeconds: candidate.expectedSeconds, valueDensity: candidate.valueDensity });
			estimatedTotalSeconds += candidate.expectedSeconds;
			previousSource = candidate.sourceKey;
		}
	}
	return { picked, deferredCount: input.items.length - picked.length, estimatedTotalSeconds };
}

/** Conservative one-hop FIRe credit. Only directly invoked, already-stable premises qualify. */
export function selectConservativeFirePremises(input: {
	nodeId: string;
	invokedPremiseIds: readonly string[];
	chains: readonly ReviewQueueChain[];
	itemsById: ReadonlyMap<string, ReviewItem>;
	correct: boolean;
	usedHint: boolean;
}): string[] {
	if (!input.correct || input.usedHint) return [];
	const direct = new Set(input.chains.filter((chain) => chain.conclusion === input.nodeId).flatMap((chain) => chain.premises));
	return [...new Set(input.invokedPremiseIds)].filter((id) => {
		if (!direct.has(id)) return false;
		const item = input.itemsById.get(id);
		return item !== undefined && item.state === "review"
			&& (item.retrievability ?? 0) >= 0.70;
	}).slice(0, 2);
}

/** When a proposition entered the queue: its birth — or, for one born in
 *  imported notes and taught later, the start of the earliest teaching
 *  session that mentions it (when that session's start is known). */
function introducedAt(node: GraphNode, teachStarts: ReadonlyMap<string, number>, fallbackMs: number): number {
	const created = Date.parse(node.createdAt);
	const born = Number.isFinite(created) ? created : fallbackMs;
	const starts = node.provenance.flatMap((p) => {
		const t = teachStarts.get(p.chatId);
		return t === undefined ? [] : [t];
	});
	return starts.length > 0 ? Math.max(born, Math.min(...starts)) : born;
}

/** Traverse the upstream premise DAG of `nodeId` cycle-safely and return
 *  suspect ancestor IDs (untested, lapsed/relearning/teaching, or `< 0.85`
 *  retrievability) ordered by proximity to the binary-midpoint depth
 *  `Math.max(1, Math.floor(maxDepth / 2))`. */
export function diagnoseBrokenPremiseChain(
	nodeId: string,
	chains: readonly Pick<GraphChain, "id" | "premises" | "conclusion">[],
	scheduledById: ReadonlyMap<string, ReviewItem>,
): string[] {
	if (!nodeId || chains.length === 0) return [];
	const upstreamByConclusion = new Map<string, string[]>();
	for (const chain of chains) {
		if (!chain.conclusion) continue;
		const list = upstreamByConclusion.get(chain.conclusion) ?? [];
		for (const premise of chain.premises) {
			if (premise && premise !== chain.conclusion && !list.includes(premise)) {
				list.push(premise);
			}
		}
		upstreamByConclusion.set(chain.conclusion, list);
	}

	type AncestorEntry = {
		id: string;
		depth: number;
		order: number;
		severity: number;
		retrievability: number;
		suspect: boolean;
	};
	const visited = new Set<string>([nodeId]);
	const queue: Array<{ id: string; depth: number }> = [{ id: nodeId, depth: 0 }];
	const ancestors: AncestorEntry[] = [];
	let order = 0;

	for (let head = 0; head < queue.length; head++) {
		const current = queue[head]!;
		const premises = upstreamByConclusion.get(current.id);
		if (!premises) continue;
		for (const premiseId of premises) {
			if (visited.has(premiseId)) continue;
			visited.add(premiseId);
			const depth = current.depth + 1;
			queue.push({ id: premiseId, depth });
			const item = scheduledById.get(premiseId);
			const untested = item === undefined || item.reps === 0 || item.state === "new" || item.retrievability === undefined;
			const lapsed = item !== undefined && (item.lapses > 0 || item.state === "relearning" || item.routing === "teaching");
			const lowRetrievability = item?.retrievability !== undefined && item.retrievability < 0.85;
			const suspect = untested || lapsed || lowRetrievability;
			const severity = lapsed ? 0 : lowRetrievability ? 1 : untested ? 2 : 3;
			ancestors.push({
				id: premiseId,
				depth,
				order: order++,
				severity,
				retrievability: item?.retrievability ?? 0,
				suspect,
			});
		}
	}

	if (ancestors.length === 0) return [];
	const maxDepth = Math.max(...ancestors.map((a) => a.depth));
	const midpoint = Math.max(1, Math.floor(maxDepth / 2));
	return ancestors
		.filter((a) => a.suspect)
		.sort((a, b) =>
			Math.abs(a.depth - midpoint) - Math.abs(b.depth - midpoint)
			|| a.severity - b.severity
			|| a.retrievability - b.retrievability
			|| a.depth - b.depth
			|| a.order - b.order,
		)
		.map((a) => a.id);
}

export function reviewSnapshot(
	nodes: readonly GraphNode[],
	chats: readonly ReviewChatInput[],
	nowMs: number,
	settings: ReviewSettings = REVIEW_DEFAULTS,
	/** Teaching sessions' start times (chat id → epoch ms), optional. */
	teachStarts: ReadonlyMap<string, number> = new Map(),
	chains?: readonly Pick<GraphChain, "id" | "premises" | "conclusion">[],
): ReviewSnapshot {
	return reviewSnapshotFromEvents(nodes, chats, collectReviewEvents(nodes, chats), nowMs, settings, teachStarts, chains);
}

/** Replay recorded evidence directly: historical views must preserve grades, confidence and error routing. */
export function reviewSnapshotFromEvents(
	nodes: readonly GraphNode[],
	chats: readonly Omit<ReviewChatInput, "messages">[],
	recordedEvents: readonly ReviewEvent[],
	nowMs: number,
	settings: ReviewSettings = REVIEW_DEFAULTS,
	teachStarts: ReadonlyMap<string, number> = new Map(),
	chains?: readonly Pick<GraphChain, "id" | "premises" | "conclusion">[],
): ReviewSnapshot {
	const graphStats = directGraphStats(nodes, chains ?? []);
	const schedulerFor = (targetRetention: number) => fsrs(
		generatorParameters({
			request_retention: targetRetention, enable_fuzz: false, enable_short_term: false,
			...(settings.weights === undefined ? {} : { w: settings.weights }),
		}),
	);
	const chatsById = new Map(chats.map((chat) => [chat.id, chat]));
	const nodeIds = new Set(nodes.map((node) => node.id));
	const events = recordedEvents.filter((event) => nodeIds.has(event.nodeId) && Number.isFinite(event.at) && event.at <= nowMs)
		.toSorted((a, b) => a.at - b.at);
	const eventsByNode = new Map<string, ReviewEvent[]>();
	for (const e of events) {
		const list = eventsByNode.get(e.nodeId) ?? [];
		list.push(e);
		eventsByNode.set(e.nodeId, list);
	}

	const [today, tomorrow] = localDayBounds(nowMs);
	let reviewedToday = 0;
	let newStartedToday = 0;
	const items: ReviewItem[] = [];
	const dueLog: DueEntry[] = [];

	for (const node of nodes) {
		const graphCoverage = graphStats.downstream.get(node.id)?.size ?? 0;
		const isHub = graphCoverage >= 3;
		const tierRetention = isHub
			? settings.recommendedRetention?.hub ?? 0.88
			: settings.recommendedRetention?.standard ?? 0.82;
		// Preserve the old manual requestRetention knob as a smooth offset while
		// making the default tier values exact at the new default setting.
		const targetRetention = settings.requestRetention === REVIEW_DEFAULTS.requestRetention
			? tierRetention
			: Math.max(0.78, Math.min(0.90, tierRetention + settings.requestRetention - REVIEW_DEFAULTS.requestRetention));
		const scheduler = schedulerFor(targetRetention);
		const nodeEvents = eventsByNode.get(node.id) ?? [];
		// A node enters on teaching birth — or on any practice review of it
		// (a practiced imported-notes proposition is evidently being learned).
		if (!isTaughtNode(node) && nodeEvents.length === 0) continue;
		const introducedMs = introducedAt(node, teachStarts, nowMs);

		let card: Card = createEmptyCard(new Date(introducedMs));
		card = { ...card, due: new Date(introducedMs + settings.firstReviewDelayMs) };
		for (const e of nodeEvents) {
			dueLog.push({ nodeId: node.id, due: card.due.getTime(), doneAt: e.at });
			const at = new Date(Math.max(e.at, card.last_review ? card.last_review.getTime() : 0));
			card = scheduler.next(card, at, e.grade as Grade).card;
			if (isOverconfidentReview(e)) {
				card.due = new Date(at.getTime() + (card.due.getTime() - at.getTime()) * 0.5);
			}
			if (e.at >= today && e.at < tomorrow) reviewedToday++;
		}
		if (nodeEvents.length > 0 && nodeEvents[0]!.at >= today && nodeEvents[0]!.at < tomorrow) newStartedToday++;

		if (card.reps > 0) dueLog.push({ nodeId: node.id, due: card.due.getTime() });
		const reviewed = nodeEvents.length > 0;
		const latest = nodeEvents.at(-1);
		const language = node.provenance
			.map((p) => chatsById.get(p.chatId))
			.filter((chat): chat is ReviewChatInput & { language: LanguageContext } => chat?.language !== undefined)
			.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""))[0]?.language;
		items.push({
			lastMissClass: latest?.missClass, lastConfidence: latest?.confidence, routing: reviewRouting(latest),
			confusionWith: latest?.confusionPair === undefined ? [] : latest.confusionPair.filter((id) => id !== node.id),
			...(language === undefined ? {} : { language }),
			...(reviewed ? { lastChannel: nodeEvents[nodeEvents.length - 1]!.channel } : {}),
			id: node.id,
			name: node.name,
			statement: node.statement,
			state: STATE_NAME[card.state],
			due: card.due.toISOString(),
			...(card.last_review ? { lastReview: card.last_review.toISOString() } : {}),
			reps: card.reps,
			lapses: card.lapses,
			stability: reviewed ? card.stability : 0,
			...(reviewed ? { retrievability: scheduler.get_retrievability(card, new Date(nowMs), false) } : {}),
			expectedSeconds: estimateExpectedSeconds(reviewRouting(latest) ?? "recall"),
			graphCoverage,
			isHub,
			targetRetention,
		});
	}
	const itemById = new Map(items.map((item) => [item.id, item]));
	for (const item of items) {
		const dueAncestors = [...(graphStats.upstream.get(item.id) ?? [])]
			.filter((id) => Date.parse(itemById.get(id)?.due ?? "") <= nowMs).length;
		item.valueDensity = (1 + Math.log1p(item.graphCoverage ?? 0)) * (1 - (item.retrievability ?? 0))
			* (1 + 0.5 * dueAncestors) / Math.max(10, item.expectedSeconds ?? 20);
	}

	items.sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
	if (chains !== undefined && chains.length > 0) {
		const scheduledById = new Map(items.map((item) => [item.id, item]));
		for (const item of items) {
			const latest = eventsByNode.get(item.id)?.at(-1);
			const needsDiagnosis = item.lapses > 0
				|| item.state === "relearning"
				|| item.routing === "teaching"
				|| (item.retrievability !== undefined && item.retrievability < 0.85)
				|| (latest !== undefined && (latest.correct === false || latest.grade === 1));
			if (!needsDiagnosis) continue;
			const diagnosticPremises = diagnoseBrokenPremiseChain(item.id, chains, scheduledById);
			if (diagnosticPremises.length > 0) item.diagnosticPremises = diagnosticPremises;
		}
	}
	const needsTeaching = items.filter((item) => item.routing === "teaching");
	const reviewable = items.filter((item) => item.routing !== "teaching");
	const overconfident = items.filter((item) => {
		const latest = eventsByNode.get(item.id)?.at(-1);
		return latest !== undefined && isOverconfidentReview(latest);
	});
	const pairCounts = new Map<string, { a: string; b: string; count: number }>();
	const seenPairCalls = new Set<string>();
	for (const event of events) {
		if (event.confusionPair === undefined) continue;
		const [a, b] = [...event.confusionPair].sort() as [string, string];
		const key = JSON.stringify([a, b]);
		const encounter = JSON.stringify([event.chatId, event.concludeCallId, a, b]);
		if (seenPairCalls.has(encounter)) continue;
		seenPairCalls.add(encounter);
		const previous = pairCounts.get(key);
		pairCounts.set(key, { a, b, count: (previous?.count ?? 0) + 1 });
	}
	const dueReviews = reviewable
		.filter((i) => i.reps > 0 && Date.parse(i.due) <= nowMs)
		.sort((a, b) => (a.retrievability ?? 1) - (b.retrievability ?? 1));
	const newEligible = reviewable
		.filter((i) => i.reps === 0 && Date.parse(i.due) <= nowMs)
		.sort((a, b) => Date.parse(a.due) - Date.parse(b.due));
	const allowance = Math.max(0, settings.newPerDay - newStartedToday);
	const dueNew = newEligible.slice(0, allowance);
	const groups: ReviewSnapshot["groups"] = [{ key: "knowledge", due: 0, picks: [] }];
	for (const item of items) {
		if (item.language === undefined) continue;
		const key = `lang:${item.language.target}`;
		if (!groups.some((group) => group.key === key)) groups.push({ key, language: item.language, due: 0, picks: [] });
	}
	for (const group of groups) {
		const eligible = [...dueReviews, ...dueNew].filter((item) =>
			(item.language === undefined ? "knowledge" : `lang:${item.language.target}`) === group.key);
		group.due = eligible.length;
		for (const item of eligible) {
			if (group.picks.some((pick) => pick.id === item.id)) continue;
			const pair = item.routing === "discrimination"
				? reviewable.filter((candidate) => item.confusionWith?.includes(candidate.id)) : [];
			const additions = [item, ...pair].filter((candidate) => !group.picks.some((pick) => pick.id === candidate.id));
			if (group.picks.length > 0 && group.picks.length + additions.length > settings.perSession) continue;
			group.picks.push(...additions);
			if (group.picks.length >= settings.perSession) break;
		}
	}

	const week = shanghaiWeekWindow(nowMs);
	const weeklyOnTime = onTimeStats(dueLog, week.startMs, week.endMs, nowMs);
	const onTimeReviews = weeklyOnTime.on_time;
	const scheduledReviews = weeklyOnTime.on_time + weeklyOnTime.late + weeklyOnTime.missed;

	return {
		dueLog, events, needsTeaching, overconfident,
		confusionPairs: [...pairCounts.values()].sort((a, b) => b.count - a.count),
		now: new Date(nowMs).toISOString(),
		dueReviews,
		dueNew,
		newBacklog: newEligible.length - dueNew.length,
		groups,
		sessionPicks: groups.find((group) => group.picks.length > 0)?.picks ?? [],
		scheduled: items,
		stats: {
			onTimeReviews, scheduledReviews, dailyNewLimit: settings.newPerDay,
			scheduled: items.length,
			reviewedToday,
			newStartedToday,
			totalReviews: events.length,
		},
	};
}

/** The learner's opening line for a review practice session. */
export function reviewOpeningPrompt(count: number): string {
	return (
		`Spaced review: ${count} proposition${count === 1 ? " is" : "s are"} due. ` +
		"Pose one problem per proposition from the session context (vary the surface; don't name the proposition), " +
		"and tag every problem's target with its id so the result is scheduled. " +
		"Focus on brief conceptual discrimination, condition perturbation, boundary judgment, or subtle error-spotting answerable in 1–2 minutes; " +
		"unless the learner explicitly asks, never ask for full hand-derived long formulas, multi-step analytical derivations, or multi-part comprehensive problems."
	);
}
