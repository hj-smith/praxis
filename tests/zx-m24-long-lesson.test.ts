import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AssistantMessage, Message, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { ANTIGRAVITY_MODELS } from "../src/agent/antigravity/provider.ts";
import { createAntigravityStream } from "../src/agent/antigravity/stream.ts";
import { ANTIGRAVITY_REBUILD_TARGET, antigravityInputFrames, fitAntigravityPrompt } from "../src/agent/antigravity/input.ts";
import { CLAUDE_CODE_MODELS } from "../src/agent/claude-code/provider.ts";
import { createClaudeCodeStreamFunction } from "../src/agent/claude-code/stream.ts";
import { createMemoryCliSessionStore } from "../src/agent/cli-sessions.ts";
import { createFileCliSessionStore } from "../src/server/cli-sessions.ts";
import { estimateMessageTokens, estimateTextTokens, pruneOldToolResults } from "../src/core/compaction.ts";
import { sideChatLessonDocument } from "../src/core/side-chat.ts";
import { newUserMessage, sendToUserText, unescapeToolQuotes, type LhMessage } from "../src/core/native-messages.ts";
import { projectView } from "../src/core/view.ts";
import { ensureCompacted } from "../src/server/compaction.ts";
import type { ChatRecord } from "../src/core/contracts.ts";
import type { ChatStore } from "../src/core/ports.ts";

const agyModel = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon")!;
const claudeModel = CLAUDE_CODE_MODELS[0]!;
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/claude-code/fake-claude.mjs", import.meta.url));

function makeScriptedAgyChild(script: string, cwd: string) {
	return spawn(process.execPath, ["-e", script], { cwd, stdio: "pipe" });
}

test("Antigravity persists conversation_id, resumes with delta only, and transparently rebuilds on lost session", { timeout: 15_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "zx-m24-agy-store-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const storeFile = join(dir, "cli-sessions.json");
	const store1 = createFileCliSessionStore(() => storeFile);

	const launches: Array<{ args: string[]; stdin: string }> = [];
	let failNextResume = false;

	const makeStream = (store: ReturnType<typeof createFileCliSessionStore>) =>
		createAntigravityStream((args, cwd) => {
			const record = { args: [...args], stdin: "" };
			launches.push(record);
			const isResume = args.includes("--resume");
			const shouldFailResume = isResume && failNextResume;
			if (shouldFailResume) failNextResume = false;
			const script = shouldFailResume
				? `
					process.stdin.resume();
					process.stdin.on('end', () => {
						console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'conversation "conv-1" not found', usage: {} } }));
						process.exitCode = 1;
					});
				`
				: `
					let buf = '';
					process.stdin.setEncoding('utf8');
					process.stdin.on('data', d => buf += d);
					process.stdin.on('end', () => {
						const payload = JSON.parse(buf.trim());
						const convId = ${JSON.stringify(isResume ? "conv-1" : "conv-1")};
						console.log(JSON.stringify({ event: 'init', conversation_id: convId }));
						const reply = 'Reply:' + payload.message.content.slice(-24);
						console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: reply } }));
						console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: reply, usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 4 } } }));
					});
				`;
			const child = makeScriptedAgyChild(script, cwd);
			const origEnd = child.stdin.end.bind(child.stdin);
			child.stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
				if (typeof chunk === "string") record.stdin += chunk;
				return origEnd(chunk as never, ...(rest as []));
			}) as typeof child.stdin.end;
			return child;
		}, store);

	const stream1 = makeStream(store1);
	const u1: Message = { role: "user", content: "第一轮问题：什么是准备金？", timestamp: 1 };
	const a1 = await stream1(agyModel, normalizeContext({ systemPrompt: "UNIQUE_SYSTEM_PROMPT", messages: [u1] }), {
		sessionId: "chat_test_1",
		reasoning: "medium",
	}).result();
	assert.equal(a1.stopReason, "stop");
	assert.equal(launches.length, 1);
	assert.equal(launches[0]!.args.includes("--resume"), false);
	assert.match(launches[0]!.stdin, /UNIQUE_SYSTEM_PROMPT/);

	// Simulate server restart: new file-backed store reading the same cli-sessions.json
	const store2 = createFileCliSessionStore(() => storeFile);
	const stream2 = makeStream(store2);
	const u2: Message = { role: "user", content: "第二轮追问：利率下降为什么债券涨价？", timestamp: 2 };
	const a2 = await stream2(agyModel, normalizeContext({ systemPrompt: "UNIQUE_SYSTEM_PROMPT", messages: [u1, a1, u2] }), {
		sessionId: "chat_test_1",
		reasoning: "medium",
	}).result();
	assert.equal(a2.stopReason, "stop");
	assert.equal(launches.length, 2);
	assert.equal(launches[1]!.args[launches[1]!.args.indexOf("--resume") + 1], "conv-1");
	assert.doesNotMatch(launches[1]!.stdin, /UNIQUE_SYSTEM_PROMPT/, "resumed turn must not resend system prompt");
	assert.doesNotMatch(launches[1]!.stdin, /什么是准备金/, "resumed turn must not resend prior turn");
	assert.match(launches[1]!.stdin, /利率下降为什么债券涨价/);

	// Simulate lost CLI session on turn 3 -> transparent single rebuild without failing or switching models
	failNextResume = true;
	const u3: Message = { role: "user", content: "第三轮追问：贴现率呢？", timestamp: 3 };
	const a3 = await stream2(agyModel, normalizeContext({ systemPrompt: "UNIQUE_SYSTEM_PROMPT", messages: [u1, a1, u2, a2, u3] }), {
		sessionId: "chat_test_1",
		reasoning: "medium",
	}).result();
	assert.equal(a3.stopReason, "stop");
	assert.equal(launches.length, 4, "failed resume must trigger exactly one fresh rebuild");
	assert.equal(launches[2]!.args.includes("--resume"), true);
	assert.equal(launches[3]!.args.includes("--resume"), false);
	assert.match(launches[3]!.stdin, /UNIQUE_SYSTEM_PROMPT/);
	assert.match(launches[3]!.stdin, /贴现率呢/);
});

