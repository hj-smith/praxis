import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
	createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage, type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { createMemoryCliSessionStore, configureCliSessionStore, getCliSessionStore } from "../src/agent/cli-sessions.ts";
import { piEngineForSpec, type PiEngine } from "../src/agent/models.ts";
import { newMessageId, type LhMessage } from "../src/core/native-messages.ts";
import { buildAnswer, toClientQuestion } from "../src/core/question-core.ts";
import { questionDataFor } from "../src/core/question-data.ts";
import { resolveConversationSpec } from "../src/core/settings-resolution.ts";
import { emit } from "../src/core/events.ts";
import { emptyLessonMemory } from "../src/core/lesson-memory.ts";
import { ensureQuestionPreparation, handleChatInput, lessonQuestionNudge, turnFollowsLearnerAnswer } from "../src/server/chat-handler.ts";
import { beginTurn, endTurn } from "../src/server/turn-liveness.ts";
import {
	awaitPreparedPrediction, hasPredictPrep, invalidatePredictPrep, pendingPrediction, predictionSnapshot, schedulePredictPrep, takePreparedPrediction,
	validatePreparedPrediction, verifiedPredictionAnswer,
} from "../src/server/predict-prep.ts";
import { effectiveSettings } from "../src/server/stores.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";
import { settingsStore } from "../src/store/settings.ts";
import { recentTeachingTimings } from "../src/server/teaching-timing.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const nodeId = "boundary";
const predict = {
	type: "predict", nodeId, question: "哪一侧满足判据？",
	options: [{ label: "乙侧", value: "right", feedback: "乙侧满足边界条件。" }, { label: "甲侧", value: "wrong", feedback: "甲侧缺少边界条件。" }],
	correctAnswer: "right", explanation: "边界条件决定结果。",
} as const;
const check = { ...predict, type: "check", question: "条件互换后如何判断？" };
const material = { explanation: "判断正确。只在边界条件成立时才能使用这条判据。", assumptions: ["条件独立"], checkQuiz: check };
const ready = validatePreparedPrediction(material, nodeId)!;

function fixture(model = { provider: "openrouter", id: "openrouter/free" }, quiz: Parameters<typeof fauxToolCall>[1] = predict) {
	const chat = chatStore.createChat("预测题测试");
	chatStore.saveSettings(chat.id, { model, thinkingLevel: "off" });
	chatStore.saveTree(chat.id, { version: 1, nodes: [{ id: nodeId, title: "边界" }, { id: "transfer", title: "迁移" }], edges: [] });
	const toolCallId = "call_predict";
	const assistant = (content: AssistantMessage["content"]): LhMessage =>
		({ ...fauxAssistantMessage(content, { stopReason: "toolUse" }), id: newMessageId() } as LhMessage);
	chatStore.saveMessages(chat.id, [
		assistant([fauxToolCall("probe_done", { assessment: "可以开始讲课" }, { id: "probe-done" })]),
		{ id: newMessageId(), role: "toolResult", toolName: "probe_done", toolCallId: "probe-done", content: [], details: { ok: true }, isError: false, timestamp: Date.now() },
		assistant([fauxToolCall("quiz", quiz, { id: toolCallId })]),
	]);
	const record = chatStore.getChat(chat.id)!;
	const engine = piEngineForSpec(resolveConversationSpec(record.settings, effectiveSettings().models.strong)!);
	const prediction = pendingPrediction(record)!;
	const question = questionDataFor(toolCallId, "quiz", prediction.quiz);
	const answer = buildAnswer(question, question.answerType === "numeric"
		? { numericValue: 10, unit: "%", confidence: 70 } : { values: ["right"], confidence: 80 }, "quiz");
	return { answer, engine, prediction, question, record, toolCallId };
}

function scripted(steps: FauxResponseStep[]) {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" };
	return (options: Parameters<NonNullable<Parameters<typeof handleChatInput>[2]>>[0]) =>
		createTeacherAgent({ chatId: options.chatId!, chatStore, jobStore, spawn: () => {} }, { ...options, engine });
}

async function preload(data: ReturnType<typeof fixture>) {
	const { record, prediction, engine } = data;
	const snapshot = predictionSnapshot(record, prediction, engine);
	let generated = false;
	schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async () => { generated = true; return ready; }, 1);
	while (!generated) await wait(1);
	await wait(1);
	return snapshot;
}

