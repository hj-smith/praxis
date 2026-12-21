import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, fauxText, type AssistantMessage, type StreamFunction } from "@earendil-works/pi-ai";
import {
	createRepetitionStreamGuard,
	detectRepetitionLoop,
	REPETITION_ABORT_MESSAGE,
} from "../src/core/repetition-guard.ts";
import { endsInFailedTurn } from "../src/core/input-events.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { PiEngine } from "../src/agent/models.ts";
import { runPiTurn } from "../src/server/pi/ui-stream.ts";

assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; these tests must not invoke real providers.");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-repetition-guard-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest: realHandleChatRequest } = await import("../src/server/chat-handler.ts");
const handleChatRequest: typeof realHandleChatRequest = (request, factory) =>
	realHandleChatRequest(request, factory, undefined, async () => []);
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { getCliSessionStore } = await import("../src/agent/cli-sessions.ts");

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const REAL_LESSON_PROSE = [
	"### 苯环的共振稳定化能",
	"",
	"实验测得环己烯加氢放热约 $120\\text{ kJ/mol}$，若苯环是三个孤立双键（假想的环己三烯），加氢放热应为 $3 \\times 120 = 360\\text{ kJ/mol}$。但实测苯加氢仅放热 $208\\text{ kJ/mol}$，两者之差约 $152\\text{ kJ/mol}$ 就是共轭离域带来的共振稳定化能。",
	"",
	"```plot",
	'{"type":"bar","data":[{"label":"假想环己三烯","value":360},{"label":"真实苯环","value":208}]}',
	"```",
	"",
	"下面我们通过一道选择题来检验这一概念。",
].join("\n");

const REAL_STALL_PREFIX = [
	"---",
	"",
	"作答如下：",
	"",
	"---",
	"",
	"请作答：",
	"",
	"---",
	"",
	"请完成题目：",
	"",
	"---",
	"",
	"出题：",
	"",
	"---",
	"",
	"发题：",
	"",
	"---",
	"",
	"请：",
	"",
	"---",
	"",
	"。",
].join("\n");

function parseWireFrames(wire: string): Array<Record<string, unknown> | "[DONE]"> {
	return wire
		.split("\n\n")
		.filter(Boolean)
		.map((frame) => {
			const payload = frame.slice("data: ".length);
			return payload === "[DONE]" ? "[DONE]" : JSON.parse(payload) as Record<string, unknown>;
		});
}

function makeStreamingAgent(chunks: string[], blockType: "text" | "thinking" = "text") {
	const listeners: Array<(event: AgentEvent) => void> = [];
	let abortCalls = 0;
	let aborted = false;

	const baseAssistant = (): AssistantMessage => ({
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "antigravity",
		model: "gemini-4-neon",
		usage: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "pending",
		timestamp: 123456,
	});

	const agent = {
		state: { messages: [] as AgentMessage[] },
		subscribe(listener: (event: AgentEvent) => void) {
			listeners.push(listener);
			return () => {};
		},
		abort() {
			abortCalls++;
			aborted = true;
		},
		async continue() {
			await Promise.resolve();
			const emit = (event: AgentEvent) => {
				for (const listener of listeners) listener(event);
			};
			const partial = baseAssistant();
			partial.content = [blockType === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" }];
			emit({ type: "agent_start" });
			emit({ type: "turn_start" });
			emit({ type: "message_start", message: structuredClone(partial) });

			let acc = "";
			for (const chunk of chunks) {
				acc += chunk;
				if (blockType === "text") {
					partial.content = [{ type: "text", text: acc }];
				} else {
					partial.content = [{ type: "thinking", thinking: acc }];
				}
				emit({ type: "message_update", message: structuredClone(partial), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk, partial: structuredClone(partial) } } as AgentEvent);
				if (aborted) {
					// Simulate one extra buffered junk chunk arriving right after abort() before stream teardown.
					acc += "\n\n---\n\n.\n\n---\n\n.TRAILING_JUNK";
					if (blockType === "text") {
						partial.content = [{ type: "text", text: acc }];
					} else {
						partial.content = [{ type: "thinking", thinking: acc }];
					}
					emit({ type: "message_update", message: structuredClone(partial), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "", partial: structuredClone(partial) } } as AgentEvent);
					break;
				}
			}

			const finalMessage: AssistantMessage = {
				...structuredClone(partial),
				stopReason: aborted ? "aborted" : "stop",
				...(aborted ? { errorMessage: "Request was aborted" } : {}),
			};
			agent.state.messages = [finalMessage];
			emit({ type: "message_end", message: finalMessage });
			emit({ type: "turn_end", message: finalMessage, toolResults: [] });
			emit({ type: "agent_end", messages: [finalMessage] });
		},
	};

	return {
		agent: agent as unknown as Agent,
		get abortCalls() { return abortCalls; },
	};
}

