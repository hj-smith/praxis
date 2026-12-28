import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceStudyOpening } from "../src/core/source-study-session.ts";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { NodeLearnMemory, NodeLearnState } from "../src/core/graph-terrain.ts";
import { chapterBlindSpots, sourceStudyChapters, sourceStudyStatus, suggestSourceStudy } from "../src/core/source-study.ts";
import { checkReviewEventsOf, type ReviewEvent } from "../src/core/review.ts";
import { newGraphContextMessage, type LhMessage } from "../src/core/native-messages.ts";

const day = 86_400_000;
const now = Date.parse("2026-12-07T08:00:00Z");
test("rechecking a confident miss targets just the selected source proposition", () => {
	const opening = sourceStudyOpening({ name: "实验", propositions: [{ id: "n_p", name: "活化能", statement: "..." }],
		probe: { min: 1, max: 1, chapters: [] } });
	assert.match(opening, /只测「活化能」/);
	assert.match(opening, /sourceNodeId 设为 n_p/);
	assert.doesNotMatch(opening, /下一章|整份快速/);
});
const memory: NodeLearnMemory = { reps: 2, due: "2026-12-09", retrievability: 0.8, stability: 4, state: "review", routing: "recall" };
const learned: NodeLearnState = { stage: "lit", mastery: 0.8, brightness: 1, struggling: false, dueRing: false, masteredGold: false };
const event = (at: number, correct = true): ReviewEvent => ({ at, correct, grade: correct ? 3 : 1, nodeId: "n_r", chatId: "lesson", concludeCallId: String(at) });
const node = (id: string, name: string): GraphNode => ({ id, name, statement: name, aliases: [], createdAt: "2026-12-01T00:00:00Z", provenance: [] });

test("资料学习：答题与间隔证据分层，卡壳和讲过优先按实际状态显示", () => {
	assert.equal(sourceStudyStatus(learned, memory, [event(now)]), "fresh");
	assert.equal(sourceStudyStatus(learned, memory, [event(now - 3 * day), event(now)]), "steady");
	assert.equal(sourceStudyStatus(learned, { ...memory, retrievability: 0.799 }, [event(now - 3 * day), event(now)]), "fresh");
	assert.equal(sourceStudyStatus(learned, memory, [event(now - 3 * day + 1), event(now)]), "fresh");
	assert.equal(sourceStudyStatus(learned, memory, [event(now - 3 * day), event(now, false)]), "stuck");
	assert.equal(sourceStudyStatus({ ...learned, struggling: true }, memory, [event(now)]), "stuck");
	assert.equal(sourceStudyStatus({ ...learned, stage: "seen" }, undefined, []), "taught");
	assert.equal(sourceStudyStatus({ ...learned, stage: "fog", indirectGlow: 0.4 }, undefined, []), "taught");
	assert.equal(sourceStudyStatus(undefined, undefined, []), "unseen");
});

test("资料学习：一级标题、摘要、附录与未定位按原文边界归章", () => {
	const passages = [
		"# 报告总标题", "## 摘要", "薄膜红移现象", "## 目　录", "虚拟标题索引词",
		"# 1 研究目标", "## 1.1 对标品", "模型目标链条强度", "# 2 研究方法", "DFT 振动频率校准",
		"## 附录", "## 附录 A 数值表", "甲苯旋光样本",
	].map((text, paragraph) => ({ text, page: 1, paragraph }));
	const groups = sourceStudyChapters([
		node("summary", "薄膜红移现象"), node("target", "模型目标链条强度"), node("method", "DFT 振动频率校准"),
		node("extra", "甲苯旋光样本"), node("unlocated", "虚拟标题索引词"),
	], passages);
	assert.deepEqual(groups.map(({ title, nodes, original }) => [title, nodes.map(({ id }) => id), original?.paragraph]), [
		["摘要", ["summary"], 1], ["1 研究目标", ["target"], 5], ["2 研究方法", ["method"], 8],
		["附录", ["extra"], 10], ["未定位", ["unlocated"], undefined],
	]);
});

test("资料学习：到期热身后选择首个未达标章，优先补核心结论的缺口", () => {
	const gaps = chapterBlindSpots(["known", "root", "smaller"], ["known", "root", "spare", "smaller"],
		() => ["known", "gap-a", "gap-b", "gap-c"], (id) => id !== "known");
	assert.deepEqual(gaps, ["gap-a", "gap-b", "gap-c", "root", "spare"]);
	const result = suggestSourceStudy([
		{ id: "first", mastery: 80, blindSpotNodeIds: ["other"] },
		{ id: "second", mastery: 32, blindSpotNodeIds: gaps },
		{ id: "third", mastery: 0, blindSpotNodeIds: ["spare"] },
	], ["gap-a", "review", "later"]);
	assert.deepEqual(result, { chapterId: "second", reviewNodeIds: ["gap-a", "review"],
		blindSpotNodeIds: ["gap-b", "gap-c", "root", "spare"], minutes: 10 });
});

test("资料摸底答题更新导入知识点的复习证据", () => {
	const proposition = node("n_p", "扰动后的反应速率");
	const context = newGraphContextMessage([proposition], []);
	context.details = { ...context.details as object, lessonSourceId: "src_report" };
	const messages: LhMessage[] = [context, {
		id: "call-message", role: "assistant", timestamp: now - 1000, stopReason: "toolUse", content: [
			{ type: "toolCall", name: "probe", id: "p1", arguments: { sourceNodeId: proposition.id, question: "提高含水量，反应速率如何变化？" } },
		],
		api: "openai-responses", provider: "openai", model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	}, {
		id: "result-message", role: "toolResult", timestamp: now, toolCallId: "p1", toolName: "probe",
		isError: false, content: [], details: { correct: true },
	}];
	assert.deepEqual(checkReviewEventsOf({ id: "lesson", messages }, [proposition]).map(({ nodeId, correct }) => ({ nodeId, correct })),
		[{ nodeId: "n_p", correct: true }]);
});
