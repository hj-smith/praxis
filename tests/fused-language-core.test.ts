import assert from "node:assert/strict";
import { it } from "node:test";
import { Value } from "typebox/value";
import {
	buildAnswer, compactAnswerForModel, isAnswerReady, quizInputBase, quizInputProblems,
	type QuestionData,
} from "../src/core/question-core.ts";
import { chatStore } from "../src/store/chats.ts";
import { isLanguageContext } from "../src/core/contracts/language.ts";
import { sceneStateOf } from "../src/core/scene.ts";
import { reviewEventsOf, reviewSnapshot } from "../src/core/review.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { projectView } from "../src/core/view.ts";

import { scenePose, sceneSpec, toolPair } from "./helpers/scene.ts";

it("language context persists on records and list summaries; ordinary chats omit it", () => {
	const language = { target: "es", native: "zh-CN" };
	assert.equal(isLanguageContext(language), true);
	assert.equal(isLanguageContext({ target: "not a tag", native: "zh-CN" }), false);
	const chat = chatStore.createChat("餐馆", undefined, language);
	assert.deepEqual(chatStore.getChat(chat.id)!.language, language);
	assert.deepEqual(chatStore.listChats().find((row) => row.id === chat.id)!.language, language);
	assert.equal(chatStore.createChat("ordinary").language, undefined);
});

it("spoken authoring requires a reference; expected is optional; quiz and probe share the schema", () => {
	const input = { question: "告知人数", answerType: "spoken", explanation: "人数表达", referenceAnswer: "State four people" };
	assert.equal(Value.Check(quizInputBase, input), true);
	assert.deepEqual(quizInputProblems(input), []);
	assert.match(quizInputProblems({ ...input, referenceAnswer: undefined })[0]!, /referenceAnswer/);
	assert.deepEqual(quizInputProblems({ ...input, expected: "Somos cuatro." }), []);
});

it("spoken answers retain channel and transcript without grading acoustic notes", () => {
	const input = {
		question: "说出有四位", answerType: "spoken", explanation: "解释", referenceAnswer: "人数四位",
		expected: "Somos cuatro.",
	};
	const data: QuestionData = {
		id: "q", kind: "quiz", question: input.question, mode: "text", options: [],
		answerType: "spoken", answerSpec: input, createdAt: "2026-11-09",
	};
	const spoken = {
		transcript: "Somos cuatro", via: "speech" as const,
		assessment: { textAgreement: 90, weakWords: [{ word: "cuatro", score: 4 }] },
	};
	assert.equal(isAnswerReady(input, { spoken }), true);
	assert.equal(isAnswerReady(input, { spoken: { ...spoken, transcript: " " } }), false);
	const answer = buildAnswer(data, { spoken }, "probe");
	assert.deepEqual(answer.spoken, spoken);
	assert.equal(answer.correct, undefined);
	assert.equal(answer.assessment, undefined);
	const model = compactAnswerForModel(answer);
	assert.match(String(model.spoken), /recognition errors/);
	assert.match(String(model.spoken), /Channel: speech/);
	assert.match(String(model.spoken), /Reference utterance: Somos cuatro/);
	assert.match(String(model.spoken), /UNCALIBRATED.*NOT a score/);
	const typed = compactAnswerForModel(buildAnswer(data, { spoken: { transcript: "Cuatro", via: "typed" } }));
	assert.match(String(typed.spoken), /Channel: typed/);
});

it("sceneStateOf folds opening, hold, advance, goal completion and clean conclude", () => {
	const messages = scenePose();
	assert.equal(sceneStateOf([], "missing"), null);
	assert.equal(sceneStateOf(messages, "scene_p")!.activeBeat, "people");
	const line = (details: object): LhMessage => ({
		id: `line_${messages.length}`, role: "custom", customType: "scene-line", content: "", display: false,
		details: { problemCallId: "scene_p", ...details }, timestamp: 2,
	});
	messages.push(line({ role: "character", speaker: "host", text: "¿Cuántos?", beat: "people", beatStatus: "hold" }));
	assert.equal(sceneStateOf(messages, "scene_p")!.activeBeat, "people");
	messages.push(line({ role: "learner", text: "Somos cuatro", via: "speech", beat: "people" }));
	messages.push(line({ role: "character", speaker: "host", text: "Pasen.", beat: "people", beatStatus: "advance" }));
	assert.deepEqual(sceneStateOf(messages, "scene_p")!.goalsDone, [true, false]);
	messages.push(line({ role: "learner", text: "Agua", via: "typed", beat: "drink" }));
	messages.push(line({ role: "character", speaker: "waiter", text: "Claro.", beat: "drink", beatStatus: "done" }));
	assert.equal(sceneStateOf(messages, "scene_p")!.finished, true);
	assert.equal(sceneStateOf(messages, "scene_p")!.activeBeat, null);
	messages.push(...toolPair("conclude", "c", { outcome: "solved", rung: null }, 10));
	assert.equal(sceneStateOf(messages, "scene_p")!.concluded, true);
	const parts = projectView(messages).flatMap((m) => m.parts);
	assert.equal(parts.find((part) => part.type === "tool-problem")!.scene!.finished, true);
	assert.equal(parts.find((part) => part.type === "tool-conclude")!.scene!.concluded, true);
	assert.deepEqual(reviewEventsOf("p", messages).map((event) => [event.nodeId, event.channel]), [
		["n_count", "spoken"], ["n_order", "typed"],
	]);
});

