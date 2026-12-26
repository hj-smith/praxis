import { randomUUID } from "node:crypto";
import { effectiveSettings } from "./stores.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { promptModelJson } from "./model-json.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { getGraph } from "../core/graph.ts";
import { wrapBareMathFormulas } from "../core/math-delims.ts";
import {
	artsCalibratedGrade,
	estimateExpectedSeconds,
	selectConservativeFirePremises,
	selectTimeBudgetedReviewQueue,
	type LatencyHistoryEntry,
} from "../core/review.ts";
import { computeRecommendedRetention } from "../core/fsrs-optimize.ts";
import {
	fallbackQuickCard,
	isQuickCardKind,
	type QuickCardKind,
	type QuickReviewCard,
	type QuickReviewQueueResponse,
	type QuickReviewSubmitRequest,
	type QuickReviewSubmitResponse,
} from "../core/quick-review-card.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";
import { graphStore } from "../store/graph.ts";
import { companionReviewStore } from "../store/companion-review.ts";
import { quickReviewCardStore } from "../store/quick-review-cards.ts";
import type { ReviewEvent, ReviewGrade } from "../core/review.ts";
import type { GraphNode } from "../core/contracts/graph.ts";

export type { QuickReviewQueueResponse, QuickReviewSubmitRequest, QuickReviewSubmitResponse } from "../core/quick-review-card.ts";

export type QuickCardGenerator = (node: GraphNode, prompt: string) => Promise<unknown>;

function parseJson(text: string): unknown {
	const clean = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
	return JSON.parse(clean);
}

function preparedCards(raw: unknown, node: GraphNode): QuickReviewCard[] {
	const unwrapped = typeof raw === "object" && raw !== null && Array.isArray((raw as { cards?: unknown }).cards)
		? (raw as { cards: unknown[] }).cards
		: raw;
	const rows = Array.isArray(unwrapped) ? unwrapped : [unwrapped];
	return rows.flatMap((row): QuickReviewCard[] => {
		if (typeof row !== "object" || row === null) return [];
		const value = row as Partial<QuickReviewCard>;
		if (!isQuickCardKind(value.kind) || typeof value.prompt !== "string" || typeof value.answer !== "string") return [];
		const takeaways = Array.isArray(value.takeaways)
			? value.takeaways.filter((entry): entry is string => typeof entry === "string").map(wrapBareMathFormulas).slice(0, 3)
			: [];
		if (takeaways.length === 0) return [];
		const options = Array.isArray(value.options) ? value.options.filter((entry): entry is { value: string; label: string } =>
			typeof entry === "object" && entry !== null && typeof entry.value === "string" && typeof entry.label === "string")
			.map((entry) => ({ value: entry.value, label: wrapBareMathFormulas(entry.label) })) : undefined;
		return [{
			itemId: typeof value.itemId === "string" ? value.itemId : `quick:${node.id}:${value.kind}`,
			nodeId: node.id,
			nodeName: node.name,
			...(typeof value.partnerId === "string" ? { partnerId: value.partnerId } : {}),
			...(typeof value.partnerName === "string" ? { partnerName: value.partnerName } : {}),
			kind: value.kind,
			prompt: wrapBareMathFormulas(value.prompt),
			...(options && options.length > 0 ? { options } : {}),
			...(options && options.length > 0 && typeof value.correctValue === "string" ? { correctValue: value.correctValue } : {}),
			answer: wrapBareMathFormulas(value.answer),
			takeaways,
			estimatedSeconds: Math.max(15, Math.min(30, Number.isFinite(value.estimatedSeconds) ? value.estimatedSeconds! : 20)),
			source: "prepared",
			invokedPremiseIds: Array.isArray(value.invokedPremiseIds) ? value.invokedPremiseIds.filter((entry): entry is string => typeof entry === "string") : [],
			due: node.createdAt,
			retrievability: null,
			isHub: false,
		}];
	});
}

const inFlightPregen = new Set<string>();

async function defaultCardGenerator(node: GraphNode, prompt: string): Promise<unknown> {
	const configured = effectiveSettings().models.cheap;
	const spec = configured
		? { ...configured, thinkingLevel: "low" as const }
		: { provider: ANTIGRAVITY_PROVIDER, id: "gemini-helium-low", thinkingLevel: "low" as const };
	const engine = piEngineForSpec(spec, true);
	return promptModelJson(
		engine,
		{ generationFailed: "Quick review card generation failed" },
		prompt,
		JSON.stringify({ node: { id: node.id, name: node.name, statement: node.statement } }),
	);
}

