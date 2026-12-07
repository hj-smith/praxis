/**
 * Structured lesson memory (L1 state board + L2 immutable per-station summaries).
 * Pure, browser-safe logic shared by the server, agent context builders, compaction,
 * side-chat, and read-only web/mobile views.
 */
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ChatRecord } from "./contracts/chat.ts";
import type {
	LessonAnchor,
	LessonMemory,
	LessonMemoryPatch,
	LessonMemoryView,
	LessonMisconception,
	LessonPendingCheck,
	LessonPromise,
	LessonStationProgress,
	LessonStationSummary,
	MisconceptionStatus,
} from "./contracts/lesson-memory.ts";
import { LESSON_MEMORY_HEADER } from "./contracts/lesson-memory.ts";
import type { PlanNode, PlanTree } from "./contracts/plan.ts";
import { derivePlanStatusesLh, derivedNodeStatus } from "./contracts/plan.ts";
import type { LhMessage } from "./native-messages.ts";
import {
	activeProblemOf,
	pendingPluginQuestionOf,
	questionCallsOf,
	userFacingTextOf,
} from "./native-messages.ts";
import { QUESTION_TOOLS } from "./pending.ts";
import type { QuestionAnswerData } from "./question-core.ts";
import { readPluginQuestionMessageAnnotation } from "./plugin-questions.ts";
import { citationsToReadableText } from "./citations.ts";
import { planTreeToText, serializeForSummary } from "./compaction.ts";

const MAX_MISCONCEPTIONS = 32;
const MAX_PROMISES = 16;
const MAX_ANCHORS = 12;

