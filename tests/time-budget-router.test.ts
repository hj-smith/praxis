import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planTodayActions } from "../src/core/time-budget-router.ts";
import type { ReviewItem } from "../src/core/review.ts";

const due: ReviewItem = {
	id: "n1", name: "边界条件", statement: "statement", state: "review", due: "2026-12-20T00:00:00Z",
	reps: 2, lapses: 0, stability: 2, retrievability: 0.4, expectedSeconds: 20,
};

describe("5/15/30 分钟 Today 路由", () => {
	it("等待中的会话永远优先续接", () => {
		const result = planTodayActions({
			budgetMinutes: 5,
			review: { dueReviews: [due], dueNew: [], scheduled: [due] },
			pendingSessions: [{ id: "chat-1", title: "还没答完", updatedAt: "2026-12-21T10:00:00Z", pendingQuestion: true, pendingProblem: false }],
		});
		assert.equal(result.primary?.kind, "resume");
		assert.equal(result.primary?.chatId, "chat-1");
		assert.match(result.primary?.reason ?? "", /回答/);
	});

	it("没有等待会话时按预算选择轻复习、微课和深练", () => {
		const input = { review: { dueReviews: [due], dueNew: [], scheduled: [due] }, pendingSessions: [] };
		assert.equal(planTodayActions({ ...input, budgetMinutes: 5 }).primary?.kind, "light-review");
		assert.equal(planTodayActions({ ...input, budgetMinutes: 15 }).primary?.kind, "micro-lesson");
		assert.equal(planTodayActions({ ...input, budgetMinutes: 30 }).primary?.kind, "deep-practice");
	});

	it("5/15/30 分钟预算均跳过旧式间隔复习会话，不让其抢占主推或备选", () => {
		const legacy = {
			id: "chat-legacy-review",
			title: "间隔复习 · 第 1/8 题",
			kind: "practice" as const,
			updatedAt: "2026-12-21T10:00:00Z",
			pendingQuestion: false,
			pendingProblem: true,
		};
		for (const [budgetMinutes, expectedKind] of [[5, "light-review"], [15, "micro-lesson"], [30, "deep-practice"]] as const) {
			const result = planTodayActions({
				budgetMinutes,
				review: { dueReviews: [due], dueNew: [], scheduled: [due] },
				pendingSessions: [legacy],
			});
			assert.equal(result.primary?.kind, expectedKind);
			assert.ok(!result.alternatives.some((action) => action.chatId === "chat-legacy-review"));
		}
	});

	it("任意预算档位存在其他待答会话时，跳过旧式间隔复习并优先续接普通会话", () => {
		for (const budgetMinutes of [5, 15, 30] as const) {
			const result = planTodayActions({
				budgetMinutes,
				review: { dueReviews: [due], dueNew: [], scheduled: [due] },
				pendingSessions: [
					{
						id: "chat-legacy-en",
						title: "Spaced review: 8 propositions",
						kind: "practice",
						updatedAt: "2026-12-21T11:00:00Z",
						pendingQuestion: false,
						pendingProblem: true,
					},
					{
						id: "chat-teach",
						title: "普通讲课会话",
						kind: "teach",
						updatedAt: "2026-12-21T10:00:00Z",
						pendingQuestion: true,
						pendingProblem: false,
					},
				],
			});
			assert.equal(result.primary?.kind, "resume");
			assert.equal(result.primary?.chatId, "chat-teach");
		}
	});

	it("每次只给一个主推和最多两个备选，理由是白话且不给 404 的 /sources 死链", () => {
		const result = planTodayActions({ budgetMinutes: 15, review: { dueReviews: [due], dueNew: [], scheduled: [due] } });
		assert.ok(result.primary);
		assert.ok(result.alternatives.length <= 2);
		assert.equal(result.dueCount, 1);
		assert.equal(result.reviewEstimatedMinutes, 1);
		for (const action of [result.primary!, ...result.alternatives]) {
			assert.ok(action.reason.length > 5);
			assert.doesNotMatch(action.reason, /密度|公式分|outDeg|retrievability/);
			assert.notEqual(action.href, "/sources");
		}
		const sourceAlt = result.alternatives.find((a) => a.kind === "source-skim");
		assert.equal(sourceAlt?.href, "/read");
	});

	it("有已导入资料时快筛备选直达资料学习页，且 15/30 分钟到期较多时轻复习沿用所选预算", () => {
		const manyDue = Array.from({ length: 20 }, (_, i) => ({ ...due, id: `n${i}`, expectedSeconds: 25 }));
		const result = planTodayActions({
			budgetMinutes: 15,
			review: { dueReviews: manyDue, dueNew: [], scheduled: manyDue },
			sourceActions: [{
				id: "source-skim:src_1",
				kind: "source-skim",
				title: "2 分钟资料快筛 · 一日一生",
				reason: "先用五条核心结论抓住这份资料的主线，再决定哪一章值得细学。",
				estimatedMinutes: 2,
				href: "/sources/src_1",
				sourceId: "src_1",
			}],
		});
		const lightAlt = result.alternatives.find((a) => a.kind === "light-review");
		const sourceAlt = result.alternatives.find((a) => a.kind === "source-skim");
		assert.equal(lightAlt?.href, "/review?budget=15");
		assert.equal(sourceAlt?.href, "/sources/src_1");
	});
});