/** Asynchronously prepare two atomic cards per node and persist them in the review cache. */
export async function pregenerateQuickCards(
	nodeIds: readonly string[],
	options: { generate?: QuickCardGenerator } = {},
): Promise<QuickReviewCard[]> {
	const graph = getGraph(graphStore);
	const nodes = nodeIds.flatMap((id) => {
		if (inFlightPregen.has(id)) return [];
		const node = graph.nodes.find((candidate) => candidate.id === id);
		return node ? [node] : [];
	});
	const existing = quickReviewCardStore.read();
	const generated: QuickReviewCard[] = [];
	const generate = options.generate ?? defaultCardGenerator;
	const prompt = "只返回 JSON 对象 {\"cards\": [...]}，数组内恰好 2 张 15–30 秒原子轻复习卡。每张卡 kind 只能是 perturbation、boundary、spot_error、discrimination、single_step、reverse_mechanism 之一。题目只考条件扰动、适用边界、找错、近亲辨析、一步执行或结果反推。明文禁止手推长公式、多步演算、长文论证。所有数学/化学公式、上下标、浓度与自由能符号（如 $t[\\text{cat}]_T^n$、$\\Delta G^\\ddagger_{\\text{翻盘}}$、$G(\\text{TS}_Y)$）必须用标准行内 LaTeX `$...$` 书写，严禁输出裸 ASCII 上下标（如 t[cat]_T^n）或用反引号包裹数学式。每张卡必须包含 kind、prompt、answer、takeaways、estimatedSeconds、invokedPremiseIds；若带选择题则附 3–4 个 options（{value,label}）与 correctValue，answer 直接写结论与理由，不要写“选 A/B”字母编号。";
	for (const node of nodes) {
		if (existing.filter((card) => card.nodeId === node.id).length >= 2) continue;
		inFlightPregen.add(node.id);
		try {
			const cards = preparedCards(await generate(node, prompt), node).slice(0, 2);
			generated.push(...cards);
		} finally {
			inFlightPregen.delete(node.id);
		}
	}
	return generated.length > 0 ? quickReviewCardStore.upsert(generated) : existing;
}

function queueCard(item: import("../core/review.ts").ReviewItem, node: GraphNode, partner: GraphNode | undefined, prepared: QuickReviewCard | undefined, latencyHistory: readonly LatencyHistoryEntry[]): QuickReviewCard {
	const fallback = fallbackQuickCard(node, partner, {
		itemId: item.id,
		due: item.due,
		retrievability: item.retrievability ?? null,
		isHub: item.isHub ?? false,
		estimatedSeconds: item.expectedSeconds ?? estimateExpectedSeconds(prepared?.kind ?? "recall_flip", latencyHistory),
		invokedPremiseIds: prepared?.invokedPremiseIds ?? [],
	});
	if (!prepared) return fallback;
	return {
		...prepared,
		itemId: item.id,
		nodeId: node.id,
		nodeName: node.name,
		...(partner ? { partnerId: partner.id, partnerName: partner.name } : {}),
		due: item.due,
		retrievability: item.retrievability ?? null,
		isHub: item.isHub ?? false,
		estimatedSeconds: item.expectedSeconds ?? prepared.estimatedSeconds,
	};
}

export function getQuickReviewQueue(input: { budgetMinutes?: number; groupKey?: string; locale?: string } = {}, now = Date.now()): QuickReviewQueueResponse {
	const budgetMinutes = input.budgetMinutes === 15 || input.budgetMinutes === 30 ? input.budgetMinutes : 5;
	const evidence = reviewEvidence(input.locale), review = scheduledEvidence(evidence, now);
	const allDue = [...review.dueReviews, ...review.dueNew];
	const due = input.groupKey?.startsWith("lang:")
		? allDue.filter((item) => `lang:${item.language?.target ?? ""}` === input.groupKey)
		: input.groupKey === "knowledge" ? allDue.filter((item) => item.language === undefined) : allDue;
	const latencyHistory = review.events.flatMap((event) => event.latencySeconds === undefined ? [] : [{ cardKind: event.questionType, latencySeconds: event.latencySeconds }]);
	const selected = selectTimeBudgetedReviewQueue({
		items: due,
		nodes: evidence.nodes,
		chains: evidence.chains,
		budgetMinutes,
		latencyHistory,
	});
	const nodes = new Map(evidence.nodes.map((node) => [node.id, node]));
	const cached = quickReviewCardStore.read();
	const rawCards = selected.picked.flatMap((item) => {
		const node = nodes.get(item.id);
		if (!node) return [];
		const partner = item.confusionWith?.map((id) => nodes.get(id)).find((candidate): candidate is GraphNode => candidate !== undefined);
		const prepared = (partner ? cached.find((card) => card.nodeId === item.id && card.partnerId === partner.id) : undefined)
			?? cached.find((card) => card.nodeId === item.id);
		return [queueCard(item, node, partner, prepared, latencyHistory)];
	});
	// Serve ready 4-option prepared cards before fallback templates while uncached nodes warm in the background.
	const cards = [
		...rawCards.filter((card) => card.source === "prepared"),
		...rawCards.filter((card) => card.source !== "prepared"),
	];
	const uncachedIds = [...new Set(cards.filter((card) => card.source === "fallback").map((card) => card.nodeId))];
	if (uncachedIds.length > 0 && effectiveSettings().models.cheap) {
		void pregenerateQuickCards(uncachedIds).catch((error) => {
			console.warn("[quick-review] background card preparation failed:", error instanceof Error ? error.message : String(error));
		});
	}
	return {
		budgetMinutes,
		estimatedTotalSeconds: selected.estimatedTotalSeconds,
		dueTotal: due.length,
		deferredCount: selected.deferredCount,
		cards,
		recommendedRetention: computeRecommendedRetention(review.events),
	};
}

