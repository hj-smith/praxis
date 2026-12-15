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
import { handleChatInput } from "../src/server/chat-handler.ts";
import {
	invalidatePredictPrep, pendingPrediction, predictionSnapshot, schedulePredictPrep, takePreparedPrediction,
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

function fixture(model = { provider: "openrouter", id: "openrouter/free" }) {
	const chat = chatStore.createChat("预测题测试");
	chatStore.saveSettings(chat.id, { model, thinkingLevel: "off" });
	chatStore.saveTree(chat.id, { version: 1, nodes: [{ id: nodeId, title: "边界" }, { id: "transfer", title: "迁移" }], edges: [] });
	const toolCallId = "call_predict";
	const assistant = (content: AssistantMessage["content"]): LhMessage =>
		({ ...fauxAssistantMessage(content, { stopReason: "toolUse" }), id: newMessageId() } as LhMessage);
	chatStore.saveMessages(chat.id, [
		assistant([fauxToolCall("probe_done", { assessment: "可以开始讲课" }, { id: "probe-done" })]),
		{ id: newMessageId(), role: "toolResult", toolName: "probe_done", toolCallId: "probe-done", content: [], details: { ok: true }, isError: false, timestamp: Date.now() },
		assistant([fauxToolCall("quiz", predict, { id: toolCallId })]),
	]);
	const record = chatStore.getChat(chat.id)!;
	const engine = piEngineForSpec(resolveConversationSpec(record.settings, effectiveSettings().models.strong)!);
	const prediction = pendingPrediction(record)!;
	const question = questionDataFor(toolCallId, "quiz", prediction.quiz);
	const answer = buildAnswer(question, { values: ["right"], confidence: 80 }, "quiz");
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
	} finally { configureCliSessionStore(previous); }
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

test("prediction runs up to 120 seconds and a completed item expires 60 minutes after readiness", async (t) => {
	const { record, prediction, engine } = fixture();
	const snapshot = predictionSnapshot(record, prediction, engine);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	let signal!: AbortSignal;
	schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async (_r, _p, _e, abort) => {
		signal = abort;
		await new Promise<void>((resolve) => abort.addEventListener("abort", () => resolve(), { once: true }));
		return ready;
	});
	t.mock.timers.tick(2000);
	t.mock.timers.tick(119_999);
	assert.equal(signal.aborted, false);
	t.mock.timers.tick(1);
	assert.equal(signal.aborted, true);
	await flush();
	assert.equal(takePreparedPrediction(snapshot), undefined);
	for (const age of [60 * 60_000 - 1, 60 * 60_000]) {
		schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async () => ready);
		t.mock.timers.tick(2000);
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

test("an unfinished preparation is canceled and a plain-text teaching stop nudges once", async () => {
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
				answer: data.answer }, factory, undefined, async () => []);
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
