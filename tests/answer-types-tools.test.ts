import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import { probeQuizTool, teachQuizToolFor } from "../src/agent/tools.ts";
import type { ChatStore } from "../src/core/ports.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { QuizAnswerSpec } from "../src/core/question-core.ts";

const options = [{ label: "Alpha", value: "a" }, { label: "Beta", value: "b" }];
const base = { question: "Question?", explanation: "Explanation." };
const cases: { input: QuizAnswerSpec; invalid: QuizAnswerSpec; error: RegExp }[] = [
	{ input: { ...base, answerType: "single", options, correctAnswer: "a" }, invalid: { ...base, answerType: "single", options, correctAnswer: ["a", "b"] }, error: /multiSelect/ },
	{ input: { ...base, answerType: "multi", options, correctAnswer: ["a", "b"] }, invalid: { ...base, answerType: "multi", options, correctAnswer: "unknown" }, error: /does not match/ },
	{ input: { ...base, answerType: "numeric", numericAnswer: 0, absoluteTolerance: 0.1 }, invalid: { ...base, answerType: "numeric", numericAnswer: 0, relativeTolerance: 0.1 }, error: /requires absoluteTolerance/ },
	{ input: { ...base, answerType: "ordering", options, correctOrder: ["a", "b"] }, invalid: { ...base, answerType: "ordering", options, correctOrder: ["a", "a"] }, error: /permutation/ },
	{ input: { ...base, answerType: "matching", leftOptions: options, rightOptions: options, matchingPairs: [{ left: "a", right: "b" }, { left: "b", right: "a" }] }, invalid: { ...base, answerType: "matching", leftOptions: options, rightOptions: options, matchingPairs: [{ left: "a", right: "a" }, { left: "b", right: "a" }] }, error: /bijection/ },
	{ input: { ...base, question: "{{1}}", answerType: "fill_blanks", blanks: [{ id: "1", answers: ["Alpha"] }] }, invalid: { ...base, question: "{{1}}", answerType: "fill_blanks", blanks: [{ id: "2", answers: ["Alpha"] }] }, error: /placeholder/ },
	...["short_text", "formula", "code", "sketch"].map((answerType) => ({ input: { ...base, answerType, referenceAnswer: "Full reference and grading criteria." }, invalid: { ...base, answerType, referenceAnswer: " " }, error: /referenceAnswer/ })),
];

// Only the read port is exercised; question execution never writes a record.
const record: ChatRecord = { id: "fixture", title: "Fixture", createdAt: "fixture", updatedAt: "fixture", messages: [], tree: { nodes: [{ id: "topic", title: "Topic" }], edges: [], version: 1 } };
const chatStore = { getChat: (): ChatRecord | null => record } as unknown as ChatStore;
const teacher = teachQuizToolFor({ chatId: "fixture", chatStore });

for (const { input, invalid, error } of cases) {
	describe(`${input.answerType} real question-tool execution`, () => {
		it("probe accepts the flat type-specific contract and poses the question", async () => {
			assert.equal(Value.Check(probeQuizTool.parameters, input), true);
			const result = await probeQuizTool.execute("probe-call", input);
			assert.notEqual(result.isError, true);
			assert.equal(result.terminate, true);
		});
		it("probe execute rejects structurally valid but ungradeable authoring", async () => {
			assert.equal(Value.Check(probeQuizTool.parameters, invalid), true);
			const result = await probeQuizTool.execute("probe-call", invalid);
			assert.equal(result.isError, true);
			assert.match(JSON.stringify(result.content), error);
		});
		it("teacher execute accepts the same contract with live plan position", async () => {
			const tagged = { ...input, type: "check" as const, nodeId: "topic" };
			assert.equal(Value.Check(teacher.parameters, tagged), true);
			const result = await teacher.execute("quiz-call", tagged);
			assert.notEqual(result.isError, true);
			assert.equal(result.terminate, true);
		});
		it("teacher execute applies the same type refinement", async () => {
			const result = await teacher.execute("quiz-call", { ...invalid, type: "check", nodeId: "topic" });
			assert.equal(result.isError, true);
			assert.match(JSON.stringify(result.content), error);
		});
	});
}

it("new numeric format still obeys teacher nodeId validation", async () => {
	const result = await teacher.execute("quiz-call", { ...base, answerType: "numeric", numericAnswer: 1, absoluteTolerance: 0, type: "check", nodeId: "unknown" });
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), /matches no node/);
});

it("legacy choice execute still requires options and correctAnswer through refinements", async () => {
	for (const input of [{ ...base }, { ...base, options }]) {
		const result = await probeQuizTool.execute("probe-call", input);
		assert.equal(result.isError, true);
	}
	const result = await probeQuizTool.execute("probe-call", { ...base, options, correctAnswer: "a" });
	assert.notEqual(result.isError, true);
});

