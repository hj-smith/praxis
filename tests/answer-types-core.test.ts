import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Value } from "typebox/value";
import {
	buildAnswer, compactAnswerForModel, isAnswerReady, normalizeOptions, quizInputBase, quizInputProblems, resolveCorrect,
	type AnswerRequest, type AnswerType, type QuestionData, type QuizAnswerSpec,
} from "../src/core/question-core.ts";
import { parseQuizInput } from "../src/core/tool-parts.ts";

const options = [{ label: "Alpha", value: "a" }, { label: "Beta", value: "b" }, { label: "Gamma", value: "c" }];
const numeric: QuizAnswerSpec = { answerType: "numeric", question: "Distance?", explanation: "Measured distance.", numericAnswer: 100, absoluteTolerance: 1, relativeTolerance: 0.02, unit: "m" };
const ordering: QuizAnswerSpec = { answerType: "ordering", question: "Order?", explanation: "Alphabetical.", options, correctOrder: ["a", "b", "c"] };
const matching: QuizAnswerSpec = { answerType: "matching", question: "Match?", explanation: "Pairs.", leftOptions: options, rightOptions: [{ label: "One", value: "1" }, { label: "Two", value: "2" }, { label: "Three", value: "3" }], matchingPairs: [{ left: "a", right: "1" }, { left: "b", right: "2" }, { left: "c", right: "3" }] };
const blanks: QuizAnswerSpec = { answerType: "fill_blanks", question: "{{1}} and {{2}} then {{1}}", explanation: "Words.", blanks: [{ id: "1", answers: ["Alpha", "A"] }, { id: "2", answers: ["Beta"] }] };
const choice: QuizAnswerSpec = { answerType: "multi", question: "Select?", explanation: "Two are correct.", options, correctAnswer: ["a", "b"] };

function answer(input: QuizAnswerSpec, response: AnswerRequest) {
	const normalized = normalizeOptions(input.options);
	const qd: QuestionData = {
		id: "call-1", kind: "quiz", question: input.question, answerType: input.answerType as AnswerType,
		answerSpec: input, mode: input.answerType === "single" ? "single-select" : input.answerType === "multi" ? "multi-select" : "text",
		options: normalized, explanation: input.explanation, createdAt: "fixture",
		correctIndices: input.correctAnswer === undefined ? undefined : resolveCorrect(input.correctAnswer, normalized).indices,
	};
	return buildAnswer(qd, response, "probe");
}

describe("model-facing structured answers", () => {
	for (const [input, response] of [
		[numeric, { numericValue: 110, unit: "m" }],
		[choice, { values: ["a"] }],
		[ordering, { orderedValues: ["b", "a", "c"] }],
		[matching, { matches: [{ left: "a", right: "2" }, { left: "b", right: "1" }, { left: "c", right: "3" }] }],
		[blanks, { blanks: [{ id: "1", value: "ALPHA" }, { id: "2", value: "wrong" }] }],
	] as [QuizAnswerSpec, AnswerRequest][]) {
		it(`${input.answerType} returns learner content, exact verdict, partial score and specific errors`, () => {
			const graded = answer(input, { ...response, confidence: 70, thinking: "My reasoning" });
			const compact = compactAnswerForModel(graded);
			assert.equal(compact.answerType, input.answerType);
			assert.equal(compact.correct, false);
			const { score, maxScore, feedback, items } = graded.assessment!;
			assert.deepEqual(compact.assessment, { score, maxScore, feedback });
			if (input.answerType !== "multi") {
				assert.equal(items?.length, maxScore);
				assert.equal(items?.filter((item) => item.correct).length, score);
			}
			assert.equal(compact.confidence, 70);
			assert.equal(compact.thinking, "My reasoning");
			if (input.answerType === "multi") assert.deepEqual(compact.answers, [{ index: 1, label: "Alpha" }]);
			else assert.deepEqual(compact.response, response);
		});
	}
	for (const answerType of ["short_text", "formula", "code", "sketch"] as const) {
		it(`${answerType} requests model judging and drops stale input when learner chooses don't know`, () => {
			const input = { question: "Show your work", explanation: "Reference", answerType, referenceAnswer: "Reference and criteria" };
			const response = answerType === "sketch" ? { sketch: { mimeType: "image/png" as const, data: "cGljdHVyZQ==", width: 960, height: 540 } } : { text: "  learner\n    text\n" };
			const graded = answer(input, response);
			const compact = compactAnswerForModel(graded);
			assert.equal(compact.correct, undefined);
			assert.match(String(compact.grading), /committed referenceAnswer/);
			if (answerType === "sketch") assert.deepEqual(compact.response, { sketch: { attachedImage: true, mimeType: "image/png", width: 960, height: 540 } });
			else assert.equal(compact.text, graded.text);
			const skipped = answer(input, { ...response, dontKnow: true, confidence: 100 });
			assert.equal(skipped.response, undefined);
			assert.equal(compactAnswerForModel(skipped).response, undefined);
		});
	}
});