test("Claude Code persists session_id, resumes with delta only, and rebuilds when resume fails", { timeout: 15_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "zx-m24-cc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = createMemoryCliSessionStore();
	const calls: Array<{ args: string[]; stdinFile: string }> = [];
	let mode: "ok" | "resume-fail" = "ok";

	const runClaude = (args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
		const idx = calls.length;
		const stdinFile = join(dir, `stdin-${idx}.txt`);
		const scenarioFile = join(dir, `scenario-${idx}.jsonl`);
		const isResume = args.includes("--resume");
		const lines = isResume && mode === "resume-fail"
			? [
				JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "No conversation found with session ID: cc-sess-1" }),
				JSON.stringify({ fake: "exit", code: 1, stderr: "No conversation found with session ID: cc-sess-1" }),
			]
			: [
				JSON.stringify({ type: "system", subtype: "init", session_id: "cc-sess-1" }),
				JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } }),
				JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } }),
				JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `turn-${idx}` } } }),
				JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }),
				JSON.stringify({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } }),
				JSON.stringify({ type: "stream_event", event: { type: "message_stop" } }),
				JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "cc-sess-1" }),
			];
		if (isResume && mode === "resume-fail") mode = "ok";
		writeFileSync(scenarioFile, `${lines.join("\n")}\n`);
		calls.push({ args: [...args], stdinFile });
		const child = spawn(process.execPath, [FAKE_CLAUDE, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_CLAUDE_SCENARIO: scenarioFile, FAKE_CLAUDE_STDIN: stdinFile },
			stdio: ["pipe", "pipe", "pipe", "ipc"],
		});
		t.after(() => child.kill("SIGKILL"));
		return child as never;
	};

	const stream = createClaudeCodeStreamFunction(runClaude, store);
	const u1: Message = { role: "user", content: "First question", timestamp: 1 };
	const a1 = await stream(claudeModel, normalizeContext({ systemPrompt: "Tutor prompt", messages: [u1] }), { sessionId: "chat_cc" }).result();
	assert.equal(a1.stopReason, "stop");
	assert.equal(calls[0]!.args.includes("--no-session-persistence"), false);
	assert.equal(calls[0]!.args.includes("--resume"), false);

	const u2: Message = { role: "user", content: "Second question", timestamp: 2 };
	const a2 = await stream(claudeModel, normalizeContext({ systemPrompt: "Tutor prompt", messages: [u1, a1, u2] }), { sessionId: "chat_cc" }).result();
	assert.equal(a2.stopReason, "stop");
	assert.equal(calls[1]!.args[calls[1]!.args.indexOf("--resume") + 1], "cc-sess-1");
	const stdin2 = readFileSync(calls[1]!.stdinFile, "utf8");
	assert.match(stdin2, /Second question/);
	assert.doesNotMatch(stdin2, /First question/, "Claude resume must send only delta messages");

	mode = "resume-fail";
	const u3: Message = { role: "user", content: "Third question", timestamp: 3 };
	const a3 = await stream(claudeModel, normalizeContext({ systemPrompt: "Tutor prompt", messages: [u1, a1, u2, a2, u3] }), { sessionId: "chat_cc" }).result();
	assert.equal(a3.stopReason, "stop");
	assert.equal(calls.length, 4);
	assert.equal(calls[2]!.args.includes("--resume"), true);
	assert.equal(calls[3]!.args.includes("--resume"), false);
});