function normKey(text: string): string {
	return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function clip(text: string, max: number): string {
	const cleaned = text.trim();
	return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

function nextShortId(prefix: string, existing: ReadonlyArray<{ id: string }>): string {
	const used = new Set(existing.map((item) => item.id));
	let n = existing.length + 1;
	while (used.has(`${prefix}${n}`)) n++;
	return `${prefix}${n}`;
}

export function emptyLessonMemory(now = new Date().toISOString()): LessonMemory {
	return {
		version: 1,
		updatedAt: now,
		misconceptions: [],
		openPromises: [],
		sharedAnchors: [],
		stationSummaries: [],
	};
}

function normalizeStatus(status: unknown): MisconceptionStatus {
	if (status === "open" || status === "recheck" || status === "resolved") return status;
	return "open";
}

/** Merge an incremental patch from update_lesson_memory or station freeze into LessonMemory.
 *  Preserves all unresolved (open/recheck) misconceptions and avoids duplicate entries. */
export function applyLessonMemoryPatch(
	current: LessonMemory | undefined,
	patch: LessonMemoryPatch,
	now = new Date().toISOString(),
): LessonMemory {
	const base: LessonMemory = current
		? {
			version: 1,
			updatedAt: current.updatedAt,
			misconceptions: [...current.misconceptions],
			openPromises: [...current.openPromises],
			sharedAnchors: [...current.sharedAnchors],
			stationSummaries: [...current.stationSummaries],
		}
		: emptyLessonMemory(now);

	let changed = false;

	if (Array.isArray(patch.misconceptions)) {
		for (const item of patch.misconceptions) {
			const summary = clip(item.summary ?? "", 260);
			if (!summary) continue;
			const quote = clip(item.learnerQuote ?? "", 320);
			const status = normalizeStatus(item.status);
			const key = normKey(summary);
			const idx = base.misconceptions.findIndex(
				(m) => (item.id && m.id === item.id) || normKey(m.summary) === key,
			);
			if (idx >= 0) {
				const prev = base.misconceptions[idx]!;
				base.misconceptions[idx] = {
					...prev,
					nodeId: item.nodeId?.trim() || prev.nodeId,
					summary,
					learnerQuote: quote || prev.learnerQuote,
					appearedAt: item.appearedAt?.trim() || prev.appearedAt,
					status,
					resolutionNote: item.resolutionNote !== undefined ? clip(item.resolutionNote, 260) : prev.resolutionNote,
					derived: false,
					updatedAt: now,
				};
			} else {
				base.misconceptions.push({
					id: item.id?.trim() || nextShortId("m", base.misconceptions),
					...(item.nodeId?.trim() ? { nodeId: item.nodeId.trim() } : {}),
					summary,
					learnerQuote: quote || summary,
					appearedAt: item.appearedAt?.trim() || now,
					status,
					...(item.resolutionNote?.trim() ? { resolutionNote: clip(item.resolutionNote, 260) } : {}),
					updatedAt: now,
				});
			}
			changed = true;
		}
		// Keep all open/recheck misconceptions; trim oldest resolved entries only if over budget.
		if (base.misconceptions.length > MAX_MISCONCEPTIONS) {
			const active = base.misconceptions.filter((m) => m.status !== "resolved");
			const resolved = base.misconceptions.filter((m) => m.status === "resolved");
			const keepResolved = Math.max(0, MAX_MISCONCEPTIONS - active.length);
			base.misconceptions = [...active, ...resolved.slice(-keepResolved)];
		}
	}

	if (Array.isArray(patch.openPromises)) {
		for (const item of patch.openPromises) {
			const text = clip(item.text ?? "", 240);
			if (!text) continue;
			const status = item.status === "fulfilled" ? "fulfilled" : "open";
			const key = normKey(text);
			const idx = base.openPromises.findIndex(
				(p) => (item.id && p.id === item.id) || normKey(p.text) === key,
			);
			if (idx >= 0) {
				const prev = base.openPromises[idx]!;
				base.openPromises[idx] = {
					...prev,
					text,
					targetNodeId: item.targetNodeId?.trim() || prev.targetNodeId,
					status,
					fulfilledAt: status === "fulfilled" ? (prev.fulfilledAt ?? now) : undefined,
				};
			} else {
				base.openPromises.push({
					id: item.id?.trim() || nextShortId("p", base.openPromises),
					text,
					...(item.targetNodeId?.trim() ? { targetNodeId: item.targetNodeId.trim() } : {}),
					status,
					createdAt: now,
					...(status === "fulfilled" ? { fulfilledAt: now } : {}),
				});
			}
			changed = true;
		}
		if (base.openPromises.length > MAX_PROMISES) {
			const open = base.openPromises.filter((p) => p.status === "open");
			const done = base.openPromises.filter((p) => p.status === "fulfilled");
			base.openPromises = [...open, ...done.slice(-Math.max(0, MAX_PROMISES - open.length))];
		}
	}

	if (Array.isArray(patch.sharedAnchors)) {
		for (const item of patch.sharedAnchors) {
			const label = clip(item.label ?? "", 100);
			const detail = clip(item.detail ?? "", 280);
			if (!label || !detail) continue;
			const key = normKey(label);
			const idx = base.sharedAnchors.findIndex(
				(a) => (item.id && a.id === item.id) || normKey(a.label) === key,
			);
			if (idx >= 0) {
				const prev = base.sharedAnchors[idx]!;
				base.sharedAnchors[idx] = {
					...prev,
					label,
					detail,
					nodeId: item.nodeId?.trim() || prev.nodeId,
					updatedAt: now,
				};
			} else {
				base.sharedAnchors.push({
					id: item.id?.trim() || nextShortId("a", base.sharedAnchors),
					label,
					detail,
					...(item.nodeId?.trim() ? { nodeId: item.nodeId.trim() } : {}),
					updatedAt: now,
				});
			}
			changed = true;
		}
		if (base.sharedAnchors.length > MAX_ANCHORS) {
			base.sharedAnchors = base.sharedAnchors.slice(-MAX_ANCHORS);
		}
	}

	if (changed || !current) base.updatedAt = now;
	return base;
}

/** Freeze a station summary into L2. Already-frozen stations stay immutable to prevent
 *  chained re-summarization ("telephone game" drift). */
export function mergeStationSummary(
	current: LessonMemory | undefined,
	summary: LessonStationSummary,
	tree?: PlanTree,
	now = new Date().toISOString(),
): LessonMemory {
	const base = current ? { ...current, stationSummaries: [...current.stationSummaries] } : emptyLessonMemory(now);
	if (base.stationSummaries.some((s) => s.nodeId === summary.nodeId)) {
		return base;
	}
	base.stationSummaries.push(summary);
	if (tree && tree.nodes.length > 0) {
		const order = new Map(tree.nodes.map((node, index) => [node.id, index]));
		base.stationSummaries.sort((a, b) => (order.get(a.nodeId) ?? 9999) - (order.get(b.nodeId) ?? 9999));
	}
	base.updatedAt = now;
	return base;
}

// ─── deterministic L1 derivations from the WAL ──────────────────────────────

export function deriveStationProgress(tree: PlanTree | undefined, messages: readonly LhMessage[]): LessonStationProgress | null {
	if (!tree || tree.nodes.length === 0) return null;
	const statuses = derivePlanStatusesLh(tree, messages);
	const nodes = tree.nodes.map((node) => ({
		id: node.id,
		title: node.title,
		status: derivedNodeStatus(statuses, node.id),
	}));
	const currentIndex = statuses.current ? nodes.findIndex((n) => n.id === statuses.current) : -1;
	const currentNode = currentIndex >= 0 ? nodes[currentIndex]! : null;
	const visitedCount = nodes.filter((n) => n.status === "visited").length;
	return {
		current: currentNode ? { id: currentNode.id, title: currentNode.title, index: currentIndex + 1 } : null,
		visitedCount,
		totalCount: nodes.length,
		nodes,
	};
}

export function derivePendingChecks(messages: readonly LhMessage[]): LessonPendingCheck[] {
	const checks: LessonPendingCheck[] = [];
	const callById = new Map<string, { name: string; nodeId?: string; question: string }>();

	for (const m of messages) {
		if (m.role !== "assistant") continue;
		const assistant = m as AssistantMessage;
		for (const block of assistant.content) {
			if (block.type !== "toolCall") continue;
			const args = block.arguments as Record<string, unknown> | undefined;
			const question = typeof args?.question === "string"
				? args.question
				: typeof args?.statement === "string"
					? args.statement
					: "";
			const nodeId = typeof args?.nodeId === "string" ? args.nodeId : undefined;
			if (question) callById.set(block.id, { name: block.name, nodeId, question });
		}
	}

	for (const call of questionCallsOf(messages)) {
		if (call.status !== "answerable") continue;
		const meta = callById.get(call.toolCallId);
		if (!meta) continue;
		checks.push({
			toolCallId: call.toolCallId,
			toolName: meta.name,
			...(meta.nodeId ? { nodeId: meta.nodeId } : {}),
			question: clip(citationsToReadableText(meta.question), 220),
			status: "open",
		});
	}

	const pluginPending = pendingPluginQuestionOf(messages);
	if (pluginPending) {
		const q = typeof pluginPending.input?.question === "string" ? pluginPending.input.question : "";
		if (q) {
			checks.push({
				toolCallId: pluginPending.occurrence.toolCallId,
				toolName: pluginPending.occurrence.toolName,
				...(typeof pluginPending.input.nodeId === "string" ? { nodeId: pluginPending.input.nodeId } : {}),
				question: clip(citationsToReadableText(q), 220),
				status: "open",
			});
		}
	}

	const problem = activeProblemOf(messages);
	if (problem) {
		const statement = typeof (problem.input as { statement?: unknown } | undefined)?.statement === "string"
			? (problem.input as { statement: string }).statement
			: "";
		if (statement) {
			checks.push({
				toolCallId: problem.toolCallId,
				toolName: "problem",
				question: clip(citationsToReadableText(statement), 220),
				status: "open",
			});
		}
	}

	// Include recently dismissed checks (up to last 3) so the teacher knows what was skipped.
	const dismissed: LessonPendingCheck[] = [];
	for (const m of messages) {
		if (m.role !== "toolResult" || m.isError) continue;
		const result = m as ToolResultMessage;
		if (!(QUESTION_TOOLS as readonly string[]).includes(result.toolName)) continue;
		const answer = result.details as QuestionAnswerData | undefined;
		if (!answer?.dismissed) continue;
		const meta = callById.get(result.toolCallId);
		const q = answer.questionText || meta?.question || "";
		if (!q) continue;
		dismissed.push({
			toolCallId: result.toolCallId,
			toolName: result.toolName,
			...(meta?.nodeId ? { nodeId: meta.nodeId } : {}),
			question: clip(citationsToReadableText(q), 220),
			status: "dismissed",
		});
	}

	return [...checks, ...dismissed.slice(-3)];
}

/** Deterministically seed misconception entries from incorrect / "I don't know" graded answers
 *  so legacy lessons (before update_lesson_memory existed) already expose concrete learner evidence. */
export function deriveMisconceptionSeeds(messages: readonly LhMessage[]): LessonMisconception[] {
	const callMeta = new Map<string, { nodeId?: string; question: string }>();
	for (const m of messages) {
		if (m.role !== "assistant") continue;
		for (const block of (m as AssistantMessage).content) {
			if (block.type !== "toolCall") continue;
			const args = block.arguments as Record<string, unknown> | undefined;
			const nodeId = typeof args?.nodeId === "string" ? args.nodeId : undefined;
			const question = typeof args?.question === "string" ? args.question : "";
			callMeta.set(block.id, { nodeId, question });
		}
	}

	const rawMisses: Array<{
		index: number;
		toolCallId: string;
		nodeId?: string;
		summary: string;
		learnerQuote: string;
		appearedAt: string;
	}> = [];
	const laterCorrectByNode = new Map<string, number>();

	messages.forEach((m, index) => {
		if (m.role !== "toolResult" || m.isError) return;
		const result = m as ToolResultMessage;
		if (!(QUESTION_TOOLS as readonly string[]).includes(result.toolName)) return;
		const answer = result.details as QuestionAnswerData | undefined;
		if (!answer || typeof answer !== "object" || answer.dismissed) return;
		const meta = callMeta.get(result.toolCallId);
		const nodeId = meta?.nodeId;
		if (answer.kind === "quiz" && answer.correct === true && !answer.dontKnow) {
			if (nodeId) laterCorrectByNode.set(nodeId, index);
			return;
		}
		const missed = (answer.kind === "quiz" && answer.correct === false) || answer.dontKnow === true;
		if (!missed) return;

		const chosenLabels = (answer.answers ?? []).map((a) => a.label).filter(Boolean);
		const thinking = (answer.thinking ?? answer.note ?? "").trim();
		const quoteParts: string[] = [];
		if (answer.dontKnow) quoteParts.push("选了「不知道」");
		if (chosenLabels.length > 0) quoteParts.push(`误选：${chosenLabels.join(" / ")}`);
		if (answer.response?.blanks?.length) {
			const filled = answer.response.blanks.map((b) => `#${b.id}=${b.value}`).join(", ");
			quoteParts.push(`填空作答：${filled}`);
		}
		if (answer.response?.numericValue !== undefined) quoteParts.push(`数值作答：${answer.response.numericValue}`);
		if (answer.text?.trim()) quoteParts.push(answer.text.trim());
		if (answer.other?.trim()) quoteParts.push(answer.other.trim());
		if (thinking) quoteParts.push(`思路：${thinking}`);
		const learnerQuote = clip(citationsToReadableText(quoteParts.join("；") || "答错该题"), 280);
		const qText = clip(citationsToReadableText(answer.questionText || meta?.question || "随堂检查"), 140);
		const confidenceNote = typeof answer.confidence === "number" && answer.confidence >= 70
			? `（高信心 ${answer.confidence}% 误判）`
			: "";
		const summary = clip(`${qText}${confidenceNote}`, 200);
		const appearedAt = typeof result.timestamp === "number" && result.timestamp > 0
			? new Date(result.timestamp).toISOString()
			: "";

		rawMisses.push({
			index,
			toolCallId: result.toolCallId,
			nodeId,
			summary,
			learnerQuote,
			appearedAt,
		});
	});

	return rawMisses.map((miss, i) => {
		const passedLater = miss.nodeId ? (laterCorrectByNode.get(miss.nodeId) ?? -1) > miss.index : false;
		return {
			id: `auto_${i + 1}`,
			...(miss.nodeId ? { nodeId: miss.nodeId } : {}),
			summary: miss.summary,
			learnerQuote: miss.learnerQuote,
			appearedAt: miss.appearedAt,
			status: passedLater ? "recheck" : "open",
			derived: true,
			updatedAt: miss.appearedAt,
		};
	});
}

/** Combine persisted L1/L2 memory with deterministic WAL derivations for UI & model context. */
export function buildLessonMemoryView(record: Pick<ChatRecord, "tree" | "messages" | "memory" | "updatedAt">): LessonMemoryView {
	const station = deriveStationProgress(record.tree, record.messages);
	const pendingChecks = derivePendingChecks(record.messages);
	const curated = record.memory?.misconceptions ?? [];
	const seeds = deriveMisconceptionSeeds(record.messages);

	// Merge: curated misconceptions always appear first; deterministic seeds fill in
	// any node/quote not already covered by model curation.
	const curatedNodes = new Set(curated.map((m) => m.nodeId).filter((id): id is string => Boolean(id)));
	const curatedKeys = new Set(curated.map((m) => normKey(m.summary)));
	const extraSeeds = seeds.filter((seed) => {
		if (curatedKeys.has(normKey(seed.summary))) return false;
		if (seed.nodeId && curatedNodes.has(seed.nodeId)) return false;
		return true;
	});

	const misconceptions = [...curated, ...extraSeeds];
	const openPromises = record.memory?.openPromises ?? [];
	const sharedAnchors = record.memory?.sharedAnchors ?? [];
	const stationSummaries = record.memory?.stationSummaries ?? [];

	return {
		updatedAt: record.memory?.updatedAt ?? (misconceptions.length > 0 || station !== null ? record.updatedAt : null),
		station,
		misconceptions,
		pendingChecks,
		openPromises,
		sharedAnchors,
		stationSummaries,
	};
}

// ─── L2 station partitioning & summarization ────────────────────────────────

export interface StationMessageSpan {
	node: PlanNode;
	messages: LhMessage[];
	throughMessageId: string;
}

/** Extract the plan nodeId tagged on an assistant message, if any. */
function taggedNodeIdsInMessage(message: LhMessage, validIds: ReadonlySet<string>): string[] {
	if (message.role !== "assistant") return [];
	const content = (message as AssistantMessage).content;
	if (!Array.isArray(content)) return [];
	const found: string[] = [];
	for (const [contentIndex, block] of content.entries()) {
		if (block.type !== "toolCall") continue;
		const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
		const isTeachCall = annotation.status !== "absent"
			? annotation.status === "posed" && annotation.snapshot.variant === "teach"
			: block.name === "quiz" || block.name === "explain";
		if (!isTeachCall) continue;
		const input = annotation.status === "posed" ? annotation.snapshot.input : block.arguments;
		const nodeId = (input as { nodeId?: unknown } | undefined)?.nodeId;
		if (typeof nodeId === "string" && validIds.has(nodeId) && !found.includes(nodeId)) {
			found.push(nodeId);
		}
	}
	return found;
}

/** Partition transcript messages into per-station spans using tagged teaching checks.
 *  Each station gets the teaching prose preceding its first check through the learner's
 *  answers/follow-ups before the next station begins. */
export function partitionStationMessages(
	tree: PlanTree | undefined,
	messages: readonly LhMessage[],
): Map<string, StationMessageSpan> {
	const result = new Map<string, StationMessageSpan>();
	if (!tree || tree.nodes.length === 0 || messages.length === 0) return result;

	const nodeById = new Map(tree.nodes.map((n) => [n.id, n]));
	const validIds = new Set(nodeById.keys());

	// Locate every transition point where a message tags a nodeId.
	const tags: Array<{ index: number; nodeId: string }> = [];
	for (let i = 0; i < messages.length; i++) {
		const ids = taggedNodeIdsInMessage(messages[i]!, validIds);
		if (ids.length > 0) tags.push({ index: i, nodeId: ids.at(-1)! });
	}
	if (tags.length === 0) return result;

	// Collapse consecutive tags on the same node into runs: [startTagIdx, endTagIdx]
	const runs: Array<{ nodeId: string; firstTagIndex: number; lastTagIndex: number }> = [];
	for (const tag of tags) {
		const prev = runs.at(-1);
		if (prev && prev.nodeId === tag.nodeId) {
			prev.lastTagIndex = tag.index;
		} else {
			runs.push({ nodeId: tag.nodeId, firstTagIndex: tag.index, lastTagIndex: tag.index });
		}
	}

	// Assign each run a message slice: from right after the previous run's closing
	// learner answer (or first plan_init for run 0) through this run's closing answer.
	let prevEnd = 0;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		if (m.role === "toolResult" && m.toolName === "plan_init" && !m.isError) {
			prevEnd = i + 1;
			break;
		}
	}

	for (let r = 0; r < runs.length; r++) {
		const run = runs[r]!;
		const nextRun = runs[r + 1];
		const start = Math.min(prevEnd, run.firstTagIndex);
		let end = run.lastTagIndex + 1;
		// Extend past the immediate toolResult(s) answering this run's last check.
		while (end < messages.length && messages[end]!.role === "toolResult") end++;
		// If there is a next station, include follow-up turns up to right before the next station's opening explanation.
		if (nextRun) {
			// Pull back from nextRun.firstTagIndex to include the teaching turn leading into nextRun.
			const boundary = Math.max(end, nextRun.firstTagIndex);
			end = boundary;
		} else {
			end = messages.length;
		}
		prevEnd = end;

		const slice = messages.slice(start, end);
		if (slice.length === 0) continue;
		const node = nodeById.get(run.nodeId)!;
		const existing = result.get(run.nodeId);
		if (existing) {
			existing.messages.push(...slice);
			existing.throughMessageId = slice.at(-1)!.id;
		} else {
			result.set(run.nodeId, {
				node,
				messages: [...slice],
				throughMessageId: slice.at(-1)!.id,
			});
		}
	}

	return result;
}

/** Return visited plan stations that do not yet have an immutable L2 summary. */
export function unfrozenVisitedStations(
	record: Pick<ChatRecord, "tree" | "messages" | "memory">,
): StationMessageSpan[] {
	if (!record.tree || record.tree.nodes.length === 0) return [];
	const statuses = derivePlanStatusesLh(record.tree, record.messages);
	if (statuses.visited.size === 0) return [];
	const frozenIds = new Set((record.memory?.stationSummaries ?? []).map((s) => s.nodeId));
	const spans = partitionStationMessages(record.tree, record.messages);
	const out: StationMessageSpan[] = [];
	for (const node of record.tree.nodes) {
		if (!statuses.visited.has(node.id)) continue;
		if (frozenIds.has(node.id)) continue;
		const span = spans.get(node.id);
		if (span && span.messages.length > 0) out.push(span);
	}
	return out;
}

/** Return messages belonging ONLY to the current (unfrozen) station after the last frozen station,
 *  used when compacting without re-summarizing already-frozen L2 stations. */
export function currentStationMessagesSinceFrozen(
	record: Pick<ChatRecord, "tree" | "messages" | "memory">,
	cutIndex: number,
): LhMessage[] {
	const frozen = record.memory?.stationSummaries ?? [];
	if (frozen.length === 0) return record.messages.slice(0, cutIndex);
	let latestFrozenIdx = -1;
	for (const summary of frozen) {
		if (!summary.throughMessageId) continue;
		const idx = record.messages.findIndex((m) => m.id === summary.throughMessageId);
		if (idx > latestFrozenIdx) latestFrozenIdx = idx;
	}
	const start = latestFrozenIdx >= 0 ? Math.min(latestFrozenIdx + 1, cutIndex) : 0;
	return record.messages.slice(start, cutIndex).filter(
		(m) => m.role !== "custom" || m.customType !== "compaction",
	);
}

/** Deterministic fallback summary for a station (zero LLM cost, guarantees non-empty L2 even offline/tests). */
export function deterministicStationSummary(
	node: PlanNode,
	stationMessages: readonly LhMessage[],
	now = new Date().toISOString(),
): LessonStationSummary {
	const proseSnippets: string[] = [];
	const misses: string[] = [];
	let passes = 0;

	for (const m of stationMessages) {
		if (m.role === "assistant") {
			for (const text of userFacingTextOf((m as AssistantMessage).content)) {
				const firstLine = citationsToReadableText(text).split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 6);
				if (firstLine && proseSnippets.length < 2) proseSnippets.push(clip(firstLine, 120));
			}
		} else if (m.role === "toolResult" && !m.isError) {
			const answer = (m as ToolResultMessage).details as QuestionAnswerData | undefined;
			if (!answer || typeof answer !== "object" || answer.dismissed) continue;
			if (answer.kind === "quiz" && answer.correct === false || answer.dontKnow) {
				const chosen = (answer.answers ?? []).map((a) => a.label).filter(Boolean).join(" / ");
				misses.push(clip(chosen || answer.questionText || "随堂题出错", 120));
			} else if (answer.kind === "quiz" && answer.correct === true) {
				passes++;
			}
		}
	}

	const covered = proseSnippets.length > 0
		? proseSnippets.join("；")
		: `已完成「${node.title}」的讲解与检查。`;
	const stuckPoint = misses.length > 0 ? misses.slice(0, 2).join("；") : undefined;
	const breakthrough = passes > 0
		? `通过 ${passes} 道随堂检查并顺利过站。`
		: undefined;

	return {
		nodeId: node.id,
		title: node.title,
		covered: clip(covered, 320),
		...(stuckPoint ? { stuckPoint: clip(stuckPoint, 240) } : {}),
		...(breakthrough ? { breakthrough } : {}),
		frozenAt: now,
		throughMessageId: stationMessages.at(-1)?.id,
		model: "deterministic",
	};
}

