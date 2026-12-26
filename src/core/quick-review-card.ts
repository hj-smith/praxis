import type { GraphNode } from "./contracts/graph.ts";
import { wrapBareMathFormulas } from "./math-delims.ts";
import type { ReviewGrade } from "./review.ts";

export type QuickCardKind =
	| "perturbation"
	| "boundary"
	| "spot_error"
	| "discrimination"
	| "single_step"
	| "reverse_mechanism"
	| "recall_flip";

export interface QuickReviewOption {
	value: string;
	label: string;
}

export interface QuickReviewCard {
	itemId: string;
	nodeId: string;
	nodeName: string;
	partnerId?: string;
	partnerName?: string;
	kind: QuickCardKind;
	prompt: string;
	options?: QuickReviewOption[];
	correctValue?: string;
	answer: string;
	takeaways: string[];
	estimatedSeconds: number;
	source: "prepared" | "fallback";
	invokedPremiseIds: string[];
	due: string;
	retrievability: number | null;
	isHub: boolean;
}

export interface QuickReviewQueueResponse {
	budgetMinutes: number;
	estimatedTotalSeconds: number;
	dueTotal: number;
	deferredCount: number;
	cards: QuickReviewCard[];
	recommendedRetention: { hub: number; standard: number; cmrr?: number };
}

export interface QuickReviewSubmitRequest {
	itemId: string;
	nodeId: string;
	partnerId?: string;
	cardKind: QuickCardKind;
	grade: ReviewGrade;
	correct: boolean;
	latencySeconds: number;
	usedHint?: boolean;
	invokedPremiseIds?: string[];
	needDeepPractice?: boolean;
}

export interface QuickReviewSubmitResponse {
	ok: true;
	eventId: string;
	effectiveGrade: ReviewGrade;
	nextDue: string | null;
	fireCreditedIds: string[];
	deepPracticeSeed?: {
		title: string;
		kind: "practice" | "teach";
		graphContext: { propositions: Array<{ id: string; name: string; statement: string }> };
		openingPrompt: string;
	};
}

function kindFor(node: GraphNode, partner?: GraphNode): QuickCardKind {
	if (partner) return "discrimination";
	if (/条件|前提|适用|边界|只有|仅当|除非|假设|成立/.test(node.statement)) return "boundary";
	if (/机制|原因|导致|因为|结果|变化/.test(node.statement)) return "reverse_mechanism";
	return "perturbation";
}

function shortName(node: GraphNode): string {
	return node.name.trim() || "这个知识点";
}

/**
 * Build a useful light card synchronously from graph truth. The prompt stays
 * atomic and tests meaning, conditions, or a nearby distinction. It never asks
 * the learner to derive a long formula or perform a multi-step calculation.
 */
export function fallbackQuickCard(
	node: GraphNode,
	partner?: GraphNode,
	overrides: Partial<Pick<QuickReviewCard, "itemId" | "due" | "retrievability" | "isHub" | "invokedPremiseIds" | "estimatedSeconds">> = {},
): QuickReviewCard {
	const name = shortName(node);
	const partnerName = partner ? shortName(partner) : undefined;
	const kind = kindFor(node, partner);
	const prompt = partner
		? `不用写公式，用一句话辨析「${name}」和「${partnerName}」的适用条件。哪一个更适合下面这条命题？\n\n${node.statement}`
		: kind === "boundary"
			? `不用推导公式，只判断边界：关于「${name}」，改变一个关键前提时，结论何时会失效？请说出最重要的适用条件。`
			: kind === "reverse_mechanism"
				? `只做一步反推：如果观察到与「${name}」相反的结果，最先应怀疑哪一个物理机制或条件？`
				: `只做一个条件扰动：把「${name}」中的一个关键条件轻微改变，结论会增强、减弱还是失效？说出主导原因。`;
	const answer = partner
		? `「${name}」的核心是${node.statement} 「${partnerName}」应从它自己的适用条件区分，不能只看表面相似。辨析时先看条件，再看结论。`
		: `核心命题是${node.statement} 轻微改变条件时，先检查决定该结论的主导机制和适用边界。超过边界后，原结论不能直接沿用。`;
	const takeaways = partner
		? ["先比较适用条件，再比较结论", `核心命题：${node.statement}`]
		: ["先找主导条件，再判断结论变化", `核心命题：${node.statement}`, "不要把看过公式等同于掌握边界"];
	return {
		itemId: overrides.itemId ?? `quick:${node.id}`,
		nodeId: node.id,
		nodeName: name,
		...(partner ? { partnerId: partner.id, partnerName } : {}),
		kind,
		prompt: wrapBareMathFormulas(prompt),
		answer: wrapBareMathFormulas(answer),
		takeaways: takeaways.slice(0, 3).map(wrapBareMathFormulas),
		estimatedSeconds: overrides.estimatedSeconds ?? 20,
		source: "fallback",
		invokedPremiseIds: overrides.invokedPremiseIds ?? [],
		due: overrides.due ?? node.createdAt,
		retrievability: overrides.retrievability ?? null,
		isHub: overrides.isHub ?? false,
	};
}

export function isQuickCardKind(value: unknown): value is QuickCardKind {
	return typeof value === "string" && [
		"perturbation", "boundary", "spot_error", "discrimination", "single_step", "reverse_mechanism", "recall_flip",
	].includes(value);
}