test("CJK token estimation fixes 3x underestimation while keeping ASCII exact", () => {
	assert.equal(estimateTextTokens("abcd".repeat(100)), 100);
	// 10,000 CJK chars -> 7,500 tokens (0.75/char) instead of 2,500
	assert.equal(estimateTextTokens("债".repeat(10_000)), 7_500);
	assert.equal(estimateMessageTokens(newUserMessage("债".repeat(4_000))), 3_000);
});

test("pruneOldToolResults sheds multi-KB old tool bloat while keeping recent results and quizzes intact", () => {
	const messages: LhMessage[] = [newUserMessage("开始上课")];
	for (let i = 0; i < 14; i++) {
		const isQuiz = i === 2;
		messages.push({
			id: `a_${i}`,
			role: "assistant",
			content: [{ type: "toolCall", id: `call_${i}`, name: isQuiz ? "quiz" : "read", arguments: {} }],
			timestamp: i * 2,
		} as never);
		messages.push({
			id: `tr_${i}`,
			role: "toolResult",
			toolCallId: `call_${i}`,
			toolName: isQuiz ? "quiz" : "read",
			content: [{ type: "text", text: `item-${i}-` + "数".repeat(4_000) }],
			isError: false,
			timestamp: i * 2 + 1,
		} as never);
	}
	const pruned = pruneOldToolResults(messages);
	const textOf = (id: string) => {
		const m = pruned.find((item) => item.id === id) as ToolResultMessage;
		return m.content[0]?.type === "text" ? m.content[0].text : "";
	};
	// Early bulky `read` toolResult is folded
	assert.match(textOf("tr_0"), /Earlier read result shortened/);
	// Early `quiz` toolResult is preserved verbatim
	assert.doesNotMatch(textOf("tr_2"), /shortened/);
	// Most recent 4 toolResults are preserved verbatim
	for (const id of ["tr_10", "tr_11", "tr_12", "tr_13"]) {
		assert.doesNotMatch(textOf(id), /shortened/);
	}
});