/** Build the one-shot prompt to freeze a single visited station into L2 + incremental L1 updates. */
export function buildStationSummaryPrompt(
	node: PlanNode,
	stationMessages: readonly LhMessage[],
	existingMemory?: LessonMemory,
	maxTranscriptChars = 36_000,
): string {
	let transcript = serializeForSummary(stationMessages);
	if (transcript.length > maxTranscriptChars) {
		const head = transcript.slice(0, Math.floor(maxTranscriptChars * 0.45));
		const tail = transcript.slice(-Math.floor(maxTranscriptChars * 0.5));
		transcript = `${head}\n\n…[middle of this station trimmed]…\n\n${tail}`;
	}
	const existingOpen = (existingMemory?.misconceptions ?? [])
		.filter((m) => m.status !== "resolved")
		.map((m) => `- (${m.id}) [${m.status}] ${m.summary}`)
		.join("\n");

	return `You are freezing ONE completed teaching station into an immutable L2 station summary and updating the L1 structured classroom memory board.
Write in the same language as the transcript (Simplified Chinese if the lesson is in Chinese).
Never re-summarize other stations; focus ONLY on this station.

Station: ${node.title} (nodeId: ${node.id})${node.summary ? `\nStation goal: ${node.summary}` : ""}
${existingOpen ? `\nCurrently tracked unresolved misconceptions (preserve ids if updating status):\n${existingOpen}\n` : ""}
Return STRICT JSON ONLY (no prose before or after), matching this exact schema:
{
  "covered": "2-3 concise sentences on what was actually taught and established in this station.",
  "stuckPoint": "Where the learner hesitated, got wrong, or held a misconception (empty string if smooth).",
  "breakthrough": "What explanation, concrete example, or reasoning unlocked the learner's understanding.",
  "misconceptions": [
    {
      "id": "optional existing id if updating",
      "summary": "Specific misconception surfaced in this station",
      "learnerQuote": "Verbatim short quote or concrete wrong answer from the learner",
      "status": "open | recheck | resolved",
      "resolutionNote": "How it was addressed or why it still needs recheck"
    }
  ],
  "openPromises": [
    {
      "text": "Any explicit promise the tutor made to revisit later (or mark fulfilled if fulfilled here)",
      "targetNodeId": "optional nodeId",
      "status": "open | fulfilled"
    }
  ],
  "sharedAnchors": [
    {
      "label": "Short name of an analogy, mental model, or symbol convention agreed on",
      "detail": "One-sentence summary so future turns/models reuse the exact same framing"
    }
  ]
}

Rules:
- Only include misconceptions, promises, or anchors actually evidenced in the transcript below. Empty arrays are fine.
- Keep learnerQuote grounded in what the learner actually wrote or chose.
- Be concise and high-density.

STATION TRANSCRIPT:
${transcript}`;
}