describe("repetition-guard detector", () => {
	it("replays the real classroom incident (stall prefix + --- . collapse) and trims cleanly to prose end", () => {
		const collapsedTail = "\n\n---\n\n.".repeat(18);
		const full = `${REAL_LESSON_PROSE}\n\n${REAL_STALL_PREFIX}${collapsedTail}`;
		const hit = detectRepetitionLoop(full);
		assert.ok(hit, "expected repetition loop hit");
		assert.equal(hit.triggered, true);
		assert.equal(full.slice(0, hit.trimIndex), REAL_LESSON_PROSE);
	});

	it("catches the divider + varied short prompt stall before collapse reaches 12 groups", () => {
		const prompts = [
			"作答如下：", "请作答：", "请完成题目：", "开始做题：", "出题：", "发题：",
			"请回答：", "请选择：", "请判断：", "来答题：", "请：", "。",
		];
		const stall = prompts.map((p) => `---\n\n${p}`).join("\n\n");
		const full = `${REAL_LESSON_PROSE}\n\n${stall}`;
		const hit = detectRepetitionLoop(full);
		assert.ok(hit, "expected hr-short-line-stall hit");
		assert.equal(hit.reason, "hr-short-line-stall");
		assert.equal(full.slice(0, hit.trimIndex), REAL_LESSON_PROSE);
	});

	it("detects short exact-period loops including mid-period truncation", () => {
		const prose = "这里是正常的一段完整化学机理解释。";
		const loop = "请点击继续作答。\n".repeat(16) + "请点击";
		const full = `${prose}\n\n${loop}`;
		const hit = detectRepetitionLoop(full);
		assert.ok(hit, "expected short exact-period hit");
		assert.match(hit.reason, /^exact-period:/);
		assert.equal(full.slice(0, hit.trimIndex), prose);
	});

	it("detects medium-sentence exact-period loops (41..240 chars, >= 6 reps)", () => {
		const prose = "第一步：写出速率决定步骤的过渡态结构，并比较两个取代基的诱导效应与共轭效应。";
		const sentence = "接下来让我们立刻通过下面这道精选的随堂测验题来检验刚才学过的核心结论是否已经真正掌握。\n";
		assert.ok(sentence.length >= 41 && sentence.length <= 240);
		const full = `${prose}\n\n${sentence.repeat(7)}`;
		const hit = detectRepetitionLoop(full);
		assert.ok(hit, "expected medium exact-period hit");
		assert.match(hit.reason, /^exact-period:/);
		assert.equal(full.slice(0, hit.trimIndex), prose);
	});

	it("detects single-character spam outside code blocks and tables", () => {
		const prose = "正常讲解末尾。";
		const full = `${prose}\n${".".repeat(220)}`;
		const hit = detectRepetitionLoop(full);
		assert.ok(hit);
		assert.equal(hit.reason, "single-char-run");
		assert.equal(full.slice(0, hit.trimIndex), prose);
	});

	it("throttles high-frequency checks via createRepetitionStreamGuard", () => {
		const guard = createRepetitionStreamGuard({ minCheckLength: 120, stepChars: 64 });
		let text = REAL_LESSON_PROSE + "\n\n" + REAL_STALL_PREFIX;
		assert.equal(guard.checkBlock(0, "text", text), null);
		let hit = null;
		for (let i = 0; i < 30; i++) {
			text += "\n\n---\n\n.";
			hit = guard.checkBlock(0, "text", text);
			if (hit) break;
		}
		assert.ok(hit, "expected throttled guard to trigger promptly");
		assert.equal(text.slice(0, hit.trimIndex), REAL_LESSON_PROSE);
	});
});