test("ensureCompacted triggers on UTF-8 byte cap and chunks oversized history for summarization", async () => {
	const messages: LhMessage[] = [];
	for (let i = 0; i < 30; i++) {
		messages.push(newUserMessage(`第${i}轮问题：` + "利率与债券价格推导细节".repeat(180)));
		messages.push({
			id: `asst_${i}`,
			role: "assistant",
			api: agyModel.api,
			provider: agyModel.provider,
			model: agyModel.id,
			stopReason: "stop",
			usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 600, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "text", text: `第${i}轮讲解：` + "现金流折现公式解释".repeat(220) }],
			timestamp: i,
		} as LhMessage & AssistantMessage);
	}
	let stored: ChatRecord = {
		id: "chat_byte_test",
		title: "Long lesson",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		messages,
	};
	const chatStore = {
		getChat: (id: string) => (id === stored.id ? stored : null),
		saveMessages: (_id: string, next: LhMessage[]) => { stored = { ...stored, messages: next }; },
		appendTurnUsage: () => {},
	} as unknown as ChatStore;

	const summaryPrompts: string[] = [];
	const usage: Usage = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	await ensureCompacted({
		chatStore,
		engine: { model: agyModel, streamFn: () => { throw new Error("unused"); } },
		modelId: "antigravity:gemini-4-neon",
		kind: "teach",
		thresholdTokens: 800_000, // Huge user setting — must still trigger via byte gate!
		maxInputBytes: 140_000,
		rebuildTargetBytes: ANTIGRAVITY_REBUILD_TARGET,
		measureInputBytes: (msgs) => Buffer.byteLength(JSON.stringify(msgs), "utf8"),
		summarizeMaxBytes: 60_000,
		systemPromptTokens: 1_000,
		summarize: async (prompt) => {
			summaryPrompts.push(prompt);
			assert.ok(Buffer.byteLength(prompt, "utf8") <= 60_000, `chunk prompt exceeded limit: ${Buffer.byteLength(prompt, "utf8")}`);
			return { summary: `Chunk summary #${summaryPrompts.length}`, usage };
		},
	}, stored.id);

	assert.ok(summaryPrompts.length >= 2, `expected multi-chunk summarization, got ${summaryPrompts.length}`);
	const marker = stored.messages.find((m) => m.role === "custom" && m.customType === "compaction");
	assert.ok(marker, "compaction marker must be persisted");
});

test("fitAntigravityPrompt preserves complete multi-turn history and antigravityInputFrames splits it cleanly", () => {
	const messages: Message[] = [];
	for (let i = 0; i < 20; i++) {
		messages.push({ role: "user", content: `Question ${i}: ` + "宏".repeat(2500), timestamp: i });
		messages.push({
			role: "toolResult",
			toolCallId: `c_${i}`,
			toolName: "read",
			content: [{ type: "text", text: "工".repeat(3000) }],
			isError: false,
			timestamp: i,
		});
	}
	messages.push({ role: "user", content: "利率下降为什么会导致债券涨价", timestamp: 999 });
	const fitted = fitAntigravityPrompt("System instructions", messages, ANTIGRAVITY_REBUILD_TARGET);
	assert.equal(fitted.trimmed, false);
	assert.match(fitted.prompt, /Question 0:/);
	assert.match(fitted.prompt, /利率下降为什么会导致债券涨价/);
	const frames = antigravityInputFrames(fitted.prompt);
	assert.ok(frames.length > 1, "oversized prompt is chunked into multiple frames without dropping turns");
	assert.match(frames[frames.length - 1]!, /利率下降为什么会导致债券涨价/);
});

test("sideChatLessonDocument caps uncompacted long lessons instead of dumping 100+ turns", () => {
	const messages: LhMessage[] = [];
	for (let i = 0; i < 80; i++) {
		messages.push(newUserMessage(`学生提问 ${i}：` + "细节".repeat(300)));
		messages.push({
			id: `t_${i}`,
			role: "assistant",
			api: agyModel.api,
			provider: agyModel.provider,
			model: agyModel.id,
			stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "text", text: `老师讲解 ${i}：` + "推导".repeat(350) }],
			timestamp: i,
		} as LhMessage & AssistantMessage);
	}
	const doc = sideChatLessonDocument(messages);
	const bytes = Buffer.byteLength(doc, "utf8");
	assert.ok(bytes <= 52_000, `side chat lesson document too large: ${bytes} bytes`);
	assert.match(doc, /学生提问 0/);
	assert.match(doc, /老师讲解 79/);
	assert.match(doc, /Earlier lesson turns omitted/);
});