export interface ParsedStationFreeze {
	summary: LessonStationSummary;
	patch: LessonMemoryPatch;
}

/** Parse the model's JSON response for a single station freeze; gracefully falls back to
 *  deterministic extraction if the model output is malformed. */
export function parseStationSummaryResponse(
	rawText: string,
	node: PlanNode,
	stationMessages: readonly LhMessage[],
	meta: { model?: string; now?: string } = {},
): ParsedStationFreeze {
	const now = meta.now ?? new Date().toISOString();
	const throughMessageId = stationMessages.at(-1)?.id;
	const fallback = () => ({
		summary: deterministicStationSummary(node, stationMessages, now),
		patch: {},
	});

	const trimmed = rawText.trim();
	const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = (fenceMatch?.[1] ?? trimmed).trim();
	const firstBrace = candidate.indexOf("{");
	const lastBrace = candidate.lastIndexOf("}");
	if (firstBrace < 0 || lastBrace <= firstBrace) return fallback();

	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
	} catch {
		return fallback();
	}

	const covered = typeof parsed.covered === "string" ? clip(parsed.covered, 420) : "";
	if (!covered) return fallback();
	const stuckPoint = typeof parsed.stuckPoint === "string" && parsed.stuckPoint.trim() ? clip(parsed.stuckPoint, 320) : undefined;
	const breakthrough = typeof parsed.breakthrough === "string" && parsed.breakthrough.trim() ? clip(parsed.breakthrough, 320) : undefined;

	const rawMisconceptions = Array.isArray(parsed.misconceptions) ? parsed.misconceptions : [];
	const misconceptions = rawMisconceptions
		.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
		.map((item) => ({
			...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
			nodeId: node.id,
			summary: typeof item.summary === "string" ? item.summary : "",
			learnerQuote: typeof item.learnerQuote === "string" ? item.learnerQuote : "",
			appearedAt: now,
			status: normalizeStatus(item.status),
			...(typeof item.resolutionNote === "string" && item.resolutionNote.trim() ? { resolutionNote: item.resolutionNote } : {}),
		}))
		.filter((item) => item.summary.trim().length > 0);

	const rawPromises = Array.isArray(parsed.openPromises) ? parsed.openPromises : [];
	const openPromises = rawPromises
		.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
		.map((item) => ({
			...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
			text: typeof item.text === "string" ? item.text : "",
			...(typeof item.targetNodeId === "string" && item.targetNodeId.trim() ? { targetNodeId: item.targetNodeId.trim() } : {}),
			status: (item.status === "fulfilled" ? "fulfilled" : "open") as "open" | "fulfilled",
		}))
		.filter((item) => item.text.trim().length > 0);

	const rawAnchors = Array.isArray(parsed.sharedAnchors) ? parsed.sharedAnchors : [];
	const sharedAnchors = rawAnchors
		.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
		.map((item) => ({
			...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
			label: typeof item.label === "string" ? item.label : "",
			detail: typeof item.detail === "string" ? item.detail : "",
			nodeId: node.id,
		}))
		.filter((item) => item.label.trim().length > 0 && item.detail.trim().length > 0);

	return {
		summary: {
			nodeId: node.id,
			title: node.title,
			covered,
			...(stuckPoint ? { stuckPoint } : {}),
			...(breakthrough ? { breakthrough } : {}),
			frozenAt: now,
			throughMessageId,
			...(meta.model ? { model: meta.model } : {}),
		},
		patch: {
			...(misconceptions.length > 0 ? { misconceptions } : {}),
			...(openPromises.length > 0 ? { openPromises } : {}),
			...(sharedAnchors.length > 0 ? { sharedAnchors } : {}),
		},
	};
}