describe("repetition-guard false-positive protection", () => {
	it("never flags a 30-row Markdown table with repeated cells or long separator lines", () => {
		const header = [
			"| 序号 | 状态 | 电荷 | 说明 |",
			"|" + "-".repeat(220) + "|---|---|---|",
		];
		const rows = Array.from({ length: 30 }, () => "| 0 | 稳定 | 0 | 基准态 |");
		const table = `以下是对照数据表：\n\n${[...header, ...rows].join("\n")}`;
		assert.equal(detectRepetitionLoop(table), null);
	});

	it("never flags fenced code blocks (code, plot JSON, SVG, Mermaid)", () => {
		const plotJson = "```plot\n" + Array.from({ length: 25 }, () => '  {"x": 0, "y": 1, "series": "A"},').join("\n");
		assert.equal(detectRepetitionLoop(plotJson), null);

		const svg = "```svg\n<svg>\n" + Array.from({ length: 25 }, () => '  <circle cx="10" cy="10" r="2" fill="#000" />').join("\n");
		assert.equal(detectRepetitionLoop(svg), null);

		const mermaid = "```mermaid\ngraph TD\n" + Array.from({ length: 20 }, () => "  A --> B").join("\n");
		assert.equal(detectRepetitionLoop(mermaid), null);

		const singleCharInCode = "```text\n" + "=".repeat(260);
		assert.equal(detectRepetitionLoop(singleCharInCode), null);
	});

	it("never flags LaTeX matrices and multiline equations", () => {
		const matrix = "$$\n\\begin{pmatrix}\n" + Array.from({ length: 20 }, () => "0 & 0 & 0 & 0 & 0 \\\\").join("\n");
		assert.equal(detectRepetitionLoop(matrix), null);

		const closedMatrix = "$$\n\\begin{bmatrix}\n" + Array.from({ length: 20 }, () => "1 & 0 & 0 \\\\").join("\n") + "\n\\end{bmatrix}\n$$";
		assert.equal(detectRepetitionLoop(closedMatrix), null);
	});

	it("never flags 25 varied numbered or bulleted list items", () => {
		const list = Array.from(
			{ length: 25 },
			(_, i) => `${i + 1}. 第 ${i + 1} 条要点：说明官能团 #${i + 1} 在溶剂极性变化下的反应速率差异。`,
		).join("\n");
		assert.equal(detectRepetitionLoop(list), null);
	});

	it("never flags normal multi-section prose separated by many --- dividers", () => {
		const sections = Array.from(
			{ length: 16 },
			(_, i) => `### 第 ${i + 1} 节：热力学判据\n\n当温度与压力保持恒定时，第 ${i + 1} 步基元反应的吉布斯自由能变决定了自发方向。`,
		).join("\n\n---\n\n");
		assert.equal(detectRepetitionLoop(sections), null);
	});
});