test("option feedback follows stable values and is omitted from the pending client payload", () => {
	const { question } = fixture();
	const answer = buildAnswer(question, { values: ["wrong"] }, "quiz");
	assert.equal(answer.optionFeedback, "甲侧缺少边界条件。");
	assert.equal(answer.options?.find((option) => option.label === "乙侧")?.feedback, "乙侧满足边界条件。");
	assert.ok(toClientQuestion(question).options.every((option) => !Object.hasOwn(option, "feedback")));
});

test("a prepared check must be valid and remain at the prediction station", () => {
	assert.ok(ready);
	assert.equal(validatePreparedPrediction({ ...material, checkQuiz: { ...check, correctAnswer: "missing" } }, nodeId), undefined);
	assert.equal(validatePreparedPrediction({ ...material, checkQuiz: { ...check, nodeId: "other" } }, nodeId), undefined);
});

test("direct delivery regrades stable values and rejects thoughts, low confidence, skips and rechecks", () => {
	const { record, prediction, answer } = fixture();
	assert.equal(verifiedPredictionAnswer(record, prediction, { ...answer, correct: false })?.correct, true);
	for (const invalid of [
		{ thinking: "有一点推理" }, { reasoning: "legacy reasoning" }, { readingThinking: "读的时候想到" },
		{ confidence: 50 }, { confidence: undefined }, { dontKnow: true },
		{ answers: [{ ...answer.answers[0]!, value: "wrong" }], correct: true },
	]) assert.equal(verifiedPredictionAnswer(record, prediction, { ...answer, ...invalid }), undefined);
});

test("a changed side-chat count, model, effort, memory or compaction drops the cached result", async () => {
	const data = fixture();
	for (const change of [{ sideChatCount: 2 }, { modelKey: "new" }, { thinkingLevel: "high" }, { memoryVersion: "new" }, { compactionId: "new" }]) {
		const snapshot = await preload(data);
		assert.equal(takePreparedPrediction({ ...snapshot, ...change }), undefined);
		assert.equal(takePreparedPrediction(snapshot), undefined);
	}
});

test("first response shows a real answer and pending check with no model call or cursor rewrite", async () => {
	const data = fixture();
	await preload(data);
	const previous = getCliSessionStore();
	const cursors = createMemoryCliSessionStore();
	configureCliSessionStore(cursors);
	const before = { provider: "claude-code", key: data.record.id, cliSessionId: "main", model: "main", configHash: "config", messageHashes: ["hash"], updatedAt: 0 } as const;
	const cursor = { ...before, messageHashes: [...before.messageHashes] };
	cursors.set(cursor);
	try {
		const response = await handleChatInput(data.record.id, { type: "answer", toolCallId: data.toolCallId, answer: data.answer },
			() => assert.fail("the main teacher must not dispatch on a verified fast response"));
		assert.equal(response.status, 200);
		assert.match(await response.text(), /turn-settled/);
		const saved = chatStore.getChat(data.record.id)!;
		const last = saved.messages.at(-1);
		assert.equal(last?.role, "assistant");
		assert.equal(last?.content[0]?.type === "text" && last.content[0].text, material.explanation);
		assert.equal(last?.content[1]?.type === "toolCall" && last.content[1].arguments.type, "check");
		assert.deepEqual(cursors.get("claude-code", data.record.id), cursor);
	} finally {
		invalidatePredictPrep(data.record.id);
		configureCliSessionStore(previous);
	}
});