test("projectView and sendToUserText unescape double-escaped quotes in questions, options, and send_to_user (including old messages)", () => {
	assert.equal(unescapeToolQuotes('为什么说\\"贵\\"？'), '为什么说"贵"？');
	assert.equal(
		sendToUserText({ type: "toolCall", id: "s1", name: "send_to_user", arguments: { message: '这就是\\"折价\\"的含义。' } }),
		'这就是"折价"的含义。',
	);

	const messages: LhMessage[] = [
		{
			id: "a1",
			role: "assistant",
			api: agyModel.api,
			provider: agyModel.provider,
			model: agyModel.id,
			stopReason: "toolUse",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{ type: "toolCall", id: "s1", name: "send_to_user", arguments: { message: '先看\\"利率\\"变化。' } },
				{
					type: "toolCall",
					id: "q_old",
					name: "quiz",
					arguments: {
						question: '下面哪个代表\\"面值\\"？',
						options: [{ label: '\\"100元\\"', correct: true }, { label: '\\"90元\\"', correct: false }],
						details: '参考\\"票面\\"说明',
						explanation: '债券\\"面值\\"到期还本。',
					},
				},
			],
			timestamp: 1,
		} as LhMessage & AssistantMessage,
		{
			id: "tr_old",
			role: "toolResult",
			toolCallId: "q_old",
			toolName: "quiz",
			content: [{ type: "text", text: "answered" }],
			details: {
				kind: "quiz",
				questionText: '下面哪个代表\\"面值\\"？',
				options: [{ index: 1, label: '\\"100元\\"' }, { index: 2, label: '\\"90元\\"' }],
				answers: [{ index: 1, label: '\\"100元\\"' }],
				explanation: '债券\\"面值\\"到期还本。',
				thinking: '用户原文保留 \\"转义\\"',
				correct: true,
			},
			isError: false,
			timestamp: 2,
		} as LhMessage & ToolResultMessage,
		{
			id: "a2",
			role: "assistant",
			api: agyModel.api,
			provider: agyModel.provider,
			model: agyModel.id,
			stopReason: "toolUse",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [
				{
					type: "toolCall",
					id: "q_pending",
					name: "quiz",
					arguments: {
						question: '什么是\\"久期\\"？',
						options: [{ label: '\\"敏感度\\"', correct: true }, { label: '\\"期限\\"', correct: false }],
					},
				},
			],
			timestamp: 3,
		} as LhMessage & AssistantMessage,
	];

	const view = projectView(messages);
	const parts = view.flatMap((m) => m.parts);
	const prose = parts.find((p) => p.type === "text");
	assert.equal(prose?.text, '先看"利率"变化。');

	const oldQuiz = parts.find((p) => p.toolCallId === "q_old");
	assert.equal((oldQuiz?.input as { question: string }).question, '下面哪个代表"面值"？');
	assert.equal((oldQuiz?.input as { options: Array<{ label: string }> }).options[0]!.label, '"100元"');
	assert.equal((oldQuiz?.output as { questionText: string }).questionText, '下面哪个代表"面值"？');
	assert.equal((oldQuiz?.output as { options: Array<{ label: string }> }).options[0]!.label, '"100元"');
	assert.equal((oldQuiz?.output as { explanation: string }).explanation, '债券"面值"到期还本。');
	assert.equal((oldQuiz?.output as { thinking: string }).thinking, '用户原文保留 \\"转义\\"');

	const pendingQuiz = parts.find((p) => p.toolCallId === "q_pending");
	assert.equal((pendingQuiz?.input as { question: string }).question, '什么是"久期"？');
	assert.equal((pendingQuiz?.input as { options: Array<{ label: string }> }).options[0]!.label, '"敏感度"');
});

test("unescapeToolQuotes restores literal \\n and \\t for SVG code fences while preserving LaTeX commands", () => {
	const rawSvgQuestion = '看下方示意图：\\n```svg\\n<svg viewBox=\\"0 0 100 50\\"><text>A</text></svg>\\n```\\n第一列\\t第二列';
	assert.equal(
		unescapeToolQuotes(rawSvgQuestion),
		'看下方示意图：\n```svg\n<svg viewBox="0 0 100 50"><text>A</text></svg>\n```\n第一列\t第二列',
	);

	// LaTeX commands starting with \n or \t followed by lowercase letters must stay intact
	const latex = '若 $\\nabla f \\neq 0$ 且 $\\theta \\times \\tan x = 1$，求极值。\\n下一步：\\t验证边界';
	assert.equal(
		unescapeToolQuotes(latex),
		'若 $\\nabla f \\neq 0$ 且 $\\theta \\times \\tan x = 1$，求极值。\n下一步：\t验证边界',
	);
});
