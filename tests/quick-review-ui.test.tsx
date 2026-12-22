import assert from "node:assert/strict";
import { test } from "node:test";
import { quickReviewQueueUrl, quickReviewSubmitPayload, type QuickReviewCard } from "../components/quick-review-surface.tsx";

const card: QuickReviewCard = {
	itemId: "item-1", nodeId: "node-1", nodeName: "主导项", kind: "perturbation", prompt: "提高温度后？",
	options: [{ value: "a", label: "加快" }, { value: "b", label: "减慢" }], correctValue: "a",
	answer: "速率常数增加。", takeaways: ["边界是低转化率近似"], estimatedSeconds: 20,
	source: "fallback", invokedPremiseIds: ["premise-1"], due: "2026-12-22", retrievability: null, isHub: true,
};

test("轻复习 UI：队列请求携带预算、语言和可选分组", () => {
	assert.equal(quickReviewQueueUrl(5, "zh-CN", "domain"), "/api/review/quick?budget=5&locale=zh-CN&groupKey=domain");
	assert.equal(quickReviewQueueUrl(15, "en"), "/api/review/quick?budget=15&locale=en");
});

test("轻复习 UI：提交只记录用户作答耗时，保留真实调用前提和深挖意图", () => {
	assert.deepEqual(quickReviewSubmitPayload(card, 4, true, 12.6, true), {
		itemId: "item-1", nodeId: "node-1", cardKind: "perturbation", grade: 4, correct: true,
		latencySeconds: 13, invokedPremiseIds: ["premise-1"], needDeepPractice: true,
	});
});