describe("runPiTurn streaming repetition circuit-breaker", () => {
	it("aborts immediately on real incident replay, trims wire frames and persisted message, and marks stopReason error", async () => {
		const chunks = [
			REAL_LESSON_PROSE + "\n\n",
			REAL_STALL_PREFIX,
			...Array.from({ length: 30 }, () => "\n\n---\n\n."),
		];
		const mock = makeStreamingAgent(chunks, "text");
		let cycleAborts = 0;
		let guardInfo: { reason: string; trimIndex: number; blockType: "text" | "thinking" } | undefined;
		let finishedMessages: AgentMessage[] = [];
		let finishedAborted: boolean | undefined;

		const handle = runPiTurn({
			agent: mock.agent,
			requestCycle: {
				bindRelease() {},
				hold() { return false; },
				abort() { cycleAborts++; },
				deniedBeforeDispatch: false,
				locallyRejected: false,
				finishNativeCycle(messages: AgentMessage[]) { return { action: "done", messages }; },
			} as never,
			updateFlushMs: 5,
			onRepetitionAbort(info) { guardInfo = info; },
			onFinish(messages, isAborted) {
				finishedMessages = messages;
				finishedAborted = isAborted;
			},
		});

		const wire = await new Response(handle.subscribe()).text();
		const frames = parseWireFrames(wire);

		assert.equal(mock.abortCalls, 1, "agent.abort() must be called once");
		assert.equal(cycleAborts, 1, "requestCycle.abort() must be called once");
		assert.ok(guardInfo, "onRepetitionAbort callback must fire");
		assert.equal(guardInfo.blockType, "text");
		assert.equal(finishedAborted, false, "repetition circuit-break must not look like user manual abort");

		// Verify wire frames: no trailing junk after abort, message_end is clean & stopReason=error
		const messageUpdates = frames.filter((f): f is Record<string, unknown> => typeof f === "object" && f.type === "message_update");
		assert.ok(messageUpdates.length >= 1);
		for (const upd of messageUpdates) {
			const msg = upd.message as AssistantMessage;
			const text = msg.content[0]?.type === "text" ? msg.content[0].text : "";
			assert.equal(text.includes("TRAILING_JUNK"), false, "buffered post-abort chunks must be suppressed");
		}

		const messageEnd = frames.find((f): f is Record<string, unknown> => typeof f === "object" && f.type === "message_end");
		assert.ok(messageEnd);
		const endMsg = messageEnd.message as AssistantMessage;
		assert.equal(endMsg.stopReason, "error");
		assert.equal(endMsg.errorMessage, REPETITION_ABORT_MESSAGE);
		assert.equal(endMsg.content[0]?.type === "text" ? endMsg.content[0].text : "", REAL_LESSON_PROSE);

		// Verify onFinish settled message matches wire cleanly
		assert.equal(finishedMessages.length, 1);
		const persisted = finishedMessages[0] as AssistantMessage;
		assert.equal(persisted.stopReason, "error");
		assert.equal(persisted.errorMessage, REPETITION_ABORT_MESSAGE);
		assert.equal(persisted.content[0]?.type === "text" ? persisted.content[0].text : "", REAL_LESSON_PROSE);
	});

	it("aborts and trims repetition loops inside thinking blocks", async () => {
		const cleanThinking = "First analyze the boundary conditions carefully.";
		const chunks = [
			cleanThinking + "\n",
			...Array.from({ length: 24 }, () => "Wait, let me check again.\n"),
		];
		const mock = makeStreamingAgent(chunks, "thinking");
		let guardBlockType: string | undefined;
		let finished: AgentMessage[] = [];

		const handle = runPiTurn({
			agent: mock.agent,
			updateFlushMs: 5,
			onRepetitionAbort(info) { guardBlockType = info.blockType; },
			onFinish(messages) { finished = messages; },
		});

		await new Response(handle.subscribe()).text();
		assert.equal(mock.abortCalls, 1);
		assert.equal(guardBlockType, "thinking");
		const persisted = finished[0] as AssistantMessage;
		assert.equal(persisted.stopReason, "error");
		assert.equal(persisted.errorMessage, REPETITION_ABORT_MESSAGE);
		assert.equal(persisted.content[0]?.type === "thinking" ? persisted.content[0].thinking : "", cleanThinking);
	});

	it("preserves manual user handle.abort() semantics as stopReason aborted", async () => {
		let resolveHold!: () => void;
		const listeners: Array<(event: AgentEvent) => void> = [];
		let aborted = false;
		const agent = {
			state: { messages: [] as AgentMessage[] },
			subscribe(listener: (event: AgentEvent) => void) { listeners.push(listener); return () => {}; },
			abort() { aborted = true; resolveHold(); },
			async continue() {
				const partial: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "正常讲到一半" }],
					api: "openai-completions",
					provider: "openrouter",
					model: "test",
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "pending",
					timestamp: 1,
				};
				for (const l of listeners) l({ type: "message_start", message: partial });
				for (const l of listeners) l({ type: "message_update", message: partial, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "正常讲到一半", partial } } as AgentEvent);
				await new Promise<void>((r) => { resolveHold = r; });
				const finalMsg: AssistantMessage = { ...partial, stopReason: aborted ? "aborted" : "stop", errorMessage: "Request was aborted" };
				agent.state.messages = [finalMsg];
				for (const l of listeners) l({ type: "message_end", message: finalMsg });
				for (const l of listeners) l({ type: "agent_end", messages: [finalMsg] });
			},
		} as unknown as Agent;

		let finishedAborted: boolean | undefined;
		let finished: AgentMessage[] = [];
		const handle = runPiTurn({
			agent,
			onFinish(messages, isAborted) {
				finished = messages;
				finishedAborted = isAborted;
			},
		});
		const streamPromise = new Response(handle.subscribe()).text();
		await Promise.resolve();
		handle.abort();
		await streamPromise;

		assert.equal(finishedAborted, true);
		assert.equal((finished[0] as AssistantMessage).stopReason, "aborted");
	});
});