test("Neon consumes prepared material directly and sees both answers and the new check on its next turn", async (t) => {
	const previous = process.env.PRAXIS_ANTIGRAVITY_BIN;
	process.env.PRAXIS_ANTIGRAVITY_BIN = process.execPath;
	t.after(() => {
		if (previous === undefined) delete process.env.PRAXIS_ANTIGRAVITY_BIN;
		else process.env.PRAXIS_ANTIGRAVITY_BIN = previous;
	});
	t.mock.method(settingsStore, "readSettings", () => ({ antigravity: { enabled: true }, agent: { predictPrep: true } }));
	const data = fixture({ provider: "antigravity", id: "gemini-4-neon" });
	await preload(data);
	const response = await handleChatInput(data.record.id, { type: "answer", toolCallId: data.toolCallId,
		answer: { ...data.answer, confidence: 90 } }, () => assert.fail("unexpected teacher dispatch"));
	assert.equal(response.status, 200);
	assert.equal(recentTeachingTimings().at(-1)?.predictPrep, "direct");
	invalidatePredictPrep(data.record.id);
	const reply = chatStore.getChat(data.record.id)!.messages.at(-1);
	assert.ok(reply?.role === "assistant" && reply.provider === "antigravity");
	const call = reply.content[1];
	assert.ok(call?.type === "toolCall" && call.arguments.type === "check");
	const answer = buildAnswer(questionDataFor(call.id, "quiz", check), { values: ["right"], confidence: 90 }, "quiz");
	let requests = 0;
	const factory = scripted([(context) => {
		requests++;
		const input = JSON.stringify(context.messages);
		assert.ok(input.includes(material.explanation) && input.includes(check.question));
		const results = context.messages.filter((message) => message.role === "toolResult");
		assert.deepEqual(results.slice(-2).map((result) => result.toolCallId), [data.toolCallId, call.id]);
		return fauxAssistantMessage([fauxText("互换后判断正确，本站已经讲完。")]);
	}]);
	const next = await handleChatInput(data.record.id, { type: "answer", toolCallId: call.id, answer }, factory, undefined, async () => []);
	assert.equal(next.status, 200);
	const handle = runningTurn(data.record.id);
	if (handle) await new Response(handle.subscribe()).text();
	assert.equal(requests, 1);
	const last = chatStore.getChat(data.record.id)!.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.content[0]?.type === "text" && last.content[0].text.includes("互换后判断正确"));
});

const numeric = { type: "check", nodeId, question: "占比是多少？", answerType: "numeric", numericAnswer: 10,
	absoluteTolerance: 0.01, unit: "%", explanation: "十分之一。" };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const misconception = { id: "m1", summary: "边界", learnerQuote: "乙", appearedAt: "1", updatedAt: "1", status: "open" } as const;

test("freezing another station preserves running and ready preparation across repeated opens", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { record, prediction, engine, toolCallId } = fixture();
	const memory = emptyLessonMemory("1");
	record.memory = memory;
	memory.misconceptions.push({ ...misconception, nodeId: "transfer" }, { ...misconception, id: "z" }, { ...misconception, id: "a", nodeId });
	const current = () => predictionSnapshot(record, prediction, engine);
	const snapshot = current();
	let signal!: AbortSignal;
	schedulePredictPrep(record, prediction, engine, current, () => true, async (_r, _p, _e, abort) => {
		signal = abort;
		return ready;
	});
	t.mock.timers.tick(0);
	memory.updatedAt = "2";
	memory.stationSummaries.push({ nodeId: "transfer", title: "迁移", covered: "条件", frozenAt: "2" });
	memory.misconceptions[0]!.status = "recheck";
	memory.misconceptions.reverse();
	emit("record-changed", { chatId: record.id });
	ensureQuestionPreparation(record);
	assert.equal(signal.aborted, false);
	await flush();
	memory.updatedAt = "3";
	memory.misconceptions.at(-1)!.updatedAt = "3";
	emit("record-changed", { chatId: record.id });
	ensureQuestionPreparation(record);
	assert.deepEqual(current(), snapshot);
	assert.equal(takePreparedPrediction(current()), ready);
	assert.equal(hasPredictPrep(record.id, toolCallId), false);
});

test("current and global misconceptions and tree revisions immediately cancel preparation", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const change of ["station", "global", "updated", "tree"]) {
		const { record, prediction, engine, toolCallId, answer } = fixture();
		const memory = emptyLessonMemory();
		record.memory = memory;
		memory.misconceptions.push({ ...misconception, nodeId });
		const current = () => predictionSnapshot(record, prediction, engine);
		let signal!: AbortSignal;
		schedulePredictPrep(record, prediction, engine, current, () => true, async (_r, _p, _e, abort) => {
			signal = abort;
			return ready;
		});
		t.mock.timers.tick(0);
		if (change === "tree") record.tree!.version++;
		else if (change === "updated") memory.misconceptions[0]!.updatedAt = "2";
		else if (change === "global") memory.misconceptions.push({ ...misconception, id: "g", status: "recheck" });
		else memory.misconceptions[0]!.status = "recheck";
		emit("record-changed", { chatId: record.id });
		assert.equal(signal.aborted, true);
		assert.equal(hasPredictPrep(record.id, toolCallId), false);
		if (change === "station" || change === "global") assert.equal(verifiedPredictionAnswer(record, prediction, answer), undefined);
		await flush();
	}
});

