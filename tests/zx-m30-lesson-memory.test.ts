import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import {
	applyLessonMemoryPatch,
	buildLessonMemoryView,
	buildMemoryRebuildMessages,
	composeLayeredCompactionSummary,
	formatLessonMemoryBlock,
	LESSON_MEMORY_HEADER,
	LESSON_MEMORY_TOOL,
	mergeStationSummary,
	newUserMessage,
	parseStationSummaryResponse,
	partitionStationMessages,
	projectView,
	sessionMarkdown,
	sideChatLessonDocument,
	unfrozenVisitedStations,
	type ChatRecord,
	type ChatStore,
	type LhMessage,
	type PlanTree,
} from "../src/core/index.ts";
import { createLessonMemoryTool } from "../src/agent/tools/lesson-memory.ts";
import { fitAntigravityPrompt } from "../src/agent/antigravity/input.ts";
import { freezeVisitedStations } from "../src/server/lesson-memory.ts";
import { ensureCompacted } from "../src/server/compaction.ts";
import type { PiEngine } from "../src/agent/models.ts";

const ZERO_USAGE: Usage = {
	input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeAssistant(id: string, content: AssistantMessage["content"], model = "gemini-4-neon", provider = "antigravity"): LhMessage {
	return {
		id,
		role: "assistant",
		content,
		api: "faux",
		provider,
		model,
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function makeQuizAnswer(id: string, toolCallId: string, correct: boolean, chosenLabel: string, questionText: string, thinking?: string): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId,
		toolName: "quiz",
		content: [{ type: "text", text: JSON.stringify({ correct, chosenLabel, thinking }) }],
		details: {
			kind: "quiz",
			questionText,
			options: [
				{ index: 0, label: chosenLabel },
				{ index: 1, label: "正确答案选项" },
			],
			answers: [{ index: 0, label: chosenLabel }],
			correctIndices: [correct ? 0 : 1],
			correct,
			confidence: correct ? 80 : 90,
			...(thinking ? { thinking } : {}),
		},
		isError: false,
		timestamp: Date.now(),
	} as unknown as LhMessage;
}

function makeTree(): PlanTree {
	return {
		version: 1,
		nodes: [
			{ id: "reserves", title: "银行间结账：准备金与央行" },
			{ id: "qe", title: "央行扩表与量化宽松" },
			{ id: "duration", title: "收益率曲线与久期" },
		],
		edges: [
			{ from: "reserves", to: "qe" },
			{ from: "qe", to: "duration" },
		],
	};
}

function makeMultiStationRecord(): ChatRecord {
	const tree = makeTree();
	const messages: LhMessage[] = [
		newUserMessage("我想从第一性原理搞懂银行准备金、量化宽松和久期。"),
		makeAssistant("a_plan", [
			{ type: "text", text: "我们先搭三站路线：准备金 -> QE -> 久期。" },
			{ type: "toolCall", id: "call_plan", name: "plan_init", arguments: { mermaid: "graph TD\n reserves --> qe --> duration" } },
		]),
		{
			id: "r_plan", role: "toolResult", toolCallId: "call_plan", toolName: "plan_init",
			content: [{ type: "text", text: JSON.stringify({ ok: true }) }], details: { ok: true, tree }, isError: false, timestamp: Date.now(),
		} as unknown as LhMessage,
		makeAssistant("a_s1", [
			{ type: "text", text: "第一站：跨行转账时，A 行给 B 行转 100 万，并不是把储户存款直接搬过去，而是动用央行准备金账户。" },
			{
				type: "toolCall", id: "q_s1", name: "quiz",
				arguments: { nodeId: "reserves", type: "check", question: "跨行转账结算最终动用什么资产？", correctAnswer: "a", explanation: "央行准备金" },
			},
		]),
		makeQuizAnswer("r_s1", "q_s1", false, "直接划转客户活期存款", "跨行转账结算最终动用什么资产？", "我以为两家银行直接互相记账把客户存款搬过去就行了"),
		makeAssistant("a_s1_fix", [
			{ type: "text", text: "这里最容易混淆：客户存款只是银行对个人的负债，银行之间必须用央行准备金清算。记作「银行间只认央行的欠条」。" },
			{
				type: "toolCall", id: "q_s1b", name: "quiz",
				arguments: { nodeId: "reserves", type: "check", question: "准备金不足时银行怎么补齐？", correctAnswer: "a", explanation: "拆借或央行便利" },
			},
		]),
		makeQuizAnswer("r_s1b", "q_s1b", true, "向同业拆借或向央行融资", "准备金不足时银行怎么补齐？"),
		makeAssistant("a_s2", [
			{ type: "text", text: "第二站：央行扩表做 QE，本质上是央行用新创造的准备金买走商业银行或非银手里的国债。后面讲到久期时我们再展开债券价格对利率的敏感度。" },
			{
				type: "toolCall", id: "q_s2", name: "quiz",
				arguments: { nodeId: "qe", type: "check", question: "央行向非银机构买国债时，商业银行资产负债表会怎么变？", correctAnswer: "a", explanation: "准备金和存款同增" },
			},
		]),
		makeQuizAnswer("r_s2", "q_s2", false, "商业银行资产负债表不变", "央行向非银机构买国债时，商业银行资产负债表会怎么变？", "非银卖债给央行，关商业银行什么事？"),
		makeAssistant("a_s3", [
			{ type: "text", text: "第三站：进入久期，我们兑现刚才的承诺，看长债价格为什么对利率更敏感。" },
			{
				type: "toolCall", id: "q_s3_open", name: "quiz",
				arguments: {
					nodeId: "duration",
					type: "check",
					question: "十年期零息债和两年期零息债谁的久期更大？",
					options: [
						{ label: "十年期零息债", value: "a" },
						{ label: "两年期零息债", value: "b" },
					],
					correctAnswer: "a",
					explanation: "SECRET_EXPLANATION_DO_NOT_LEAK",
				},
			},
		]),
	];
	return {
		id: "chat_mem_test",
		title: "货币与利率 · 第 3/3 步",
		createdAt: "2026-12-08T01:00:00.000Z",
		updatedAt: "2026-12-08T02:00:00.000Z",
		messages,
		tree,
	};
}

function makeFakeStore(record: ChatRecord): ChatStore {
	let current = structuredClone(record);
	return {
		createChat: () => current,
		getChat: (id) => (id === current.id ? structuredClone(current) : null),
		listChats: () => [],
		saveMessages: (id, messages) => { if (id === current.id) current = { ...current, messages }; },
		saveImageSnapshot: () => {},
		saveTree: (id, tree) => { if (id === current.id) current = { ...current, tree }; },
		appendTurnUsage: () => {},
		appendExtractionUsage: () => {},
		saveSettings: () => {},
		renameChat: () => current,
		saveAutoTitle: () => {},
		deleteChat: () => true,
		updateSideChats: () => [],
		updateMemory: (id, update) => {
			if (id !== current.id) return null;
			current = { ...current, memory: update(current.memory) };
			return current.memory!;
		},
	};
}

describe("ZX-M30 structured lesson memory (L1 state board + L2 frozen stations)", () => {
	it("merges L1 patches incrementally, preserves learner quotes and open misconceptions, and keeps L2 stations immutable", () => {
		const m1 = applyLessonMemoryPatch(undefined, {
			misconceptions: [{
				nodeId: "reserves",
				summary: "以为跨行转账直接划转客户存款而非央行准备金",
				learnerQuote: "我以为两家银行直接互相记账把客户存款搬过去就行了",
				status: "open",
			}],
			openPromises: [{
				text: "后面讲到久期时展开债券价格敏感度",
				targetNodeId: "duration",
				status: "open",
			}],
			sharedAnchors: [{
				label: "银行间只认央行的欠条",
				detail: "客户存款是银行对个人的负债，跨行清算只能用央行准备金。",
				nodeId: "reserves",
			}],
		}, "2026-12-08T01:10:00.000Z");

		assert.equal(m1.misconceptions.length, 1);
		assert.equal(m1.misconceptions[0]!.id, "m1");
		assert.equal(m1.openPromises[0]!.id, "p1");
		assert.equal(m1.sharedAnchors[0]!.id, "a1");

		// Update status via id without losing original quote
		const m2 = applyLessonMemoryPatch(m1, {
			misconceptions: [{
				id: "m1",
				summary: "以为跨行转账直接划转客户存款而非央行准备金",
				status: "recheck",
				resolutionNote: "已用银行间只认央行欠条类比纠正，待下站复测",
			}],
			openPromises: [{ id: "p1", text: "后面讲到久期时展开债券价格敏感度", status: "fulfilled" }],
		}, "2026-12-08T01:20:00.000Z");

		assert.equal(m2.misconceptions[0]!.status, "recheck");
		assert.equal(m2.misconceptions[0]!.learnerQuote, "我以为两家银行直接互相记账把客户存款搬过去就行了");
		assert.equal(m2.openPromises[0]!.status, "fulfilled");

		// L2 station summary is immutable once frozen (no re-summarization overwrite)
		const withS1 = mergeStationSummary(m2, {
			nodeId: "reserves",
			title: "银行间结账：准备金与央行",
			covered: "原版冻结摘要：讲解了跨行结算依赖准备金。",
			stuckPoint: "误以为直接划转存款。",
			breakthrough: "引入央行欠条类比后解开。",
			frozenAt: "2026-12-08T01:25:00.000Z",
		}, makeTree());
		const afterDuplicate = mergeStationSummary(withS1, {
			nodeId: "reserves",
			title: "银行间结账：准备金与央行",
			covered: "企图覆盖的二次压缩文本",
			frozenAt: "2026-12-08T02:00:00.000Z",
		}, makeTree());
		assert.equal(afterDuplicate.stationSummaries.length, 1);
		assert.equal(afterDuplicate.stationSummaries[0]!.covered, "原版冻结摘要：讲解了跨行结算依赖准备金。");
	});

	it("partitions visited stations and derives L1 view including misconception seeds and open checks for legacy chats", () => {
		const record = makeMultiStationRecord();
		const spans = partitionStationMessages(record.tree, record.messages);
		assert.ok(spans.has("reserves"));
		assert.ok(spans.has("qe"));
		assert.ok(spans.has("duration"));

		const unfrozen = unfrozenVisitedStations(record);
		assert.deepEqual(unfrozen.map((s) => s.node.id), ["reserves", "qe"]);

		const view = buildLessonMemoryView(record);
		assert.equal(view.station?.current?.id, "duration");
		assert.equal(view.station?.current?.index, 3);
		assert.equal(view.station?.visitedCount, 2);
		assert.equal(view.misconceptions.length, 2);
		assert.ok(view.misconceptions.some((m) => m.nodeId === "reserves" && m.learnerQuote.includes("直接互相记账")));
		assert.ok(view.misconceptions.some((m) => m.nodeId === "qe" && m.learnerQuote.includes("关商业银行什么事")));
		assert.equal(view.pendingChecks.length, 1);
		assert.equal(view.pendingChecks[0]!.status, "open");
		assert.ok(view.pendingChecks[0]!.question.includes("十年期零息债"));
	});

	it("executes update_lesson_memory tool and hides it from transcript view & markdown export", async () => {
		const record = makeMultiStationRecord();
		const store = makeFakeStore(record);
		const tool = createLessonMemoryTool({ chatId: record.id, chatStore: store });
		const res = await tool.execute("tc_mem_1", {
			misconceptions: [{
				nodeId: "qe",
				summary: "以为央行向非银买债不影响商业银行资产负债表",
				learnerQuote: "非银卖债给央行，关商业银行什么事？",
				status: "open",
			}],
			sharedAnchors: [{ label: "存款是通道", detail: "非银没有央行准备金账户，必须经商业银行过账。" }],
		});
		assert.ok(res.content[0]?.type === "text" && res.content[0].text.includes('"ok":true'));
		const updated = store.getChat(record.id)!;
		assert.equal(updated.memory?.misconceptions.length, 1);
		assert.equal(updated.memory?.sharedAnchors.length, 1);

		const messagesWithTool: LhMessage[] = [
			makeAssistant("a_with_mem", [
				{ type: "toolCall", id: "tc_mem_1", name: LESSON_MEMORY_TOOL, arguments: { sharedAnchors: [] } },
				{ type: "text", text: "我们继续往下推。" },
			]),
			{
				id: "r_mem_1", role: "toolResult", toolCallId: "tc_mem_1", toolName: LESSON_MEMORY_TOOL,
				content: [{ type: "text", text: '{"ok":true}' }], details: { ok: true }, isError: false, timestamp: Date.now(),
			} as unknown as LhMessage,
		];
		const view = projectView(messagesWithTool);
		const parts = view.flatMap((m) => m.parts);
		assert.ok(!parts.some((p) => p.type === `tool-${LESSON_MEMORY_TOOL}`));
		assert.ok(parts.some((p) => p.type === "text" && p.text?.includes("我们继续往下推")));

		const md = sessionMarkdown(messagesWithTool);
		assert.ok(!md.includes('{"ok":true}'));
		assert.ok(md.includes("我们继续往下推"));
	});

	it("freezes visited stations into L2 and builds layered compaction without chained re-summarization", async () => {
		const record = makeMultiStationRecord();
		const store = makeFakeStore(record);
		const fakeEngine = { model: { provider: "test", id: "fake-model", api: "faux", contextWindow: 128_000, maxTokens: 4096 }, level: "off", streamFn: () => { throw new Error("unused"); } } as unknown as PiEngine;

		const frozenCalls: string[] = [];
		const frozen = await freezeVisitedStations(
			{
				chatStore: store,
				engine: fakeEngine,
				modelId: "test:fake-model",
				summarize: async (prompt) => {
					frozenCalls.push(prompt);
					if (prompt.includes("nodeId: reserves")) {
						return {
							text: JSON.stringify({
								covered: "讲清了跨行转账的央行准备金结算机制。",
								stuckPoint: "误以为直接把客户活期存款搬到对方银行。",
								breakthrough: "用「银行间只认央行欠条」类比解开。",
								misconceptions: [{
									summary: "以为跨行转账直接划转客户存款",
									learnerQuote: "直接互相记账把客户存款搬过去",
									status: "recheck",
									resolutionNote: "已纠正，后续再复测",
								}],
								sharedAnchors: [{ label: "银行间只认央行欠条", detail: "跨行结算必须动用央行准备金。" }],
							}),
							usage: ZERO_USAGE,
						};
					}
					return {
						text: JSON.stringify({
							covered: "讲清了央行向非银买债如何同时扩张商业银行准备金与存款。",
							stuckPoint: "认为非银卖债与商业银行无关。",
							breakthrough: "追踪资金必须落入商业银行账户。",
							openPromises: [{ text: "讲到久期时展开债券价格对利率敏感度", targetNodeId: "duration", status: "open" }],
						}),
						usage: ZERO_USAGE,
					};
				},
			},
			record.id,
		);

		assert.equal(frozen.length, 2);
		assert.equal(frozenCalls.length, 2);
		const afterFreeze = store.getChat(record.id)!;
		assert.equal(afterFreeze.memory?.stationSummaries.length, 2);

		// Calling freezeVisitedStations again is a no-op (immutable L2 stations)
		const frozenAgain = await freezeVisitedStations(
			{
				chatStore: store,
				engine: fakeEngine,
				modelId: "test:fake-model",
				summarize: async () => { throw new Error("must not re-summarize frozen stations"); },
			},
			record.id,
		);
		assert.equal(frozenAgain.length, 0);

		// Layered compaction reuses L1+L2 verbatim without re-summarizing frozen stations
		let compactorCalls = 0;
		const compacted = await ensureCompacted(
			{
				chatStore: store,
				engine: fakeEngine,
				modelId: "test:fake-model",
				kind: "teach",
				thresholdTokens: 1, // force trigger
				systemPromptTokens: 100,
				forceLayeredRebuild: true,
				summarize: async () => {
					compactorCalls++;
					return { summary: "当前站补充：刚开始久期。", usage: ZERO_USAGE };
				},
			},
			record.id,
		);
		assert.equal(compacted, true);
		assert.equal(compactorCalls, 0); // current station span before cut had < 4 msgs, so zero chained LLM calls
		const compactedRecord = store.getChat(record.id)!;
		const marker = compactedRecord.messages.find((m) => m.role === "custom" && m.customType === "compaction");
		assert.ok(marker && marker.role === "custom");
		assert.ok(marker.content.includes("## L1 课堂状态板"));
		assert.ok(marker.content.includes("以为跨行转账直接划转客户存款"));
		assert.ok(marker.content.includes("## L2 各站固化摘要"));
		assert.ok(marker.content.includes("讲清了跨行转账的央行准备金结算机制"));
		assert.ok(marker.content.includes("讲清了央行向非银买债如何同时扩张商业银行准备金与存款"));
	});

	it("supplies side-chat with spoiler-safe L1+L2 state board + local anchor window instead of full transcript", () => {
		const record = makeMultiStationRecord();
		record.memory = applyLessonMemoryPatch(undefined, {
			misconceptions: [{
				nodeId: "reserves",
				summary: "以为跨行转账直接划转客户存款",
				learnerQuote: "直接把存款搬过去",
				status: "recheck",
			}],
			sharedAnchors: [{ label: "央行欠条", detail: "跨行清算只认央行准备金" }],
		});
		record.memory = mergeStationSummary(record.memory, {
			nodeId: "reserves",
			title: "银行间结账：准备金与央行",
			covered: "跨行转账通过准备金清算。",
			frozenAt: "2026-12-08T01:30:00.000Z",
		}, record.tree);

		const doc = sideChatLessonDocument(record.messages, {
			tree: record.tree,
			memory: record.memory,
			anchorMessageId: "a_s3",
			updatedAt: record.updatedAt,
		});
		assert.ok(doc.includes("## L1 课堂状态板"));
		assert.ok(doc.includes("以为跨行转账直接划转客户存款"));
		assert.ok(doc.includes("## L2 各站固化摘要"));
		assert.ok(doc.includes("十年期零息债"));
		// Strict spoiler rule: open quiz key & explanation MUST NOT leak into side-chat
		assert.ok(!doc.includes("SECRET_KEY_TEN_YEAR"));
		assert.ok(!doc.includes("SECRET_EXPLANATION_DO_NOT_LEAK"));
	});

	it("preserves L1+L2 handoff header and full history without silently trimming in fitAntigravityPrompt", () => {
		const record = makeMultiStationRecord();
		const handoff = formatLessonMemoryBlock(record, { includeHeader: true });
		const bigBody = "详细历史正文。".repeat(2500);
		const messages = [
			{ role: "user" as const, content: handoff, timestamp: 1 },
			{ role: "user" as const, content: bigBody, timestamp: 2 },
			{ role: "assistant" as const, content: [{ type: "text" as const, text: bigBody }], api: "faux" as const, provider: "antigravity" as const, model: "gemini-4-neon", usage: ZERO_USAGE, stopReason: "stop" as const, timestamp: 3 },
			{ role: "user" as const, content: "请继续讲久期。", timestamp: 4 },
		];
		const fitted = fitAntigravityPrompt("system", messages, 20_000);
		assert.equal(fitted.trimmed, false);
		assert.ok(fitted.prompt.includes(LESSON_MEMORY_HEADER));
		assert.ok(fitted.prompt.includes(bigBody));
		assert.ok(fitted.prompt.includes("请继续讲久期"));

		const rebuilt = buildMemoryRebuildMessages(record, record.messages, record.messages.length - 2);
		assert.equal(rebuilt.length, 3);
		assert.equal(rebuilt[0]!.role, "custom");
	});

	it("parses JSON station summary robustly and falls back deterministically on malformed output", () => {
		const record = makeMultiStationRecord();
		const span = partitionStationMessages(record.tree, record.messages).get("reserves")!;
		const ok = parseStationSummaryResponse(
			"```json\n{\"covered\":\"讲清准备金\",\"stuckPoint\":\"混淆存款\",\"breakthrough\":\"欠条类比\"}\n```",
			span.node,
			span.messages,
			{ model: "test:m" },
		);
		assert.equal(ok.summary.covered, "讲清准备金");
		assert.equal(ok.summary.model, "test:m");

		const fb = parseStationSummaryResponse("not json at all", span.node, span.messages);
		assert.equal(fb.summary.model, "deterministic");
		assert.ok(fb.summary.covered.length > 0);
		assert.ok(composeLayeredCompactionSummary(record, "增量说明").includes("增量说明"));
	});

	it("freezes all visited stations deterministically with 0 LLM calls when maxLlmStations is 0 and never blocks on background freeze", async () => {
		const record = makeMultiStationRecord();
		const store = makeFakeStore(record);
		const fakeEngine = { model: { provider: "test", id: "fake-model", api: "faux", contextWindow: 128_000, maxTokens: 4096 }, level: "off", streamFn: () => { throw new Error("unused"); } } as unknown as PiEngine;

		let llmCalls = 0;
		const frozen = await freezeVisitedStations(
			{
				chatStore: store,
				engine: fakeEngine,
				modelId: "test:fake-model",
				summarize: async () => {
					llmCalls++;
					throw new Error("foreground maxLlmStations=0 must not call LLM");
				},
			},
			record.id,
			{ maxLlmStations: 0, deterministicFallback: true },
		);
		assert.equal(llmCalls, 0);
		assert.equal(frozen.length, 2);
		assert.equal(store.getChat(record.id)!.memory?.stationSummaries.length, 2);

		// Also verify non-blocking return when an in-flight background freeze is already running.
		const record2 = makeMultiStationRecord();
		record2.id = "chat_mem_bg_race";
		const store2 = makeFakeStore(record2);
		let releaseBg!: () => void;
		const bgGate = new Promise<void>((resolve) => { releaseBg = resolve; });
		const bgPromise = freezeVisitedStations(
			{
				chatStore: store2,
				engine: fakeEngine,
				modelId: "test:fake-model",
				summarize: async () => {
					await bgGate;
					return { text: JSON.stringify({ covered: "bg ok" }), usage: ZERO_USAGE };
				},
			},
			record2.id,
			{ maxLlmStations: 2 },
		);
		const fgResult = await freezeVisitedStations(
			{
				chatStore: store2,
				engine: fakeEngine,
				modelId: "test:fake-model",
			},
			record2.id,
			{ maxLlmStations: 0, deterministicFallback: true },
		);
		assert.deepEqual(fgResult, []);
		releaseBg();
		await bgPromise;
	});
});
