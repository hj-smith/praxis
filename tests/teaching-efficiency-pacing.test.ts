import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { POST as createChatRoute } from "../app/api/chats/route.ts";
import {
	composeInstructions,
	createProberAgent,
	createTeacherAgent,
	detectFluentFastForward,
} from "../src/agent/teacher-agent.ts";
import { piEngineForSpec, type PiEngine } from "../src/agent/models.ts";
import {
	countUsedProbes,
	formatProbeBudgetNotice,
	probeBudgetLimit,
	wrapProbeToolWithBudget,
} from "../src/agent/tools/probe.ts";
import { probeQuizTool } from "../src/agent/tools.ts";
import { isLessonPacing, normalizeLessonPacing, type ChatRecord } from "../src/core/contracts/chat.ts";
import { newGraphContextMessage, newMessageId, type LhMessage } from "../src/core/native-messages.ts";
import { buildAnswer } from "../src/core/question-core.ts";
import { questionDataFor } from "../src/core/question-data.ts";
import { resolveConversationSpec, resolveSettings } from "../src/core/settings-resolution.ts";
import {
	buildOpeningPrefetchContext,
	detectPacingChipIntent,
	evaluatePremiseGreenLight,
	handleChatInput,
	resolveDynamicTurnSpec,
	resolvePredictionSpec,
} from "../src/server/chat-handler.ts";
import { purposeDefault } from "../src/server/model-service-runtime.ts";
import {
	invalidatePredictPrep,
	isBriefConfirmationNote,
	pendingPrediction,
	predictionSnapshot,
	schedulePredictPrep,
	validatePreparedPrediction,
	verifiedPredictionAnswer,
	verifiedWrongPredictionAnswer,
} from "../src/server/predict-prep.ts";
import { createSeededSession, sessionModelDefault } from "../src/server/session-creation.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";
import { settingsStore } from "../src/store/settings.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

function assistantWithTool(content: AssistantMessage["content"], timestamp = Date.now()): LhMessage {
	return {
		...fauxAssistantMessage(content, { stopReason: "toolUse" }),
		id: newMessageId(),
		timestamp,
	} as LhMessage;
}

function scriptedFactory(steps: FauxResponseStep[], role: "teacher" | "prober" = "teacher") {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple, level: "off" };
	return (options: Parameters<NonNullable<Parameters<typeof handleChatInput>[2]>>[0]) =>
		role === "prober"
			? createProberAgent({ chatId: options.chatId!, chatStore, deliver: () => {}, jobStore, spawn: () => {} }, { ...options, engine })
			: createTeacherAgent({ chatId: options.chatId!, chatStore, jobStore, spawn: () => {} }, { ...options, engine });
}