test("reopening an idle predict or check schedules only the pending tool call", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const quiz of [predict, check]) {
		const { record, toolCallId } = fixture(undefined, quiz);
		beginTurn(record.id);
		ensureQuestionPreparation(record);
		endTurn(record.id);
		assert.equal(hasPredictPrep(record.id, toolCallId), false);
		ensureQuestionPreparation(record);
		assert.equal(hasPredictPrep(record.id, toolCallId), true);
		assert.equal(hasPredictPrep(record.id, "another"), false);
		invalidatePredictPrep(record.id);
	}
});

test("check quizzes use the plan tree and allow either follow-up type at another station", async () => {
	for (const [quiz, next] of [[numeric, predict], [check, check]] as const) {
		const { record, prediction, answer } = fixture(undefined, quiz);
		assert.equal(verifiedPredictionAnswer(record, prediction, answer)?.correct, true);
		const faux = createFauxCore({});
		let prompt = "";
		faux.setResponses([(context) => {
			prompt = JSON.stringify(context.messages);
			return fauxAssistantMessage([fauxText(JSON.stringify({ ...material, checkQuiz: { ...next, nodeId: "transfer" } }))]);
		}]);
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" };
		const snapshot = predictionSnapshot(record, prediction, engine);
		schedulePredictPrep(record, prediction, engine, () => snapshot, () => true);
		await wait(5);
		const result = await awaitPreparedPrediction(snapshot);
		assert.match(prompt, /Plan Tree/);
		assert.equal(result?.checkQuiz.nodeId, "transfer");
		assert.equal(result?.checkQuiz.type, next.type);
		assert.equal(validatePreparedPrediction({ ...material, checkQuiz: { ...next, nodeId: "unknown" } }, nodeId, record.tree), undefined);
	}
});

test("check regrades numeric units, values and multi-select answers, skipping practice, text and probes", () => {
	const { record, prediction, answer } = fixture(undefined, numeric);
	for (const response of [{ numericValue: 10, unit: "kg" }, { numericValue: 11, unit: "%" }])
		assert.equal(verifiedPredictionAnswer(record, prediction, { ...answer, response, correct: true }), undefined);
	const multi = fixture(undefined, { ...check, answerType: "multi", correctAnswer: ["right", "wrong"] });
	const both = buildAnswer(multi.question, { values: ["wrong", "right"], confidence: 90 }, "quiz");
	assert.equal(verifiedPredictionAnswer(multi.record, multi.prediction, both)?.correct, true);
	assert.equal(verifiedPredictionAnswer(multi.record, multi.prediction, multi.answer), undefined);
	assert.equal(pendingPrediction({ ...record, kind: "practice" }), undefined);
	for (const tool of ["quiz", "probe"]) {
		const args = tool === "probe" ? check : { type: "check", nodeId, question: "说明原因", answerType: "short_text",
			referenceAnswer: "边界条件", explanation: "边界条件决定结果。" };
		const message = { ...fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }), id: newMessageId() };
		assert.equal(pendingPrediction({ ...record, messages: [message] }), undefined);
	}
});

test("verified answers wait for the running generation and dispatch live only after 25 seconds", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const timeout of [false, true]) {
		const { record, prediction, engine, toolCallId, answer } = fixture(undefined, numeric);
		const snapshot = predictionSnapshot(record, prediction, engine);
		let signal!: AbortSignal;
		let finish!: () => void;
		schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async (_r, _p, _e, abort) => {
			signal = abort;
			await new Promise<void>((resolve) => { finish = resolve; });
			return ready;
		});
		t.mock.timers.tick(0);
		assert.equal(signal.aborted, false);
		let requests = 0;
		const factory = scripted([() => { requests++; return fauxAssistantMessage([fauxText("本课已经讲完。")]); }]);
		const response = handleChatInput(record.id, { type: "answer", toolCallId, answer }, factory, undefined, async () => []);
		await flush();
		t.mock.timers.tick(24_999);
		assert.equal(signal.aborted, false);
		if (timeout) t.mock.timers.tick(1);
		else finish();
		assert.equal((await response).status, 200);
		const handle = runningTurn(record.id);
		if (handle) await new Response(handle.subscribe()).text();
		assert.equal(requests, timeout ? 1 : 0);
		assert.equal(signal.aborted, timeout);
		assert.equal(recentTeachingTimings().at(-1)?.predictPrep, timeout ? "not-ready" : "direct");
		if (timeout) finish();
		invalidatePredictPrep(record.id);
		await flush();
	}
});