describe("flat answer authoring contracts", () => {
	it("uses flat string enums and adds no union beyond the existing choice union", () => {
		assert.equal(quizInputBase.properties.answerType.type, "string");
		assert.equal(quizInputBase.properties.sketchBackground.type, "string");
		const schema = JSON.stringify(quizInputBase);
		assert.equal((schema.match(/"anyOf"/g) || []).length, 1);
		assert.equal(schema.includes('"oneOf"'), false);
		assert.equal(Value.Check(quizInputBase, { ...numeric, answerType: "unknown" }), false);
		assert.equal(Value.Check(quizInputBase, { ...numeric, numericAnswer: "100" }), false);
	});
	for (const input of [numeric, ordering, matching, blanks, choice, { ...choice, answerType: "single", correctAnswer: "a" }]) {
		it(`${input.answerType} survives structure, refinement and persisted display parse`, () => {
			assert.equal(Value.Check(quizInputBase, input), true);
			assert.deepEqual(quizInputProblems(input), []);
			assert.equal(parseQuizInput(input)!.answerType, input.answerType);
		});
	}
	it("requires a tolerance and rejects negatives, nonfinite values and relative-only zero", () => {
		for (const input of [
			{ ...numeric, numericAnswer: undefined }, { ...numeric, numericAnswer: Infinity },
			{ ...numeric, absoluteTolerance: undefined, relativeTolerance: undefined },
			{ ...numeric, absoluteTolerance: -1 }, { ...numeric, relativeTolerance: -0.1 },
			{ ...numeric, relativeTolerance: Infinity }, { ...numeric, numericAnswer: 0, absoluteTolerance: undefined },
			{ ...numeric, unit: " " },
		]) assert.ok(quizInputProblems(input).length > 0);
		assert.deepEqual(quizInputProblems({ ...numeric, numericAnswer: 0, absoluteTolerance: 0 }), []);
		assert.equal(Value.Check(quizInputBase, { ...numeric, absoluteTolerance: -1 }), false);
		assert.equal(parseQuizInput({ ...numeric, absoluteTolerance: undefined, relativeTolerance: undefined }), undefined);
	});
	it("requires exact ordering permutations and distinct normalized option keys", () => {
		for (const correctOrder of [undefined, ["a", "b"], ["a", "a", "c"], ["a", "b", "d"]]) assert.ok(quizInputProblems({ ...ordering, correctOrder }).length > 0);
		assert.ok(quizInputProblems({ ...ordering, options: [{ label: "A", value: " a " }, { label: "B", value: "a" }] }).length > 0);
		assert.ok(quizInputProblems({ ...ordering, options: [{ label: " " }, { label: "B" }] }).length > 0);
		assert.equal(Value.Check(quizInputBase, { ...ordering, options: [{ label: "A" }] }), false);
	});
	it("requires a full matching bijection on distinct keys", () => {
		for (const matchingPairs of [undefined, matching.matchingPairs!.slice(0, 2), [{ left: "a", right: "1" }, { left: "b", right: "1" }, { left: "c", right: "3" }], [{ left: "a", right: "1" }, { left: "a", right: "2" }, { left: "c", right: "3" }]]) assert.ok(quizInputProblems({ ...matching, matchingPairs }).length > 0);
		assert.ok(quizInputProblems({ ...matching, rightOptions: [{ label: "1" }] }).length > 0);
		assert.equal(Value.Check(quizInputBase, { ...matching, matchingPairs: [{ left: 1, right: "2" }] }), false);
	});
	it("requires exact placeholder coverage and nonempty accepted answers", () => {
		for (const input of [
			{ ...blanks, question: "No placeholders" }, { ...blanks, blanks: undefined },
			{ ...blanks, blanks: [{ id: "1", answers: ["A"] }] },
			{ ...blanks, blanks: [...blanks.blanks!, { id: "1", answers: ["A"] }] },
			{ ...blanks, blanks: [...blanks.blanks!, { id: "3", answers: ["C"] }] },
			{ ...blanks, blanks: [{ id: "1", answers: [" "] }, { id: "2", answers: ["B"] }] },
		]) assert.ok(quizInputProblems(input).length > 0);
		assert.equal(Value.Check(quizInputBase, { ...blanks, blanks: [{ id: "1", answers: [] }] }), false);
	});
	it("single retains the single-answer rule, while explicit multi implies multiSelect", () => {
		assert.deepEqual(quizInputProblems(choice), []);
		assert.ok(quizInputProblems({ ...choice, answerType: "single" }).length > 0);
		assert.ok(quizInputProblems({ ...choice, answerType: undefined }).length > 0);
		assert.ok(quizInputProblems({ ...choice, correctAnswer: undefined }).length > 0);
	});
});