it("review groups use the earliest language provenance and keep knowledge first", () => {
	const date = "2026-11-01T00:00:00Z";
	const makeNode = (id: string, sources: string[]) => ({
		id, name: id, statement: id, aliases: [], createdAt: date,
		provenance: sources.map((chatId) => ({ chatId, messageId: "m" })),
	});
	const snapshot = reviewSnapshot([
		makeNode("plain", ["knowledge"]), makeNode("spanish", ["late", "early"]), makeNode("japanese", ["ja"]),
	], [
		{ id: "late", language: { target: "en", native: "zh-CN" }, createdAt: "2026-11-03", messages: [] },
		{ id: "early", language: { target: "es", native: "zh-CN" }, createdAt: date, messages: [] },
		{ id: "ja", language: { target: "ja", native: "en" }, createdAt: date, messages: [] },
	], Date.parse("2026-11-09"));
	assert.deepEqual(snapshot.groups.map((g) => [g.key, g.due]), [["knowledge", 1], ["lang:es", 1], ["lang:ja", 1]]);
	assert.deepEqual(snapshot.sessionPicks.map((p) => p.id), ["plain"]);
	assert.deepEqual(snapshot.groups[1]!.picks[0]!.language, { target: "es", native: "zh-CN" });
});

it("review retains last channel per proposition and falls through an empty knowledge group", () => {
	const messages = scenePose();
	messages.push({
		id: "voice", role: "custom", customType: "scene-line", content: "", display: false, timestamp: 1,
		details: { problemCallId: "scene_p", role: "learner", via: "speech", text: "Cuatro", beat: "people" },
	});
	messages.push(...toolPair("conclude", "c_review", { outcome: "solved", rung: null }, Date.parse("2026-11-03")));
	const snapshot = reviewSnapshot([{
		id: "n_count", name: "Counting", statement: "Count", aliases: [], createdAt: "2026-11-01",
		provenance: [{ chatId: "lesson", messageId: "m" }],
	}], [
		{ id: "lesson", language: { target: "es", native: "en" }, createdAt: "2026-11-01", messages: [] },
		{ id: "practice", kind: "practice", messages },
	], Date.parse("2026-12-01"));
	assert.equal(snapshot.scheduled[0]!.lastChannel, "spoken");
	assert.equal(snapshot.groups[0]!.picks.length, 0);
	assert.equal(snapshot.sessionPicks[0]!.id, "n_count");
	assert.equal(snapshot.groups[1]!.key, "lang:es");
	const heard = [
		...toolPair("problem", "heard_p", { mode: "recall", target: ["n_count"], statement: "```listen\n¿Cuántos?\n```" }),
		...toolPair("conclude", "heard_c", { outcome: "solved", rung: null }),
	];
	assert.equal(reviewEventsOf("heard", heard)[0]!.channel, "heard");
});

it("sceneStateOf ignores refused poses and refused conclusions", () => {
	const refused = scenePose();
	const result = refused[1]!;
	if (result.role !== "toolResult") throw new Error("fixture");
	result.isError = true;
	assert.equal(sceneStateOf(refused, "scene_p"), null);
	const messages = scenePose();
	const conclusion = toolPair("conclude", "failed_conclusion", { outcome: "solved", rung: null });
	if (conclusion[1]!.role !== "toolResult") throw new Error("fixture");
	conclusion[1]!.isError = true;
	assert.equal(sceneStateOf([...messages, ...conclusion], "scene_p")!.concluded, false);
	assert.deepEqual(sceneStateOf(messages, "scene_p")!.spec, sceneSpec);
});