test("a canceled request or invalidated snapshot releases a waiter even if generation ignores abort", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const cancel of [true, false]) {
		const { record, prediction, engine } = fixture();
		const snapshot = predictionSnapshot(record, prediction, engine);
		const controller = new AbortController();
		let finish!: () => void;
		schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async () => {
			await new Promise<void>((resolve) => { finish = resolve; });
			return ready;
		});
		t.mock.timers.tick(0);
		const waiting = awaitPreparedPrediction(snapshot, 25_000, controller.signal);
		if (cancel) controller.abort();
		else invalidatePredictPrep(record.id);
		assert.equal(await waiting, undefined);
		finish();
		await flush();
		assert.equal(takePreparedPrediction(snapshot), undefined);
	}
});

test("prediction runs up to 120 seconds and a completed item expires 60 minutes after readiness", async (t) => {
	const { record, prediction, engine } = fixture();
	const snapshot = predictionSnapshot(record, prediction, engine);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let signal!: AbortSignal;
	schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async (_r, _p, _e, abort) => {
		signal = abort;
		await new Promise<void>((resolve) => abort.addEventListener("abort", () => resolve(), { once: true }));
		return ready;
	});
	t.mock.timers.tick(0);
	t.mock.timers.tick(119_999);
	assert.equal(signal.aborted, false);
	t.mock.timers.tick(1);
	assert.equal(signal.aborted, true);
	await flush();
	assert.equal(takePreparedPrediction(snapshot), undefined);
	for (const age of [60 * 60_000 - 1, 60 * 60_000]) {
		schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async () => ready);
		t.mock.timers.tick(0);
		await flush();
		t.mock.timers.tick(age);
		assert.equal(takePreparedPrediction(snapshot), age === 60 * 60_000 ? undefined : ready);
	}
});

test("answers with thoughts use the main teacher once and pass the prepared material", async () => {
	const data = fixture();
	await preload(data);
	let requests = 0;
	const factory = scripted([(context) => {
		requests++;
		const input = JSON.stringify(context.messages);
		assert.match(input, /学员原始思路/);
		assert.match(input, /Pre-prepared station teaching material/);
		return fauxAssistantMessage([fauxText("这一站已经讲完，可以自由提问。")]);
	}]);
	const response = await handleChatInput(data.record.id, { type: "answer", toolCallId: data.toolCallId,
		answer: { ...data.answer, thinking: "学员原始思路" } }, factory, undefined, async () => []);
	assert.equal(response.status, 200);
	const handle = runningTurn(data.record.id);
	if (handle) await new Response(handle.subscribe()).text();
	assert.equal(requests, 1);
});

test("wrong answers and thoughts skip waiting, cancel preparation and nudge a plain-text stop once", async () => {
	for (const endsWithQuiz of [true, false]) {
		const data = fixture();
		const snapshot = predictionSnapshot(data.record, data.prediction, data.engine);
		let signal: AbortSignal | undefined;
		schedulePredictPrep(data.record, data.prediction, data.engine, () => snapshot, () => true, async (_record, _prediction, _engine, abort) => {
			signal = abort;
			await new Promise<void>((resolve) => abort.addEventListener("abort", () => resolve(), { once: true }));
			return ready;
		}, 1);
		while (!signal) await wait(1);
		let requests = 0;
		const factory = scripted([
			(context) => {
				requests++;
				assert.doesNotMatch(JSON.stringify(context.messages), /Pre-prepared station teaching material/);
				return fauxAssistantMessage([fauxText("先用下面这道题检验这条判据的边界。")], { stopReason: "stop" });
			},
			(context) => {
				requests++;
				assert.match(JSON.stringify(context.messages), /请直接调用对应的出题工具/);
				return endsWithQuiz
					? fauxAssistantMessage([fauxToolCall("quiz", check, { id: "next-check" })], { stopReason: "toolUse" })
					: fauxAssistantMessage([fauxText("再用一道题检查。")], { stopReason: "stop" });
			},
		]);
		try {
			const response = await handleChatInput(data.record.id, { type: "answer", toolCallId: data.toolCallId,
				answer: endsWithQuiz ? { ...data.answer, thinking: "这是思路" }
					: buildAnswer(data.question, { values: ["wrong"], confidence: 90 }, "quiz") }, factory, undefined, async () => []);
			assert.equal(response.status, 200);
			const handle = runningTurn(data.record.id);
			if (handle) await new Response(handle.subscribe()).text();
			assert.ok(signal.aborted);
			assert.equal(requests, 2);
			const saved = chatStore.getChat(data.record.id)!;
			assert.equal(saved.messages.some((message) => message.role === "assistant" &&
				message.content.some((part) => part.type === "toolCall" && part.id === "next-check")), endsWithQuiz);
		} finally { invalidatePredictPrep(data.record.id); }
	}
});