describe("numeric grading and readiness", () => {
	it("accepts either tolerance, inclusive boundary and trimmed case-sensitive unit", () => {
		const result = answer(numeric, { numericValue: 102, unit: " m ", confidence: 90 });
		assert.equal(result.correct, true);
		assert.equal(result.assessment!.score, 1);
		assert.equal(result.confidence, 90);
		assert.equal(answer(numeric, { numericValue: 102.01, unit: "m" }).correct, false);
		assert.equal(answer({ ...numeric, absoluteTolerance: 5 }, { numericValue: 104, unit: "m" }).correct, true);
		assert.equal(answer({ ...numeric, absoluteTolerance: undefined }, { numericValue: 98, unit: "m" }).correct, true);
		assert.equal(answer({ ...numeric, numericAnswer: 1, absoluteTolerance: 0.02, relativeTolerance: undefined }, { numericValue: 1.02, unit: "m" }).correct, true);
		assert.equal(answer({ ...numeric, numericAnswer: 1, absoluteTolerance: 0, relativeTolerance: undefined }, { numericValue: 1 + Number.EPSILON, unit: "m" }).correct, false);
	});
	it("reports learner and expected values, numeric percent deviation and unit error", () => {
		const result = answer(numeric, { numericValue: 110, unit: "cm" });
		assert.equal(result.correct, false);
		assert.match(result.assessment!.feedback.join(" "), /Learner: 110 cm; expected: 100 m.*percent deviation: 10%/);
		assert.match(result.assessment!.feedback.join(" "), /Unit mismatch/);
		assert.equal(answer(numeric, { numericValue: 100, unit: "cm" }).correct, false);
		assert.equal(answer({ ...numeric, unit: "MPa" }, { numericValue: 100, unit: "mPa" }).correct, false);
	});
	it("handles negative and zero expected values and rejects empty/nonfinite learner input", () => {
		assert.equal(answer({ ...numeric, numericAnswer: -100 }, { numericValue: -102, unit: "m" }).correct, true);
		assert.equal(answer({ ...numeric, numericAnswer: 0, absoluteTolerance: 1 }, { numericValue: 1, unit: "m" }).correct, true);
		for (const response of [{}, { numericValue: NaN, unit: "m" }, { numericValue: Infinity, unit: "m" }, { numericValue: 0 }, { numericValue: 0, unit: " " }]) assert.equal(isAnswerReady(numeric, response), false);
		assert.equal(isAnswerReady(numeric, { numericValue: 0, unit: "m" }), true);
		assert.equal(isAnswerReady({ ...numeric, unit: undefined }, { numericValue: 0 }), true);
	});
});

