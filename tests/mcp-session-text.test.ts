import { test } from "node:test";
import assert from "node:assert/strict";
import type { LhMessage } from "../src/core/index.ts";
import { answerFromReply, describeQuestion, pendingQuestion, textBlocks } from "../mcp/session-text.ts";

/** A record whose newest assistant message poses one question call. */
function posed(name: string, args: Record<string, unknown>, id = "call_phone_1"): LhMessage[] {
	return [
		{ id: "u1", role: "user", content: "开始", timestamp: 1 } as unknown as LhMessage,
		{
			id: "a1", role: "assistant", stopReason: "toolUse", timestamp: 2,
			content: [{ type: "toolCall", id, name, arguments: args }],
		} as unknown as LhMessage,
	];
}

test("phone channel: choice answers map by displayed number and grade like the dock", () => {
	const view = pendingQuestion(posed("quiz", {
		question: "升温速率加快，测得的 Tg 会？",
		options: [{ label: "偏高" }, { label: "不变" }, { label: "偏低" }],
		correctAnswer: "偏高",
		explanation: "松弛时间要更短才赶得上。",
	}))!;
	const text = describeQuestion(view);
	assert.doesNotMatch(text, /松弛时间/, "the explanation never shows before answering");
	const shown = view.qd.options.findIndex((o) => o.label === "偏高") + 1;
	const right = answerFromReply(view, { text: String(shown) });
	assert.ok("answer" in right && right.answer.correct === true && right.answer.confidence === undefined, "no slider on the phone, so no invented 50");
	const stated = answerFromReply(view, { text: String(shown), confidence: 70 });
	assert.ok("answer" in stated && stated.answer.confidence === 70);
	const wrong = answerFromReply(view, { text: "不变" });
	assert.ok("answer" in wrong && wrong.answer.correct === false);
	assert.ok("error" in answerFromReply(view, { text: "9" }));
});

test("phone channel: numeric, ordering, matching and blanks reach the shared grader", () => {
	const numeric = pendingQuestion(posed("quiz", {
		question: "交联后收缩约多少？", answerType: "numeric", numericAnswer: 3, absoluteTolerance: 0.5, unit: "%",
		explanation: "e", correctAnswer: "3",
	}))!;
	assert.doesNotMatch(describeQuestion(numeric), /3 %|±/, "neither value nor unit is revealed");
	const n = answerFromReply(numeric, { text: "3.2 %" });
	assert.ok("answer" in n && n.answer.correct === true);
	assert.ok("error" in answerFromReply(numeric, { text: "3.2" }), "the unit is required like on desktop");

	const ordering = pendingQuestion(posed("quiz", {
		question: "按发生顺序排列", answerType: "ordering",
		options: [{ label: "混合", value: "mix" }, { label: "凝胶", value: "gel" }, { label: "玻璃化", value: "vit" }],
		correctOrder: ["mix", "gel", "vit"], explanation: "e", correctAnswer: "mix",
	}, "call_order"))!;
	const order = ["mix", "gel", "vit"].map((v) => view(ordering, v)).join(",");
	const o = answerFromReply(ordering, { text: order });
	assert.ok("answer" in o && o.answer.correct === true);

	const matching = pendingQuestion(posed("quiz", {
		question: "配对", answerType: "matching",
		leftOptions: [{ label: "环氧", value: "ep" }, { label: "丙烯酸酯", value: "ac" }],
		rightOptions: [{ label: "约 3%", value: "low" }, { label: "约 21%", value: "high" }],
		matchingPairs: [{ left: "ep", right: "low" }, { left: "ac", right: "high" }], explanation: "e", correctAnswer: "ep",
	}, "call_match"))!;
	const shownRight = describeQuestion(matching);
	const letterOf = (label: string) => /([A-Z])\. (.+)/g.exec(shownRight.split("\n").find((line) => line.endsWith(label))!)![1];
	const m = answerFromReply(matching, { text: `1-${letterOf("约 3%")}, 2-${letterOf("约 21%")}` });
	assert.ok("answer" in m && m.answer.correct === true);

	const blanks = pendingQuestion(posed("quiz", {
		question: "环氧开环后生成 {{1}} 和 {{2}}", answerType: "fill_blanks",
		blanks: [{ id: "1", answers: ["仲胺"] }, { id: "2", answers: ["羟基"] }], explanation: "e", correctAnswer: "x",
	}, "call_blank"))!;
	assert.match(describeQuestion(blanks), /【空1】/);
	const b = answerFromReply(blanks, { text: "仲胺；羟基" });
	assert.ok("answer" in b && b.answer.correct === true);
});

test("phone channel: a sketch needs the photo and keeps the reference answer hidden", () => {
	const sketch = pendingQuestion(posed("quiz", {
		question: "画出开环产物", answerType: "sketch", referenceAnswer: "β-羟基仲胺：N–CH2–CH(OH)", explanation: "e", correctAnswer: "x",
	}))!;
	assert.doesNotMatch(describeQuestion(sketch), /β-羟基/);
	assert.ok("error" in answerFromReply(sketch, { text: "画好了" }));
	const done = answerFromReply(sketch, { text: "画好了", photo: { mimeType: "image/jpeg", data: "AAAA" } });
	assert.ok("answer" in done && done.answer.response?.sketch?.data === "AAAA");
});

test("phone channel: a spoken question takes typed or dictated words, like the desktop's typed channel", () => {
	const spoken = pendingQuestion(posed("probe", {
		question: "用英语说 30–60 秒：介绍一下你自己", answerType: "spoken", referenceAnswer: "A self-introduction covering job and current work.",
		explanation: "e", correctAnswer: "x",
	}))!;
	assert.doesNotMatch(describeQuestion(spoken), /self-introduction covering/);
	const said = answerFromReply(spoken, { text: "Hi, I'm a materials engineer. I work on epoxy adhesives." });
	assert.ok("answer" in said && said.answer.spoken?.via === "typed" && said.answer.spoken.transcript.startsWith("Hi"));
	assert.ok("error" in answerFromReply(spoken, { text: "" }));
});

test("phone channel: say and listen fences become speech for the phone; listen hides nothing it shouldn't parse", () => {
	const blocks = textBlocks("先听：\n```listen\nWhat brings you here? | | 你来做什么？\n```\n跟着读：\n```say\n@officer\n微辣就好。 | Wēi là jiù hǎo. | Mild is fine.\n```", () => "");
	assert.deepEqual(blocks.map((b) => b.kind), ["text", "speech", "text", "speech"]);
	const [listen, say] = [blocks[1], blocks[3]];
	assert.ok(listen?.kind === "speech" && listen.listen && listen.lines[0]!.text === "What brings you here?");
	assert.ok(say?.kind === "speech" && !say.listen && say.lines[0]!.reading === "Wēi là jiù hǎo." && say.lines[0]!.gloss === "Mild is fine.");
});

/** The displayed number of the option with this value (options are shuffled per call). */
function view(question: NonNullable<ReturnType<typeof pendingQuestion>>, value: string): number {
	return question.qd.options.findIndex((o) => o.value === value) + 1;
}