describe("chat-handler CLI cursor isolation on repetition circuit-break", () => {
	it("clears antigravity & claude-code CLI cursors on repetition abort and allows clean retry", async () => {
		const chat = chatStore.createChat("Repetition guard chat-handler test");
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "test-model" } });
		const seedMessages: LhMessage[] = [
			{ id: "u1", role: "user", content: "讲一下苯环共振稳定化能", timestamp: 1 } as LhMessage,
			{
				id: "a1",
				role: "assistant",
				content: [{ type: "text", text: "好的，我们先回顾一下键长与能量。" }],
				api: "openai-completions",
				provider: "openrouter",
				model: "test-model",
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 2,
			} as LhMessage,
		];
		chatStore.saveMessages(chat.id, seedMessages);

		// Pre-seed both CLI resume cursors to simulate an ongoing --resume session.
		const cliStore = getCliSessionStore();
		cliStore.set({
			provider: "antigravity",
			key: chat.id,
			cliSessionId: "agy-polluted-conv",
			model: "gemini-4-neon-high",
			configHash: "cfg",
			messageHashes: ["h1", "h2"],
			updatedAt: Date.now(),
		});
		cliStore.set({
			provider: "claude-code",
			key: chat.id,
			cliSessionId: "cc-polluted-conv",
			model: "claude-opus-4-6:high",
			configHash: "cfg",
			messageHashes: ["h1", "h2"],
			updatedAt: Date.now(),
		});

		const baseModel = createFauxCore({}).getModel();
		const loopingStreamFn: StreamFunction = (model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				const msg: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { input: 50, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "pending",
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_start", contentIndex: 0, partial: msg });
				const parts = [
					REAL_LESSON_PROSE + "\n\n",
					REAL_STALL_PREFIX,
					...Array.from({ length: 25 }, () => "\n\n---\n\n."),
				];
				for (const delta of parts) {
					if (options?.signal?.aborted) {
						msg.stopReason = "aborted";
						msg.errorMessage = "Request was aborted";
						stream.push({ type: "error", reason: "aborted", error: msg });
						stream.end();
						return;
					}
					(msg.content[0] as { type: "text"; text: string }).text += delta;
					stream.push({ type: "text_delta", contentIndex: 0, delta, partial: msg });
					await Promise.resolve();
				}
				msg.stopReason = "stop";
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			})();
			return stream;
		};

		const loopingEngine: PiEngine = { model: baseModel, streamFn: loopingStreamFn };
		const res1 = await handleChatRequest(
			new Request("http://test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "继续讲并出题" } }),
			}),
			(opts) => createTeacherAgent(undefined, { ...opts, engine: loopingEngine }),
		);
		assert.equal(res1.status, 200);
		const handle1 = runningTurn(chat.id);
		if (handle1) await new Response(handle1.subscribe()).text();

		// Cursors must be purged so Retry never resumes into the collapsed CLI state.
		assert.equal(cliStore.get("antigravity", chat.id), undefined, "antigravity cursor must be cleared after repetition abort");
		assert.equal(cliStore.get("claude-code", chat.id), undefined, "claude-code cursor must be cleared after repetition abort");

		const afterAbort = chatStore.getChat(chat.id)!;
		assert.equal(endsInFailedTurn(afterAbort.messages), true, "failed turn must expose Retry button on frontend");
		const lastMsg = afterAbort.messages.at(-1) as LhMessage & AssistantMessage;
		assert.equal(lastMsg.role, "assistant");
		assert.equal(lastMsg.stopReason, "error");
		assert.equal(lastMsg.errorMessage, REPETITION_ABORT_MESSAGE);
		assert.equal(lastMsg.content[0]?.type === "text" ? lastMsg.content[0].text : "", REAL_LESSON_PROSE);

		// Now click Retry with a healthy model response.
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage([fauxText("重试成功：现在正式进入下一道练习题。")])]);
		const healthyEngine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };

		const res2 = await handleChatRequest(
			new Request("http://test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: chat.id, input: { type: "retry" } }),
			}),
			(opts) => createTeacherAgent(undefined, { ...opts, engine: healthyEngine }),
		);
		assert.equal(res2.status, 200);
		const handle2 = runningTurn(chat.id);
		if (handle2) await new Response(handle2.subscribe()).text();

		const afterRetry = chatStore.getChat(chat.id)!;
		assert.equal(endsInFailedTurn(afterRetry.messages), false);
		const retriedMsg = afterRetry.messages.at(-1) as LhMessage & AssistantMessage;
		assert.equal(retriedMsg.stopReason, "stop");
		assert.equal(retriedMsg.content[0]?.type === "text" ? retriedMsg.content[0].text : "", "重试成功：现在正式进入下一道练习题。");
	});
});