// ─── Formatting L1 + L2 for rebuilds, compaction, and side-chat ─────────────

function statusLabel(status: MisconceptionStatus): string {
	if (status === "open") return "未解决/open";
	if (status === "recheck") return "待复验/recheck";
	return "已解决/resolved";
}

/** Format L1 structured state board + L2 frozen station summaries into a concise,
 *  high-signal markdown block. Used by session rebuilds, model switches, compaction,
 *  and side-chat (with spoilerSafe=true). */
export function formatLessonMemoryBlock(
	record: Pick<ChatRecord, "tree" | "messages" | "memory" | "updatedAt">,
	opts: {
		includeHeader?: boolean;
		includePlanTree?: boolean;
		spoilerSafe?: boolean;
	} = {},
): string {
	const view = buildLessonMemoryView(record);
	const sections: string[] = [];

	if (opts.includeHeader !== false) {
		sections.push(LESSON_MEMORY_HEADER);
	}

	// L1: current station & plan progress
	const l1Lines: string[] = ["## L1 课堂状态板（结构化记忆）"];
	if (view.station) {
		if (view.station.current) {
			l1Lines.push(
				`- **当前站位**：第 ${view.station.current.index}/${view.station.totalCount} 站 — ${view.station.current.title} (\`${view.station.current.id}\`)，已走过 ${view.station.visitedCount} 站`,
			);
		} else {
			l1Lines.push(`- **计划进度**：共 ${view.station.totalCount} 站，已走过 ${view.station.visitedCount} 站`);
		}
		if (opts.includePlanTree !== false && record.tree) {
			const treeText = planTreeToText(record.tree, record.messages);
			if (treeText) {
				l1Lines.push("\n### 课程路线图（Plan Tree）", treeText);
			}
		}
	}

	// Misconception ledger (all open/recheck guaranteed included)
	if (view.misconceptions.length > 0) {
		l1Lines.push("\n### 学生误区账本（Misconception Ledger）");
		for (const m of view.misconceptions) {
			const nodeTag = m.nodeId ? ` [站点:${m.nodeId}]` : "";
			const timeTag = m.appearedAt ? ` (${m.appearedAt.slice(0, 16).replace("T", " ")})` : "";
			const noteTag = m.resolutionNote ? `｜纠正/复验：${m.resolutionNote}` : "";
			l1Lines.push(
				`- (${m.id}) [${statusLabel(m.status)}]${nodeTag}${timeTag} ${m.summary}｜学生原话/表现：「${m.learnerQuote}」${noteTag}`,
			);
		}
	}

	// Pending checks / skipped checks (spoiler-safe: question stem only, never answer keys)
	if (view.pendingChecks.length > 0) {
		l1Lines.push("\n### 待答题与未完成检查");
		for (const check of view.pendingChecks) {
			const tag = check.status === "open" ? "待作答" : "已跳过";
			const nodeTag = check.nodeId ? ` [站点:${check.nodeId}]` : "";
			l1Lines.push(`- [${tag}]${nodeTag} ${check.question}`);
		}
	}

	// Tutor commitments
	const promises = view.openPromises;
	if (promises.length > 0) {
		l1Lines.push("\n### 老师承诺过的后续");
		for (const p of promises) {
			const tag = p.status === "open" ? "待兑现" : "已兑现";
			const target = p.targetNodeId ? ` → 计划站点:${p.targetNodeId}` : "";
			l1Lines.push(`- (${p.id}) [${tag}] ${p.text}${target}`);
		}
	}

	// Shared analogies / anchors
	if (view.sharedAnchors.length > 0) {
		l1Lines.push("\n### 共识的类比与锚点");
		for (const a of view.sharedAnchors) {
			const nodeTag = a.nodeId ? ` [站点:${a.nodeId}]` : "";
			l1Lines.push(`- (${a.id}) **${a.label}**${nodeTag}：${a.detail}`);
		}
	}

	if (l1Lines.length > 1) {
		sections.push(l1Lines.join("\n"));
	}

	// L2: immutable per-station frozen summaries
	if (view.stationSummaries.length > 0) {
		const l2Lines: string[] = ["## L2 各站固化摘要（不可变，不再二次压缩）"];
		for (const s of view.stationSummaries) {
			const parts = [`讲了什么：${s.covered}`];
			if (s.stuckPoint) parts.push(`学生卡在哪：${s.stuckPoint}`);
			if (s.breakthrough) parts.push(`怎么解开的：${s.breakthrough}`);
			l2Lines.push(`- **${s.title}** (\`${s.nodeId}\`)：${parts.join("；")}`);
		}
		sections.push(l2Lines.join("\n"));
	}

	if (opts.spoilerSafe) {
		// Spoiler guarantee: this block never carries answer keys or model solutions.
		return sections.join("\n\n");
	}
	return sections.join("\n\n");
}