test("session pacing contract: POST /api/chats and createSeededSession validate & persist pacing and budgetMinutes", async () => {
	assert.equal(isLessonPacing("fast"), true);
	assert.equal(isLessonPacing("standard"), true);
	assert.equal(isLessonPacing("deep"), true);
	assert.equal(isLessonPacing("turbo"), false);
	assert.equal(normalizeLessonPacing(undefined), "standard");
	assert.equal(normalizeLessonPacing("invalid"), "standard");

	// Legacy session without pacing/budgetMinutes stays omitted on disk
	const plainRes = await createChatRoute(new Request("http://localhost/api/chats", {
		method: "POST",
		body: JSON.stringify({ title: "Legacy default" }),
	}));
	assert.equal(plainRes.status, 200);
	const plainBody = await plainRes.json() as { id: string };
	const plainSaved = chatStore.getChat(plainBody.id)!;
	assert.equal(plainSaved.settings?.pacing, undefined);
	assert.equal(plainSaved.settings?.budgetMinutes, undefined);
	assert.equal(normalizeLessonPacing(plainSaved.settings?.pacing), "standard");

	// Explicit pacing + budgetMinutes persist cleanly
	const fastRes = await createChatRoute(new Request("http://localhost/api/chats", {
		method: "POST",
		body: JSON.stringify({ title: "Fast micro-lesson", pacing: "fast", budgetMinutes: 8 }),
	}));
	assert.equal(fastRes.status, 200);
	const fastBody = await fastRes.json() as { id: string };
	const fastSaved = chatStore.getChat(fastBody.id)!;
	assert.equal(fastSaved.settings?.pacing, "fast");
	assert.equal(fastSaved.settings?.budgetMinutes, 8);

	// Invalid pacing and budgetMinutes rejected with 400
	for (const bad of [{ pacing: "turbo" }, { budgetMinutes: 0 }, { budgetMinutes: -10 }, { budgetMinutes: "15" }, { budgetMinutes: 500 }]) {
		const res = await createChatRoute(new Request("http://localhost/api/chats", {
			method: "POST",
			body: JSON.stringify({ title: "Bad", ...bad }),
		}));
		assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
	}

	// Direct createSeededSession supports optional 6th options arg
	const seeded = createSeededSession("Deep study", undefined, undefined, [], undefined, { pacing: "deep", budgetMinutes: 25 });
	const reloaded = chatStore.getChat(seeded.id)!;
	assert.equal(reloaded.settings?.pacing, "deep");
	assert.equal(reloaded.settings?.budgetMinutes, 25);
});

test("prompt doctrine replaces infinite-time dogma with budgeted pacing, KST pruning, and deep-practice boundary", () => {
	const teacher = composeInstructions("teacher");
	assert.doesNotMatch(teacher, /no schedule to keep/i);
	assert.doesNotMatch(teacher, /No size ceiling/i);
	assert.match(teacher, /maximizing effective, durable mastery within the active time budget/i);
	assert.match(teacher, /25%–35%/);
	assert.match(teacher, /Anti-pseudo-learning/i);
	assert.match(teacher, /2 rounds/);

	const prober = composeInstructions("prober");
	assert.match(prober, /Knowledge Space Theory \(KST\) top-down bridging/i);
	assert.match(prober, /\[Probe budget: used\/max\]/);
	assert.match(prober, /\[PREMISE GREEN-LIGHT\]/);
	assert.match(prober, /\[PRELOADED OPENING CONTEXT\]/);

	const practice = composeInstructions("practice");
	assert.match(practice, /deliberate, focused deep-practice/i);
	assert.match(practice, /never drag a light review flow into an open-ended multi-round remediation loop/i);
});

test("probe budget tracking enforces per-pacing caps and refuses over-budget probes", async () => {
	assert.equal(probeBudgetLimit("fast"), 2);
	assert.equal(probeBudgetLimit("standard"), 4);
	assert.equal(probeBudgetLimit("deep"), 6);
	assert.equal(probeBudgetLimit(undefined), 4);

	const chat = createSeededSession("Probe budget", undefined, undefined, [], undefined, { pacing: "fast" });
	const wrapped = wrapProbeToolWithBudget(probeQuizTool, { chatId: chat.id, chatStore });
	const validInput = {
		question: "哪一项决定了速率？",
		options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
		correctAnswer: "a",
		explanation: "A 决定速率。",
	};

	// Probe 1 of 2
	const r1 = await wrapped.execute("call_1", validInput);
	assert.equal(r1.isError, undefined);
	assert.equal(r1.details, null);
	assert.match((r1.content[0] as { text: string }).text, /\[Probe budget: 1\/2\]/);

	// Simulate 1 answered probe -> probe 2 of 2 warns next turn must call probe_done
	chatStore.saveMessages(chat.id, [
		{ id: newMessageId(), role: "toolResult", toolCallId: "call_1", toolName: "probe", content: [{ type: "text", text: "ok" }], details: {}, isError: false, timestamp: Date.now() },
	]);
	assert.equal(countUsedProbes(chatStore.getChat(chat.id)!.messages), 1);
	const r2 = await wrapped.execute("call_2", validInput);
	assert.equal(r2.isError, undefined);
	assert.match((r2.content[0] as { text: string }).text, /\[Probe budget: 2\/2\]/);
	assert.match((r2.content[0] as { text: string }).text, /MUST call probe_done/);

	// Simulate 2 answered probes -> probe 3 is refused with isError: true
	chatStore.saveMessages(chat.id, [
		{ id: newMessageId(), role: "toolResult", toolCallId: "call_1", toolName: "probe", content: [{ type: "text", text: "ok" }], details: {}, isError: false, timestamp: Date.now() },
		{ id: newMessageId(), role: "toolResult", toolCallId: "call_2", toolName: "probe", content: [{ type: "text", text: "ok" }], details: {}, isError: false, timestamp: Date.now() },
	]);
	const r3 = await wrapped.execute("call_3", validInput);
	assert.equal(r3.isError, true);
	assert.match((r3.content[0] as { text: string }).text, /\[Probe budget: 2\/2\]/);
	assert.equal((r3.details as { budgetExceeded?: boolean }).budgetExceeded, true);
	assert.match(formatProbeBudgetNotice(4, 4), /MUST call probe_done/);
});