describe("structured partial grading", () => {
	it("multi scores correct minus incorrect selections with zero floor and snapshots choice labels", () => {
		assert.equal(answer(choice, { values: ["a", "b"] }).correct, true);
		assert.equal(answer(choice, { values: ["a"] }).assessment!.score, 1);
		const partial = answer(choice, { values: ["a", "b", "c"] });
		assert.equal(partial.correct, false);
		assert.equal(partial.assessment!.score, 1);
		assert.equal(partial.assessment!.maxScore, 2);
		assert.match(partial.assessment!.feedback.join(" "), /Incorrect selection: Gamma/);
		assert.equal(answer(choice, { values: ["c"] }).assessment!.score, 0);
		assert.match(answer(choice, { values: ["a"] }).assessment!.feedback.join(" "), /Missing selection: Beta/);
		assert.deepEqual(partial.answers.map((a) => a.label), ["Alpha", "Beta", "Gamma"]);
		assert.equal(answer({ ...choice, answerType: "single", correctAnswer: "a" }, { values: ["a"] }).correct, true);
	});
	it("ordering scores placements and states misplaced count with learner/expected labels", () => {
		assert.equal(answer(ordering, { orderedValues: ["a", "b", "c"] }).correct, true);
		const partial = answer(ordering, { orderedValues: ["b", "a", "c"] });
		assert.equal(partial.correct, false);
		assert.deepEqual([partial.assessment!.score, partial.assessment!.maxScore], [1, 3]);
		assert.match(partial.assessment!.feedback.join(" "), /2 misplaced.*learner "Beta"; expected "Alpha"/);
		for (const orderedValues of [undefined, ["a", "b"], ["a", "a", "c"], ["a", "b", "d"]]) assert.equal(isAnswerReady(ordering, { orderedValues }), false);
		assert.equal(isAnswerReady(ordering, { orderedValues: ["b", "a", "c"] }), true);
		assert.equal(answer(ordering, { orderedValues: ["a", "b", "c", "a"] }).correct, false);
	});
	it("matching scores pairs and requires every left and right item for readiness", () => {
		assert.equal(answer(matching, { matches: matching.matchingPairs }).correct, true);
		const pairs = [{ left: "a", right: "2" }, { left: "b", right: "1" }, { left: "c", right: "3" }];
		const partial = answer(matching, { matches: pairs });
		assert.deepEqual([partial.assessment!.score, partial.assessment!.maxScore], [1, 3]);
		assert.match(partial.assessment!.feedback.join(" "), /Alpha: learner "Two"; expected "One". Incorrect match/);
		assert.equal(isAnswerReady(matching, { matches: pairs }), true);
		assert.equal(isAnswerReady(matching, { matches: pairs.slice(0, 2) }), false);
		assert.equal(isAnswerReady(matching, { matches: [...pairs.slice(0, 2), { left: "c", right: "1" }] }), false);
	});
	it("blanks trim and ignore case, grade accepted alternatives and report specific errors", () => {
		const correct = { blanks: [{ id: "1", value: " a " }, { id: "2", value: " BETA " }] };
		assert.equal(answer(blanks, correct).correct, true);
		assert.equal(isAnswerReady(blanks, correct), true);
		const partial = answer(blanks, { blanks: [{ id: "1", value: "Alpha" }, { id: "2", value: "wrong" }] });
		assert.deepEqual([partial.assessment!.score, partial.assessment!.maxScore], [1, 2]);
		assert.match(partial.assessment!.feedback.join(" "), /Blank \{\{2\}\}: learner "wrong"; expected "Beta". Incorrect blank/);
		for (const response of [{}, { blanks: [{ id: "1", value: "A" }] }, { blanks: [{ id: "1", value: "A" }, { id: "2", value: " " }] }, { blanks: [{ id: "1", value: "A" }, { id: "1", value: "B" }] }]) assert.equal(isAnswerReady(blanks, response), false);
	});
	for (const input of [numeric, ordering, matching, blanks, choice]) {
		it(`${input.answerType} dontKnow is zero and carries no confidence`, () => {
			const result = answer(input, { dontKnow: true, confidence: 100 });
			assert.equal(result.correct, false);
			assert.equal(result.assessment!.score, 0);
			assert.equal(result.confidence, undefined);
		});
	}
});

for (const answerType of ["short_text", "formula", "code", "sketch"] as const) {
	describe(`${answerType} model grading`, () => {
		const input: QuizAnswerSpec = { answerType, question: "Explain or draw.", explanation: "Explanation stays separate.", referenceAnswer: "Reference plus criteria.", ...(answerType === "code" ? { language: "python" } : {}), ...(answerType === "sketch" ? { sketchBackground: "axes" } : {}) };
		const response: AnswerRequest = answerType === "sketch" ? { sketch: { mimeType: "image/png", data: "aW1hZ2U=", width: 960, height: 540 } } : { text: "  learner\n    response\n" };
		it("validates reference at authoring boundary and persisted parse", () => {
			assert.equal(Value.Check(quizInputBase, input), true);
			assert.deepEqual(quizInputProblems(input), []);
			assert.ok(parseQuizInput(input));
			for (const referenceAnswer of [undefined, "", "   "]) {
				assert.ok(quizInputProblems({ ...input, referenceAnswer }).length > 0);
				assert.equal(parseQuizInput({ ...input, referenceAnswer }), undefined);
			}
			assert.equal(Value.Check(quizInputBase, { ...input, sketchBackground: "dots" }), false);
		});
		it("preserves response/reference with no client verdict or assessment", () => {
			const result = answer(input, { ...response, confidence: 70 });
			assert.equal(result.answerType, answerType);
			assert.equal(result.correct, undefined);
			assert.equal(result.assessment, undefined);
			assert.equal(result.committed, input.referenceAnswer);
			assert.equal(result.explanation, input.explanation);
			assert.deepEqual(result.response, { ...response, confidence: 70 });
			if (answerType !== "sketch") assert.equal(result.text, response.text);
			assert.equal(isAnswerReady(input, response), true);
			assert.equal(isAnswerReady(input, {}), false);
			assert.equal(isAnswerReady(input, { text: " \n " }), false);
		});
		it("dontKnow remains unanswered and model graded without confidence", () => {
			const result = answer(input, { dontKnow: true, confidence: 100 });
			assert.equal(result.correct, undefined);
			assert.equal(result.confidence, undefined);
			assert.equal(result.text, undefined);
			assert.equal(result.committed, input.referenceAnswer);
		});
	});
}
