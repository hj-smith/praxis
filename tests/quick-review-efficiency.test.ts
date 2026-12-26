import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fallbackQuickCard } from "../src/core/quick-review-card.ts";
import {
	artsCalibratedGrade,
	estimateExpectedSeconds,
	selectConservativeFirePremises,
	selectTimeBudgetedReviewQueue,
	type ReviewItem,
} from "../src/core/review.ts";
import { computeRecommendedRetention } from "../src/core/fsrs-optimize.ts";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { ReviewEvent } from "../src/core/review.ts";

const node = (id: string, chatId = "chat-a"): GraphNode => ({
	id, name: `节点 ${id}`, statement: `关于 ${id} 的命题，只有在给定条件下成立。`, aliases: [],
	createdAt: "2026-12-20T00:00:00.000Z", provenance: [{ chatId, messageId: "m" }],
});
const item = (id: string, chatId = "chat-a", seconds = 20): ReviewItem => ({
	id, name: id, statement: id, state: "review", due: "2026-12-20T00:00:00.000Z", reps: 2, lapses: 0,
	stability: 3, retrievability: 0.5, expectedSeconds: seconds,
});

describe("轻复习效率核心", () => {
	it("fallback 卡零等待生成边界和条件自测，并自动包裹裸数学上下标", () => {
		const card = fallbackQuickCard({
			...node("n1"),
			statement: "冷却时热失配应力主要在 T_g 以下玻璃态积累，满足 t[cat]_T^n 边界。",
		});
		assert.equal(card.source, "fallback");
		assert.equal(card.nodeId, "n1");
		assert.match(card.prompt, /条件|边界|扰动/);
		assert.match(card.answer, /\$T_g\$|\$t\[\\text\{cat\}\]_T\^n\$/);
		assert.ok(card.answer.length > 20);
		assert.ok(card.takeaways.length >= 2);
		assert.doesNotMatch(card.prompt, /手推|多步演算/);
	});

	it("ARTS 校准区分秒答、苦思和错误，并保留翻面低评", () => {
		assert.equal(artsCalibratedGrade({ grade: 3, correct: true, latencySeconds: 7, cardKind: "boundary" }), 4);
		assert.equal(artsCalibratedGrade({ grade: 2, correct: true, latencySeconds: 12, cardKind: "boundary" }), 3);
		assert.equal(artsCalibratedGrade({ grade: 3, correct: true, latencySeconds: 40, cardKind: "boundary" }), 2);
		assert.equal(artsCalibratedGrade({ grade: 4, correct: false, latencySeconds: 2, cardKind: "spot_error" }), 1);
		assert.equal(artsCalibratedGrade({ grade: 1, correct: true, latencySeconds: 2, cardKind: "recall_flip" }), 1);
	});

	it("历史中位数校准题型耗时", () => {
		assert.equal(estimateExpectedSeconds("single_step"), 17);
		assert.equal(estimateExpectedSeconds("single_step", [12, 20, 28]), 20);
		assert.equal(estimateExpectedSeconds("single_step", ["bad" as never, 12, 18] as never), 15);
	});

	it("按单位时间价值密度排序并在预算内分散同源卡", () => {
		const nodes = [node("hub", "chat-a"), node("a", "chat-a"), node("b", "chat-b")];
		const chains = [
			{ id: "c1", premises: ["hub"], conclusion: "a" },
			{ id: "c2", premises: ["hub"], conclusion: "b" },
			{ id: "c3", premises: ["hub"], conclusion: "n" },
		];
		const result = selectTimeBudgetedReviewQueue({
			items: [item("hub", "chat-a", 20), item("a", "chat-a", 20), item("b", "chat-b", 20)],
			nodes, chains, budgetMinutes: 1,
		});
		assert.equal(result.picked.length, 3);
		assert.ok(result.estimatedTotalSeconds <= 60);
		assert.notEqual(nodes.find((n) => n.id === result.picked[0]!.id)?.provenance[0]?.chatId,
			nodes.find((n) => n.id === result.picked[1]!.id)?.provenance[0]?.chatId);
	});

	it("保守 FIRe 只给直接一跳、已在 review 且检索度足够的前提", () => {
		const result = selectConservativeFirePremises({
			nodeId: "conclusion", invokedPremiseIds: ["good", "new", "deep"],
			chains: [{ premises: ["good", "new", "deep"], conclusion: "conclusion" }],
			itemsById: new Map([
				["good", { ...item("good"), retrievability: 0.8 }],
				["new", { ...item("new"), state: "new", retrievability: 0.9 }],
				["deep", { ...item("deep"), retrievability: 0.69 }],
			]),
			correct: true, usedHint: false,
		});
		assert.deepEqual(result, ["good"]);
		assert.deepEqual(selectConservativeFirePremises({
			nodeId: "conclusion", invokedPremiseIds: ["good"], chains: [], itemsById: new Map([["good", item("good")]]), correct: true, usedHint: true,
		}), []);
	});

	it("CMRR 小样本固定分层，大样本落在约束区间", () => {
		assert.deepEqual(computeRecommendedRetention([]), { hub: 0.88, standard: 0.82 });
		const events: ReviewEvent[] = Array.from({ length: 150 }, (_, index) => ({
			nodeId: `n${index % 10}`, at: Date.UTC(2026, 1, index), grade: (index % 4 + 1) as 1 | 2 | 3 | 4,
			chatId: "cmrr", concludeCallId: String(index), correct: index % 5 !== 0, latencySeconds: 20,
		}));
		const result = computeRecommendedRetention(events);
		assert.ok(result.cmrr !== undefined);
		assert.ok(result.standard >= 0.78 && result.standard <= 0.90);
		assert.ok(result.hub >= result.standard && result.hub <= 0.90);
	});
});