test("detectFluentFastForward and composeInstructions inject pacing, budget, and fluent fast-forward signals", () => {
	const t0 = 1_700_000_000_000;
	const makeCheckPair = (id: string, poseAt: number, answerAt: number, correct: boolean, confidence: number): LhMessage[] => [
		assistantWithTool([fauxToolCall("quiz", { type: "check", nodeId: "n1", question: "q" }, { id })], poseAt),
		{
			id: newMessageId(),
			role: "toolResult",
			toolCallId: id,
			toolName: "quiz",
			content: [{ type: "text", text: "ok" }],
			details: { kind: "quiz", correct, confidence, answers: [] },
			isError: false,
			timestamp: answerAt,
		},
	];

	const fluentMessages = [
		...makeCheckPair("c1", t0, t0 + 18_000, true, 80),
		...makeCheckPair("c2", t0 + 30_000, t0 + 52_000, true, 70),
	];
	assert.equal(detectFluentFastForward(fluentMessages), true);

	// Too slow (>= 45s) -> false
	const slowMessages = [
		...makeCheckPair("c1", t0, t0 + 15_000, true, 85),
		...makeCheckPair("c2", t0 + 30_000, t0 + 75_000, true, 85),
	];
	assert.equal(detectFluentFastForward(slowMessages), false);

	// Confidence < 70 -> false
	const lowConfMessages = [
		...makeCheckPair("c1", t0, t0 + 10_000, true, 85),
		...makeCheckPair("c2", t0 + 20_000, t0 + 30_000, true, 65),
	];
	assert.equal(detectFluentFastForward(lowConfMessages), false);

	// Wrong check -> false
	const wrongMessages = [
		...makeCheckPair("c1", t0, t0 + 10_000, true, 90),
		...makeCheckPair("c2", t0 + 20_000, t0 + 30_000, false, 90),
	];
	assert.equal(detectFluentFastForward(wrongMessages), false);

	const composed = composeInstructions("teacher", undefined, undefined, false, {
		pacing: "fast",
		budgetMinutes: 6,
		fastForward: true,
	});
	assert.match(composed, /\[SESSION PACING & BUDGET\] Active pacing: `fast` \| Time budget: 6 min/);
	assert.match(composed, /\[FLUENT FAST-FORWARD\]/);
});

