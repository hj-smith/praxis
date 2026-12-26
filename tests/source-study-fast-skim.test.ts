import assert from "node:assert/strict";
import { test } from "node:test";
import {
	estimateSourceLessonMinutes,
	formatSourceChapterMark,
	formatSourceChapterName,
	SOURCE_LESSON_POINTS,
	SOURCE_LESSON_POINTS_DEEP,
	SOURCE_LESSON_POINTS_FAST,
	sourceLessonPointLimit,
	suggestSourceStudy,
} from "../src/core/source-study.ts";
import { sourceStudyOpening } from "../src/core/source-study-session.ts";

test("资料快筛：三档微课点数与预计时长按每点 2.5 分钟校准", () => {
	assert.equal(sourceLessonPointLimit("fast"), SOURCE_LESSON_POINTS_FAST);
	assert.equal(sourceLessonPointLimit("standard"), SOURCE_LESSON_POINTS);
	assert.equal(sourceLessonPointLimit("deep"), SOURCE_LESSON_POINTS_DEEP);
	assert.equal(estimateSourceLessonMinutes(4), 10);
	assert.equal(estimateSourceLessonMinutes(8), 20);
});

test("资料快筛：暂跳过的章节不阻挡接着学，推荐只从未搁置章节取点", () => {
	const result = suggestSourceStudy([
		{ id: "parked", mastery: 0, blindSpotNodeIds: ["parked-node"], parked: true },
		{ id: "active", mastery: 20, blindSpotNodeIds: ["active-node", "active-premise"] },
	], []);
	assert.equal(result?.chapterId, "active");
	assert.deepEqual(result?.blindSpotNodeIds, ["active-node", "active-premise"]);
	assert.equal(result?.minutes, 5);
});

test("资料开讲：热身从 opening 移除，标准课直接进入核心结论", () => {
	const opening = sourceStudyOpening({
		name: "聚合动力学报告", chapter: "第 2 章", pacing: "standard", reviewCount: 2, blindCount: 2,
		propositions: [
			{ id: "n1", name: "结论", statement: "条件改变会改变主导项" },
			{ id: "n2", name: "假设", statement: "低转化率近似成立" },
		],
	});
	assert.match(opening, /直接切入本节核心结论/);
	assert.doesNotMatch(opening, /热身复习/);
	assert.match(opening, /重点补这 2 个盲区/);
});

test("资料章节名与热力带简标：裁剪长拉丁副题并跳过重复的“论/关于”前缀", () => {
	assert.equal(
		formatSourceChapterName("论回望 De respectu et contemplatione praeteritorum"),
		"论回望",
	);
	assert.equal(formatSourceChapterName("3 聚合动力学方程"), "第 3 章 聚合动力学方程");
	assert.equal(formatSourceChapterName("关于 Tg 转变的短注"), "关于 Tg 转变的短注");

	assert.equal(formatSourceChapterMark("论回望 De respectu et contemplatione praeteritorum"), "回望");
	assert.equal(formatSourceChapterMark("论自省与节制"), "自省");
	assert.equal(formatSourceChapterMark("关于能量耗散"), "能量");
	assert.equal(formatSourceChapterMark("3 聚合动力学方程"), "3");
	assert.equal(formatSourceChapterMark("第 12 章 聚合物固化"), "12");
	assert.equal(formatSourceChapterMark("Stochastic Calculus"), "Sto");
});