/** Whether a chat record has meaningful L1/L2 memory worth injecting on rebuild or side-chat. */
export function hasLessonMemoryContent(record: Pick<ChatRecord, "tree" | "messages" | "memory" | "updatedAt">): boolean {
	const view = buildLessonMemoryView(record);
	return Boolean(
		view.station?.current
		|| view.misconceptions.length > 0
		|| view.openPromises.length > 0
		|| view.sharedAnchors.length > 0
		|| view.stationSummaries.length > 0,
	);
}

/** Build a compaction summary body that composes L1 + L2 verbatim (no chained re-summarization)
 *  plus the incremental current-station narrative summary when present. */
export function composeLayeredCompactionSummary(
	record: Pick<ChatRecord, "tree" | "messages" | "memory" | "updatedAt">,
	currentSpanSummary: string,
): string {
	const memoryBlock = formatLessonMemoryBlock(record, { includeHeader: false, includePlanTree: true });
	const trimmed = currentSpanSummary.trim();
	if (!memoryBlock) return trimmed;
	if (!trimmed) return memoryBlock;
	return `${memoryBlock}\n\n## 当前站截断前补充纪要\n${trimmed}`;
}

/** Build a synthetic rebuild projection [L1 + L2 handoff marker] + [recent verbatim tail]
 *  without mutating the persisted WAL. Used on model switch or CLI cold rebuild when the
 *  record has not yet hit the compaction threshold. */
export function buildMemoryRebuildMessages(
	record: Pick<ChatRecord, "tree" | "messages" | "memory" | "updatedAt">,
	messages: readonly LhMessage[],
	keepCutIndex: number,
): readonly LhMessage[] {
	if (keepCutIndex <= 0 || keepCutIndex >= messages.length) return messages;
	if (!hasLessonMemoryContent(record)) return messages;

	const handoffText = formatLessonMemoryBlock(record, { includeHeader: true, includePlanTree: true });
	const tail = messages.slice(keepCutIndex);
	const syntheticMarker: LhMessage = {
		id: `mem_rebuild_${messages[keepCutIndex]!.id}`,
		role: "custom",
		customType: "lesson-memory-handoff",
		content: `${handoffText}\n\nEverything after this handoff is the verbatim recent transcript tail. Continue seamlessly from the current station without re-teaching frozen stations, and honor all open misconceptions and promises.`,
		display: false,
		details: { firstKeptMessageId: messages[keepCutIndex]!.id },
		timestamp: Date.now(),
	};
	return [syntheticMarker, ...tail];
}