test("upstream premise green-light (>=70% at retrievability >= 0.80) and opening server prefetch", () => {
	const chains = [
		{ premises: ["p1", "p2"], conclusion: "target" },
		{ premises: ["p3", "p4"], conclusion: "target" },
	];
	// 3/4 = 75% >= 70%
	const green = evaluatePremiseGreenLight(
		["target"],
		chains,
		[
			{ id: "p1", retrievability: 0.92 },
			{ id: "p2", retrievability: 0.80 },
			{ id: "p3", retrievability: 0.85 },
			{ id: "p4", retrievability: 0.55 },
		],
	);
	assert.equal(green.upstreamCount, 4);
	assert.equal(green.greenCount, 3);
	assert.equal(green.skipRedundantProbe, true);

	// 2/4 = 50% < 70% (p2 is 0.79 < 0.80)
	const notGreen = evaluatePremiseGreenLight(
		["target"],
		chains,
		[
			{ id: "p1", retrievability: 0.92 },
			{ id: "p2", retrievability: 0.79 },
			{ id: "p3", retrievability: 0.85 },
			{ id: "p4", retrievability: 0.55 },
		],
	);
	assert.equal(notGreen.greenCount, 2);
	assert.equal(notGreen.skipRedundantProbe, false);

	const record: ChatRecord = {
		id: "chat_prefetch",
		title: "Prefetch test",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		messages: [newGraphContextMessage([{ id: "target", name: "Target", statement: "Target statement" }], [])],
	};
	const prefetch = buildOpeningPrefetchContext(record, {
		graphToolsOn: true,
		readPriorities: () => ({ inbox: [], needsTeaching: [], clusters: [], card_summaries: {} }),
		readSessions: () => [{ id: "s1", name: "Kinetics", kind: "chat", propositions: 5, createdAt: "2026-12-01", updatedAt: "2026-12-01" }],
		readChains: () => chains.map((c, idx) => ({ ...c, id: `arg_${idx}`, provenance: [], createdAt: "2026-12-01" })),
		readScheduled: () => [
			{ id: "p1", name: "P1", statement: "s", state: "review", due: "", reps: 2, lapses: 0, stability: 5, retrievability: 0.9, routing: "recall" },
			{ id: "p2", name: "P2", statement: "s", state: "review", due: "", reps: 2, lapses: 0, stability: 5, retrievability: 0.85, routing: "recall" },
			{ id: "p3", name: "P3", statement: "s", state: "review", due: "", reps: 2, lapses: 0, stability: 5, retrievability: 0.82, routing: "recall" },
			{ id: "p4", name: "P4", statement: "s", state: "review", due: "", reps: 2, lapses: 0, stability: 5, retrievability: 0.4, routing: "recall" },
		],
	});
	assert.equal(prefetch.skipRedundantProbe, true);
	assert.match(prefetch.content, /\[PRELOADED OPENING CONTEXT/);
	assert.match(prefetch.content, /\[PREMISE GREEN-LIGHT\] 3\/4 \(75%\)/);
	assert.match(prefetch.content, /Kinetics/);
});

test("model-service-runtime auto-derives review & prober L2 defaults from cheap slot without extra user forms", (t) => {
	const mockSettings = {
		version: 1,
		models: {
			strong: { model: { provider: "openrouter", id: "strong-l3" }, thinkingLevel: "high" as const },
			cheap: { model: { provider: "openrouter", id: "fast-l2" }, thinkingLevel: "high" as const },
		},
	};
	t.mock.method(settingsStore, "readSettings", () => mockSettings);

	const prober = purposeDefault("prober");
	assert.deepEqual(prober, { provider: "openrouter", id: "fast-l2", thinkingLevel: "medium" });

	const review = purposeDefault("review");
	assert.deepEqual(review, { provider: "openrouter", id: "fast-l2", thinkingLevel: "medium" });

	const proberSession = sessionModelDefault("prober");
	assert.deepEqual(proberSession, { model: { provider: "openrouter", id: "fast-l2" }, thinkingLevel: "medium" });
});

test("resolveDynamicTurnSpec tiers L2 prober, routine teacher medium, 4 high escalations, and respects manual model override", () => {
	const effective = resolveSettings({
		version: 1,
		models: {
			strong: { model: { provider: "openrouter", id: "neon-l3" }, thinkingLevel: "high" },
			cheap: { model: { provider: "openrouter", id: "helium-l2" }, thinkingLevel: "low" },
		},
	});
	const baseRecord: ChatRecord = {
		id: "chat_tier",
		title: "Tiering",
		createdAt: "2026-12-22T00:00:00Z",
		updatedAt: "2026-12-22T00:00:00Z",
		messages: [],
		settings: { model: { provider: "openrouter", id: "neon-l3" }, thinkingLevel: "high" },
	};
	const conversation = resolveConversationSpec(baseRecord.settings, effective.models.strong)!;
	const l2Spec = { provider: "openrouter", id: "helium-l2", thinkingLevel: "low" as const };
	const alwaysUsable = () => true;

	// 1. Prober on default strong session uses L2 fast model
	const proberRes = resolveDynamicTurnSpec({
		conversation,
		record: baseRecord,
		effective,
		phase: "prober",
		input: { type: "text", text: "开始" },
		messages: [],
		l2Spec,
		isProviderUsable: alwaysUsable,
	});
	assert.equal(proberRes.spec.id, "helium-l2");
	assert.equal(proberRes.spec.thinkingLevel, "low");
	assert.equal(proberRes.slot, "cheap");

	// 2. Manual per-chat model switch is respected (no swap to L2 cheap)
	const customRecord: ChatRecord = {
		...baseRecord,
		settings: { model: { provider: "openrouter", id: "user-manual-model" }, thinkingLevel: "high" },
	};
	const manualProber = resolveDynamicTurnSpec({
		conversation: resolveConversationSpec(customRecord.settings, effective.models.strong)!,
		record: customRecord,
		effective,
		phase: "prober",
		input: { type: "text", text: "开始" },
		messages: [],
		l2Spec,
		isProviderUsable: alwaysUsable,
	});
	assert.equal(manualProber.spec.id, "user-manual-model");
	assert.equal(manualProber.spec.thinkingLevel, "medium");

	// 3. Teacher with plan tree on routine step downgrades high -> medium
	const withTree: ChatRecord = {
		...baseRecord,
		tree: { version: 1, nodes: [{ id: "n1", title: "Step 1" }], edges: [] },
	};
	const routineTeacher = resolveDynamicTurnSpec({
		conversation,
		record: withTree,
		effective,
		phase: "teacher",
		input: { type: "text", text: "继续" },
		messages: [],
		isProviderUsable: alwaysUsable,
	});
	assert.equal(routineTeacher.spec.id, "neon-l3");
	assert.equal(routineTeacher.spec.thinkingLevel, "medium");

	// 4a. First plan_init (!record.tree) keeps high
	const planInitTeacher = resolveDynamicTurnSpec({
		conversation,
		record: baseRecord,
		effective,
		phase: "teacher",
		input: { type: "continue" },
		messages: [],
		isProviderUsable: alwaysUsable,
	});
	assert.equal(planInitTeacher.spec.thinkingLevel, "high");

	// 4b. Wrong answer escalates back to high
	const wrongTeacher = resolveDynamicTurnSpec({
		conversation,
		record: withTree,
		effective,
		phase: "teacher",
		input: {
			type: "answer",
			toolCallId: "q1",
			answer: {
				kind: "quiz",
				questionText: "哪一项成立？",
				dontKnow: false,
				answeredAt: "2026-12-22T00:00:00Z",
				answers: [{ index: 2, label: "B", value: "b" }],
				correct: false,
			},
		},
		messages: [],
		isProviderUsable: alwaysUsable,
	});
	assert.equal(wrongTeacher.spec.thinkingLevel, "high");

	// 4c. pacing === "deep" keeps high
	const deepPacingTeacher = resolveDynamicTurnSpec({
		conversation,
		record: { ...withTree, settings: { ...withTree.settings, pacing: "deep" } },
		effective,
		phase: "teacher",
		input: { type: "text", text: "继续" },
		messages: [],
		isProviderUsable: alwaysUsable,
	});
	assert.equal(deepPacingTeacher.spec.thinkingLevel, "high");

	// 4d. Deep-dive chip escalates even a medium conversation to high
	const deepChipTeacher = resolveDynamicTurnSpec({
		conversation: { ...conversation, thinkingLevel: "medium" },
		record: withTree,
		effective,
		phase: "teacher",
		input: { type: "text", text: "这里展开深挖" },
		messages: [],
		chipIntent: "deep",
		isProviderUsable: alwaysUsable,
	});
	assert.equal(deepChipTeacher.spec.thinkingLevel, "high");
});

test("pacing chip recognition updates session pacing live and injects turn directive", async () => {
	assert.equal(detectPacingChipIntent({ type: "text", text: "[pacing:fast]" }), "fast");
	assert.equal(detectPacingChipIntent({ type: "text", text: "太细了·快进" }), "fast");
	assert.equal(detectPacingChipIntent({ type: "text", text: "[pacing:deep]" }), "deep");
	assert.equal(detectPacingChipIntent({ type: "text", text: "这里展开深挖" }), "deep");
	assert.equal(detectPacingChipIntent({ type: "text", text: "普通提问" }), undefined);

	const chat = chatStore.createChat("Chip live switch");
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "openrouter/free" }, thinkingLevel: "off" });
	chatStore.saveTree(chat.id, { version: 1, nodes: [{ id: "n1", title: "Step 1" }], edges: [] });
	chatStore.saveMessages(chat.id, [
		assistantWithTool([fauxToolCall("probe_done", { assessment: "ok" }, { id: "pd1" })]),
		{ id: newMessageId(), role: "toolResult", toolCallId: "pd1", toolName: "probe_done", content: [], details: { ok: true }, isError: false, timestamp: Date.now() },
	]);

	let agentSystemPrompt = "";
	const innerFactory = scriptedFactory([() => fauxAssistantMessage([fauxText("已切到速通节奏。")])]);
	const res = await handleChatInput(
		chat.id,
		{ type: "text", text: "太细了·快进" },
		(opts) => {
			const agent = innerFactory(opts);
			agentSystemPrompt = agent.state.systemPrompt;
			return agent;
		},
		undefined,
		async () => [],
	);
	assert.equal(res.status, 200);
	const handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	assert.equal(chatStore.getChat(chat.id)?.settings?.pacing, "fast");
	assert.match(agentSystemPrompt, /\[PACING SHIFT -> FAST\]/);
});