function deepSeed(node: GraphNode, partner: GraphNode | undefined, fireIds: readonly string[], allNodes: ReadonlyMap<string, GraphNode>, needDeepPractice: boolean, correct: boolean, cardKind: QuickCardKind) {
	if (!needDeepPractice && (correct || !["spot_error", "boundary", "reverse_mechanism"].includes(cardKind))) return undefined;
	const ids = [...new Set([node.id, ...(partner ? [partner.id] : []), ...fireIds])];
	const propositions = ids.flatMap((id) => {
		const value = allNodes.get(id);
		return value ? [{ id: value.id, name: value.name, statement: value.statement }] : [];
	});
	return {
		title: `深入练习：${node.name}`,
		kind: correct ? "practice" as const : "teach" as const,
		graphContext: { propositions },
		openingPrompt: correct ? `围绕「${node.name}」出一道需要完整推导的专项练习，先说明适用边界。` : `请先重讲「${node.name}」的关键前提，再用一个新情境检查我是否真正理解。`,
	};
}

export async function submitQuickReviewResult(input: QuickReviewSubmitRequest, now = Date.now()): Promise<QuickReviewSubmitResponse> {
	if (!input.itemId || !input.nodeId || !isQuickCardKind(input.cardKind) || typeof input.correct !== "boolean"
		|| ![1, 2, 3, 4].includes(input.grade)
		|| !Number.isFinite(input.latencySeconds) || input.latencySeconds < 0) throw new Error("invalid_quick_review_input");
	const evidence = reviewEvidence(), review = scheduledEvidence(evidence, now);
	const nodes = new Map(evidence.nodes.map((node) => [node.id, node]));
	const node = nodes.get(input.nodeId);
	if (!node) throw new Error("quick_review_node_not_found");
	const partner = input.partnerId ? nodes.get(input.partnerId) : undefined;
	const usedHint = input.usedHint === true;
	const effectiveGrade = artsCalibratedGrade({ ...input, usedHint, cardKind: input.cardKind });
	const itemsById = new Map(review.scheduled.map((item) => [item.id, item]));
	const fireCreditedIds = selectConservativeFirePremises({
		nodeId: input.nodeId,
		invokedPremiseIds: input.invokedPremiseIds ?? [],
		chains: evidence.chains,
		itemsById,
		correct: input.correct,
		usedHint,
	});
	const eventId = `quick_${randomUUID()}`;
	const event: ReviewEvent = {
		nodeId: input.nodeId, at: now, grade: effectiveGrade, chatId: `quick:${eventId}`, concludeCallId: eventId,
		correct: input.correct, source: "graph-quiz", channel: "typed", questionType: input.cardKind,
		latencySeconds: input.latencySeconds,
	};
	const implicitEvents: ReviewEvent[] = fireCreditedIds.map((id) => ({
		nodeId: id, at: now, grade: 3, chatId: `quick:${eventId}`, concludeCallId: `${eventId}:fire:${id}`,
		correct: true, source: "graph-quiz", channel: "typed", questionType: "fire", implicit: true,
	}));
	const saved = await companionReviewStore.record(eventId, (entries) => {
		const allEvents = [...entries.flatMap((entry) => entry.events), event, ...implicitEvents];
		const next = scheduledEvidence(evidence, now, allEvents);
		const nextDue = next.scheduled.find((item) => item.id === input.nodeId)?.due ?? null;
		const seed = deepSeed(node, partner, fireCreditedIds, nodes, input.needDeepPractice === true, input.correct, input.cardKind);
		const result = {
			ok: true as const, eventId, effectiveGrade, nextDue, fireCreditedIds,
			...(seed ? { deepPracticeSeed: seed } : {}),
		};
		return {
			event_id: eventId,
			source: "xueban",
			modality: "text",
			input: {
				event_id: eventId, queue_token: "quick", item_id: input.itemId, response_text: "",
				grade: ({ 1: "again", 2: "hard", 3: "good", 4: "easy" } as const)[effectiveGrade],
				outcome: input.correct ? "solved" : "movedOn", miss_class: input.correct ? null : "cue", rung: null,
				latency_s: input.latencySeconds, modality: "text", occurred_at: new Date(now).toISOString(),
			},
			events: [event, ...implicitEvents],
			result: { spoken: "已记录这次轻复习。", data: result as unknown as import("../core/companion-review.ts").RecordResult },
		};
	});
	return saved.data as unknown as QuickReviewSubmitResponse;
}

export async function quickReviewResponse(request: Request, method: "GET" | "POST") {
	try {
		if (method === "GET") {
			const params = new URL(request.url).searchParams;
			return Response.json(getQuickReviewQueue({ budgetMinutes: Number(params.get("budget")), groupKey: params.get("groupKey") ?? undefined, locale: params.get("locale") ?? undefined }));
		}
		const body = await request.json() as QuickReviewSubmitRequest;
		return Response.json(await submitQuickReviewResult(body));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return Response.json({ error: message }, { status: message.startsWith("invalid_") ? 400 : 500 });
	}
}
