import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../lib/i18n/index.ts";
import { PracticeWindow, plainMarkdownSummary, practicePanelAvailable } from "../components/practice-window.tsx";
import { reasoningNeedsTranslation } from "../components/ai-elements/reasoning.tsx";
import type { LhViewMessage } from "../src/core/index.ts";

describe("Wide-screen PracticeWindow & Markdown summary cleanup", () => {
	it("strips Markdown headings, bold markers, and pipe table rows from collapsed problem summary", () => {
		const raw = [
			"### 情景",
			"双酚A型环氧树脂（DGEBA）用胺类固化剂按化学计量比固化。这里先只考虑**化学收缩**这一项：",
			"| 量 | 取值 |",
			"|---|---|",
			"| 环氧当量 | $185\\text{ g/eq}$ |",
		].join("\n");
		const summary = plainMarkdownSummary(raw);
		assert.doesNotMatch(summary, /###|\*\*|\|/);
		assert.match(summary, /情景 双酚A型环氧树脂/);
		assert.match(summary, /化学收缩/);
	});

	it("renders PracticeWindow with 3-stage progression, posed problems, propositions, and chains in zh-CN", () => {
		const messages: LhViewMessage[] = [
			{
				id: "ctx_1",
				role: "user",
				parts: [
					{
						type: "data-graph-context",
						data: {
							propositions: [
								{ id: "n1", name: "成键体积损失", statement: "每形成一个新共价键损失固定范德华体积。" },
								{ id: "n2", name: "开环部分补偿", statement: "环氧基三元环打开释放部分张力体积。" },
							],
							chains: ["成键体积损失 + 开环部分补偿 → 净化学收缩率"],
						},
					} as never,
				],
			},
			{
				id: "m_pose",
				role: "assistant",
				parts: [
					{
						type: "tool-problem",
						toolCallId: "call_prob_1",
						state: "input-available",
						input: {
							mode: "worked",
							statement: "### 情景\n计算 **DGEBA** 化学收缩率。",
						},
					} as never,
				],
			},
		];

		assert.equal(practicePanelAvailable(messages, "practice"), true);
		const html = renderToStaticMarkup(
			createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: createElement(PracticeWindow, { messages }),
			}),
		);
		assert.match(html, /练习范围与进度/);
		assert.match(html, /例题拆解/);
		assert.match(html, /成键体积损失/);
		assert.match(html, /开环部分补偿/);
		assert.match(html, /净化学收缩率/);
	});
});

describe("Reasoning language mismatch detector", () => {
	it("detects English chain-of-thought under zh-CN locale while leaving Chinese reasoning untouched", () => {
		const englishCot =
			"The learner wants to understand why epoxy resin shrinks during curing. Let me design a concrete worked example with DGEBA and amine stoichiometric ratio.";
		const chineseCot =
			"学习者希望理解环氧树脂固化时为什么体积会收缩。我们先围绕每形成一个共价键损失固定体积来设计一道例题，包括 DGEBA 与胺当量 AHEW。";
		assert.equal(reasoningNeedsTranslation(englishCot, "zh-CN"), true);
		assert.equal(reasoningNeedsTranslation(chineseCot, "zh-CN"), false);
		assert.equal(reasoningNeedsTranslation(chineseCot, "en"), true);
		assert.equal(reasoningNeedsTranslation(englishCot, "en"), false);
	});
});