test("opening turn injects server-local prefetch transiently without polluting persisted record, and probe answers carry budget tag", async () => {
	const chat = chatStore.createChat("Opening prefetch e2e");
	chatStore.saveSettings(chat.id, {
		model: { provider: "openrouter", id: "openrouter/free" },
		thinkingLevel: "off",
		pacing: "fast",
	});
	const probeCall = {
		question: "速率由哪一步决定？",
		options: [{ label: "慢步", value: "slow" }, { label: "快步", value: "fast" }],
		correctAnswer: "slow",
		explanation: "决速步控制总速率。",
	};

	let turn1Wire = "";
	const factory1 = scriptedFactory([(context) => {
		turn1Wire = JSON.stringify(context.messages);
		return fauxAssistantMessage([fauxToolCall("probe", probeCall, { id: "call_probe_1" })], { stopReason: "toolUse" });
	}], "prober");
	const res1 = await handleChatInput(chat.id, { type: "text", text: "我想学反应动力学" }, factory1, undefined, async () => []);
	assert.equal(res1.status, 200);
	const h1 = runningTurn(chat.id);
	if (h1) await new Response(h1.subscribe()).text();

	// Opening prefetch reached the model transiently, but persisted messages only contain user + assistant
	assert.match(turn1Wire, /\[PRELOADED OPENING CONTEXT/);
	const saved1 = chatStore.getChat(chat.id)!;
	assert.equal(saved1.messages.length, 2);

	// Answering the probe appends [Probe budget: 1/2] onto the toolResult
	const qData = questionDataFor("call_probe_1", "probe", probeCall);
	const probeAns = buildAnswer(qData, { values: ["slow"], confidence: 80 }, "probe");
	let turn2Wire = "";
	const factory2 = scriptedFactory([(context) => {
		turn2Wire = JSON.stringify(context.messages);
		return fauxAssistantMessage([fauxText("收到，准备进入讲课。")]);
	}], "prober");
	const res2 = await handleChatInput(chat.id, { type: "answer", toolCallId: "call_probe_1", answer: probeAns }, factory2, undefined, async () => []);
	assert.equal(res2.status, 200);
	const h2 = runningTurn(chat.id);
	if (h2) await new Response(h2.subscribe()).text();
	assert.match(turn2Wire, /\[Probe budget: 1\/2\]/);
});

test("wide-match and P2 dual-branch predict-prep: confidence >= 50, brief confirmation note, L2 spec, and instant onTopWrong hit", async () => {
	const quiz = {
		type: "predict" as const,
		nodeId: "boundary",
		question: "哪一侧满足边界条件？",
		options: [
			{ label: "乙侧", value: "right" },
			{ label: "甲侧", value: "wrong_top" },
			{ label: "丙侧", value: "wrong_other" },
		],
		correctAnswer: "right",
		explanation: "乙侧满足边界条件。",
	};
	const checkQuiz = { ...quiz, type: "check" as const, question: "条件反转后选哪侧？" };
	const followUpQuiz = { ...quiz, type: "check" as const, question: "再判一次边界条件？" };

	const dualPayload = {
		onCorrect: {
			explanation: "答对了，乙侧满足全部边界条件。",
			checkQuiz,
		},
		assumptions: ["边界独立"],
		onTopWrong: {
			wrongValue: "wrong_top",
			correction: "甲侧只满足一半前提。忽略边界项会导致反号。例如零梯度时甲侧给出非零流。",
			followUpQuiz,
		},
	};
	const validated = validatePreparedPrediction(dualPayload, "boundary", undefined, quiz);
	assert.ok(validated);
	assert.equal(validated.explanation, dualPayload.onCorrect.explanation);
	assert.equal(validated.onTopWrong?.wrongValue, "wrong_top");
	assert.equal(validated.onTopWrong?.followUpQuiz?.question, followUpQuiz.question);

	// Invalid onTopWrong (pointing to correctAnswer) is dropped while keeping onCorrect
	const badWrong = validatePreparedPrediction({
		...dualPayload,
		onTopWrong: { wrongValue: "right", correction: "不应匹配正确项" },
	}, "boundary", undefined, quiz);
	assert.ok(badWrong);
	assert.equal(badWrong.onTopWrong, undefined);

	// Brief confirmation note rules
	assert.equal(isBriefConfirmationNote("好的，清楚了"), true);
	assert.equal(isBriefConfirmationNote("为什么不是甲侧？"), false);
	assert.equal(isBriefConfirmationNote("这怎么推出来的"), false);
	assert.equal(isBriefConfirmationNote("这一段确认笔记写得非常非常长，已经明显超过了三十个字符的上限限制了"), false);

	// resolvePredictionSpec prefers L2 cheap with <= medium thinking
	const strongSettings = resolveSettings({
		version: 1,
		models: {
			strong: { model: { provider: "openrouter", id: "neon-l3" }, thinkingLevel: "high" },
			cheap: { model: { provider: "openrouter", id: "helium-l2" }, thinkingLevel: "high" },
		},
	});
	const prepChat = chatStore.createChat("Dual branch predict-prep");
	chatStore.saveSettings(prepChat.id, { model: { provider: "openrouter", id: "openrouter/free" }, thinkingLevel: "off" });
	chatStore.saveTree(prepChat.id, { version: 1, nodes: [{ id: "boundary", title: "边界" }], edges: [] });
	chatStore.saveMessages(prepChat.id, [
		assistantWithTool([fauxToolCall("probe_done", { assessment: "ok" }, { id: "pd_dual" })]),
		{ id: newMessageId(), role: "toolResult", toolCallId: "pd_dual", toolName: "probe_done", content: [], details: { ok: true }, isError: false, timestamp: Date.now() },
		assistantWithTool([fauxToolCall("quiz", quiz, { id: "call_dual" })]),
	]);
	const l2PredSpec = resolvePredictionSpec(
		{ ...chatStore.getChat(prepChat.id)!, settings: { model: { provider: "openrouter", id: "neon-l3" }, thinkingLevel: "high" } },
		strongSettings,
		{ provider: "openrouter", id: "helium-l2", thinkingLevel: "high" },
		undefined,
		() => true,
	);
	assert.equal(l2PredSpec?.spec.id, "helium-l2");
	assert.equal(l2PredSpec?.spec.thinkingLevel, "medium");

	const record = chatStore.getChat(prepChat.id)!;
	const prediction = pendingPrediction(record)!;
	const qData = questionDataFor("call_dual", "quiz", prediction.quiz);

	// Confidence 50 + brief confirmation note hits verifiedPredictionAnswer; confidence 49 rejected
	const conf50 = { ...buildAnswer(qData, { values: ["right"], confidence: 50 }, "quiz"), note: "明白了，选乙侧" };
	assert.equal(verifiedPredictionAnswer(record, prediction, conf50)?.correct, true);
	const conf49 = buildAnswer(qData, { values: ["right"], confidence: 49 }, "quiz");
	assert.equal(verifiedPredictionAnswer(record, prediction, conf49), undefined);
	const questionNote = { ...buildAnswer(qData, { values: ["right"], confidence: 80 }, "quiz"), note: "为什么甲侧不行？" };
	assert.equal(verifiedPredictionAnswer(record, prediction, questionNote), undefined);

	// Wrong-branch verification matches wrong_top and rejects wrong_other or complex question note
	const topWrongAnswer = buildAnswer(qData, { values: ["wrong_top"], confidence: 60 }, "quiz");
	assert.equal(verifiedWrongPredictionAnswer(record, prediction, topWrongAnswer, validated.onTopWrong)?.correct, false);
	const otherWrongAnswer = buildAnswer(qData, { values: ["wrong_other"], confidence: 60 }, "quiz");
	assert.equal(verifiedWrongPredictionAnswer(record, prediction, otherWrongAnswer, validated.onTopWrong), undefined);
	assert.equal(
		verifiedWrongPredictionAnswer(record, prediction, { ...topWrongAnswer, note: "为什么会反号？" }, validated.onTopWrong),
		undefined,
	);

	// End-to-end instant delivery on onTopWrong without dispatching the live teacher
	const engine = piEngineForSpec(resolveConversationSpec(record.settings, resolveSettings(null).models.strong)!);
	const snapshot = predictionSnapshot(record, prediction, engine);
	let generated = false;
	schedulePredictPrep(record, prediction, engine, () => snapshot, () => true, async () => {
		generated = true;
		return validated;
	}, 1);
	while (!generated) await wait(1);
	await wait(1);

	try {
		const res = await handleChatInput(
			record.id,
			{ type: "answer", toolCallId: "call_dual", answer: topWrongAnswer },
			() => assert.fail("live L3 teacher must not dispatch when onTopWrong matches"),
		);
		assert.equal(res.status, 200);
		assert.match(await res.text(), /turn-settled/);
		const saved = chatStore.getChat(record.id)!;
		const last = saved.messages.at(-1)!;
		assert.equal(last.role, "assistant");
		assert.equal(last.content[0]?.type === "text" && last.content[0].text, dualPayload.onTopWrong.correction);
		assert.equal(last.content[1]?.type === "toolCall" && last.content[1].arguments.question, followUpQuiz.question);
	} finally {
		invalidatePredictPrep(record.id);
	}
});