test("retry and continue recover an answered tail after omitted failures and custom markers", () => {
	const marker = (customType: string): LhMessage => ({
		id: newMessageId(), role: "custom", customType, content: "", display: false, details: {}, timestamp: Date.now(),
	} as LhMessage);
	const result = (toolName: string, details: unknown = {}): LhMessage => ({
		id: newMessageId(), role: "toolResult", toolName, toolCallId: "answer-call", content: [], details, isError: false, timestamp: Date.now(),
	} as LhMessage);
	const omittedFailureTail = [result("quiz"), marker("teacher-continuation")];
	assert.equal(turnFollowsLearnerAnswer({ type: "retry" }, omittedFailureTail), true);
	assert.equal(turnFollowsLearnerAnswer({ type: "continue" }, omittedFailureTail), true);
	assert.equal(turnFollowsLearnerAnswer({ type: "retry" }, [result("other")]), false);
	assert.equal(turnFollowsLearnerAnswer({ type: "retry" }, [result("other"), marker("teacher-continuation")]), false);
	assert.equal(turnFollowsLearnerAnswer({ type: "retry" }, [result("other", { kind: "plugin-question" })]), true);
	assert.equal(turnFollowsLearnerAnswer({ type: "retry" }, [marker("thinking")]), true);
	assert.equal(turnFollowsLearnerAnswer({ type: "retry" }, [marker("plugin-problem-submission")]), true);
});

test("explicit Chinese question leads nudge even without a plan tree, while ordinary explanation does not", () => {
	const data = fixture();
	const record = { ...data.record, tree: undefined };
	for (const prose of [
		"开讲前，先用下面这道题做个预判。",
		"先判断下面这个场景。",
		"进入下一站前，先做个预判。",
		"下面用一道配对题……",
	]) {
		assert.equal(lessonQuestionNudge(record, fauxAssistantMessage([fauxText(prose)], { stopReason: "stop" }), false), true, prose);
	}
	for (const prose of [
		"先判断浓度高低，再把数值代进公式即可。",
		"这一步把浓度代入公式即可。",
	]) {
		assert.equal(lessonQuestionNudge(record, fauxAssistantMessage([fauxText(prose)], { stopReason: "stop" }), false), false, prose);
	}
});

test("plain text explicit leads auto-continue once, ordinary text and free-question closes do not", async () => {
	const cases = [
		{ prose: "开讲前，先用下面这道题做个预判。", requests: 2 },
		{ prose: "先判断浓度高低，再把数值代进公式即可。", requests: 1 },
		{ prose: "本节讲完，可以自由提问。", requests: 1 },
	] as const;
	for (const current of cases) {
		const data = fixture();
		let requests = 0;
		const factory = scripted([
			() => {
				requests++;
				return fauxAssistantMessage([fauxText(current.prose)], { stopReason: "stop" });
			},
			(context) => {
				requests++;
				assert.match(JSON.stringify(context.messages), /请直接调用对应的出题工具/);
				return fauxAssistantMessage([fauxToolCall("quiz", check, { id: "plain-text-next-check" })], { stopReason: "toolUse" });
			},
		]);
		const response = await handleChatInput(data.record.id, { type: "text", text: "继续" }, factory, undefined, async () => []);
		assert.equal(response.status, 200);
		const handle = runningTurn(data.record.id);
		if (handle) await new Response(handle.subscribe()).text();
		assert.equal(requests, current.requests, current.prose);
		if (current.requests === 2) {
			const saved = chatStore.getChat(data.record.id)!;
			assert.equal(saved.messages.some((message) => message.role === "assistant" &&
				message.content.some((part) => part.type === "toolCall" && part.id === "plain-text-next-check")), true);
		}
	}
});
