import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { after, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { AssistantMessage, Message, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { LhMessage } from "../src/core/index.ts";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";

const testData = fs.mkdtempSync(path.join(os.tmpdir(), "lh-zx-m52-"));
process.env.LH_DATA_DIR = testData;
after(() => fs.rmSync(testData, { recursive: true, force: true }));

const {
	ANTIGRAVITY_MODELS,
	buildAntigravityModel,
	resolveAntigravityModel,
} = await import("../src/agent/antigravity/provider.ts");
const { createAntigravityStream } = await import("../src/agent/antigravity/stream.ts");
const { createMemoryCliSessionStore } = await import("../src/agent/cli-sessions.ts");
const { piEngineForSpec, piModels } = await import("../src/agent/models.ts");
const {
	ANTIGRAVITY_PROVIDER,
	CLAUDE_CODE_PROVIDER,
	estimatedContextTokens,
	measuredContextTokens,
	newUserMessage,
	repairMathForDisplay,
	unescapeToolQuotes,
} = await import("../src/core/index.ts");
const {
	catalogContextLimits,
	modelCatalog,
	projectModelDto,
} = await import("../src/server/model-catalog.ts");
const { modelServicesRequest } = await import("../src/server/model-services.ts");
const { effectiveThresholdTokens, ensureCompacted } = await import("../src/server/compaction.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { StatsBar, formatContextMeasurement } = await import("../components/stats-bar.tsx");
const { ToolContentResponse } = await import("../components/ai-elements/message.tsx");

// Real sample from chat_mxeau9vc_a23538e6.json message #296 quiz.arguments.explanation
const REAL_EXPLANATION_296 =
	"短时间内，系统能跨过约 $16\\\\ \\\\text{kcal/mol}$ 的能垒，但跨不过 $19\\\\ \\\\text{kcal/mol}$ 的能垒。$I \\\\to X$ 的正向能垒只有 $15\\\\ \\\\text{kcal/mol}$，远低于 $I \\\\to Y$ 的 $19\\\\ \\\\text{kcal/mol}$，因此短时间内几乎只生成 $X$。\\\\n\\\\n升温并充分反应后，系统能跨过约 $22\\\\ \\\\text{kcal/mol}$ 的能垒。此时：\\\\n- $X$ 退回 $I$ 的逆向能垒是 $15 - (-3) = 18\\\\ \\\\text{kcal/mol}$，可以反复退回；\\\\n- $I \\\\to Y$ 的正向能垒是 $19\\\\ \\\\text{kcal/mol}$，可以越过；\\\\n- $Y$ 退回 $I$ 的逆向能垒高达 $19 - (-12) = 31\\\\ \\\\text{kcal/mol}$，几乎退不回来。\\\\n\\\\n因此料会不断从 $X$ 退回 $I$，再落入更深的势阱 $Y$，最终主产物变为 $Y$。";

function withAntigravityInstalled(fn: () => void | Promise<void>) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-"));
	const bin = path.join(dir, process.platform === "win32" ? "agy.exe" : "agy");
	fs.writeFileSync(bin, "");
	const prevBin = process.env.PRAXIS_ANTIGRAVITY_BIN;
	const prevSettings = readSettings();
	process.env.PRAXIS_ANTIGRAVITY_BIN = bin;
	writeSettings({ ...(prevSettings ?? { version: 1 }), antigravity: { enabled: true } });
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			if (prevBin === undefined) delete process.env.PRAXIS_ANTIGRAVITY_BIN;
			else process.env.PRAXIS_ANTIGRAVITY_BIN = prevBin;
			if (prevSettings) writeSettings(prevSettings);
			else writeSettings({ version: 1 });
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

describe("ZX-M52 Task 1: Antigravity terminal tool-use settle, usage backfill, resume cursor, and no premature compaction", () => {
	it("settles a held terminal quiz turn, returns real usage, persists --resume cursor, and hits incremental resume on next turn", { timeout: 15_000 }, async (t) => {
		const store = createMemoryCliSessionStore();
		const launches: Array<{ args: string[]; stdin: string }> = [];
		const model = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon")!;
		const tools: Tool[] = [
			{
				name: "quiz",
				description: "Ask a multiple-choice question",
				parameters: { type: "object", properties: { question: { type: "string" } } },
			},
		];

		const req = createRequire(import.meta.url);
		const mcpClientPath = req.resolve("@modelcontextprotocol/sdk/client/index.js");
		const mcpHttpPath = req.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js");
		const script = `
			const { readFileSync } = require('node:fs');
			const { Client } = require(${JSON.stringify(mcpClientPath)});
			const { StreamableHTTPClientTransport } = require(${JSON.stringify(mcpHttpPath)});
			(async () => {
				let buf = '';
				process.stdin.setEncoding('utf8');
				for await (const chunk of process.stdin) buf += chunk;
				const payload = JSON.parse(buf.trim());
				const isResume = process.argv.includes('--resume');
				const emit = (e) => console.log(JSON.stringify(e));
				emit({ event: 'init', conversation_id: 'conv-quiz-1' });
				if (!isResume) {
					const config = JSON.parse(readFileSync('.agents/mcp_config.json', 'utf8')).mcpServers.learnharness;
					const client = new Client({ name: 'fake-agy-quiz', version: '1' });
					await client.connect(new StreamableHTTPClientTransport(new URL(config.serverUrl), { requestInit: { headers: config.headers } }));
					try {
						emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '先做一道题。' } });
						const reply = await client.callTool({ name: 'quiz', arguments: { question: '1+1=?' } });
						const ackText = reply.content?.[0]?.text || '';
						if (!ackText.includes('this step is complete') || ackText.includes('Do not call any tools')) {
							throw new Error('incorrect terminal ack: ' + ackText);
						}
						emit({
							event: 'result',
							result: {
								conversation_id: 'conv-quiz-1',
								status: 'SUCCESS',
								response: 'OK',
								usage: { input_tokens: 38900, output_tokens: 420, cache_read_tokens: 12000 },
							},
						});
					} finally {
						await client.close();
					}
				} else {
					const content = payload.message.content;
					emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '收到答案：' + content.slice(-20) } });
					emit({
						event: 'result',
						result: {
							conversation_id: 'conv-quiz-1',
							status: 'SUCCESS',
							response: '收到答案：' + content.slice(-20),
							usage: { input_tokens: 41200, output_tokens: 300, cache_read_tokens: 35000 },
						},
					});
				}
			})().catch((err) => { console.error(err); process.exitCode = 1; });
		`;

		const stream = createAntigravityStream((args, cwd) => {
			const record = { args: [...args], stdin: "" };
			launches.push(record);
			const child = spawn(process.execPath, ["-e", script, ...args], { cwd, stdio: "pipe" });
			const origEnd = child.stdin.end.bind(child.stdin);
			child.stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
				if (typeof chunk === "string") record.stdin += chunk;
				return origEnd(chunk as never, ...(rest as []));
			}) as typeof child.stdin.end;
			t.after(() => { if (child.exitCode === null) child.kill(); });
			return child;
		}, store);

		const u1: Message = { role: "user", content: "讲一下动力学与热力学控制", timestamp: 1 };
		const turn1 = await stream(
			model,
			normalizeContext({ systemPrompt: "UNIQUE_TEACHER_PROMPT", messages: [u1], tools }),
			{ sessionId: "chat_quiz_settle", reasoning: "medium" },
		).result();

		assert.equal(turn1.stopReason, "toolUse");
		assert.equal(turn1.usage.totalTokens, 0, "toolUse turn initially completes before CLI result arrives");
		const quizCall = turn1.content.find((b) => b.type === "toolCall");
		assert.ok(quizCall && quizCall.name === "quiz");

		// Settle the held CLI process in the background (simulating chat-handler onFinish)
		const settled = await stream.settleHeldTurn(
			{ sessionId: "chat_quiz_settle", toolCallIds: [quizCall.id] },
			{ assistantMessage: turn1, persistedToolResults: [] },
		);
		assert.ok(settled, "held terminal turn must settle cleanly");
		assert.equal(settled.conversationId, "conv-quiz-1");
		assert.equal(settled.cursorSaved, true);
		assert.equal(settled.usage.input, 38900);
		assert.equal(settled.usage.output, 420);
		assert.equal(settled.usage.cacheRead, 12000);
		assert.equal(settled.usage.totalTokens, 51320);

		const savedCursor = store.get("antigravity", "chat_quiz_settle");
		assert.ok(savedCursor, "cli session cursor must be saved");
		assert.equal(savedCursor.cliSessionId, "conv-quiz-1");
		assert.equal(savedCursor.messageHashes.length, 2, "cursor covers [user, assistant(quiz)]");

		// Next turn: learner submits answer -> must hit --resume incrementally!
		const answerResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: quizCall.id,
			toolName: "quiz",
			content: [{ type: "text", text: JSON.stringify({ chosen: "a", correct: true }) }],
			isError: false,
			timestamp: 2,
		};
		const turn2 = await stream(
			model,
			normalizeContext({ systemPrompt: "UNIQUE_TEACHER_PROMPT", messages: [u1, turn1, answerResult], tools }),
			{ sessionId: "chat_quiz_settle", reasoning: "medium" },
		).result();

		assert.equal(turn2.stopReason, "stop");
		assert.equal(launches.length, 2);
		assert.equal(launches[1]!.args[launches[1]!.args.indexOf("--resume") + 1], "conv-quiz-1");
		assert.doesNotMatch(launches[1]!.stdin, /UNIQUE_TEACHER_PROMPT/, "resumed turn must send delta only");
		assert.doesNotMatch(launches[1]!.stdin, /讲一下动力学与热力学控制/, "resumed turn must not replay turn 1");
		assert.match(JSON.parse(launches[1]!.stdin).message.content, /"chosen":"a"/);
	});

	it("chatStore.updateAssistantUsage backfills usage onto persisted assistant message and turns entry", () => {
		const chat = chatStore.createChat("Antigravity Usage Backfill");
		const assistant: LhMessage & AssistantMessage = {
			id: "asst_1",
			role: "assistant",
			api: "antigravity-cli",
			provider: ANTIGRAVITY_PROVIDER,
			model: "gemini-4-neon",
			stopReason: "toolUse",
			timestamp: 100,
			content: [{ type: "toolCall", id: "q1", name: "quiz", arguments: { question: "Q" } }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		chatStore.saveMessages(chat.id, [newUserMessage("开始"), assistant]);
		chatStore.appendTurnUsage(chat.id, {
			id: "turn_1",
			messageId: "asst_1",
			at: new Date().toISOString(),
			model: "antigravity:gemini-4-neon",
			steps: [{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0 }],
		});

		const updated = chatStore.updateAssistantUsage?.(
			chat.id,
			"asst_1",
			{ input: 30000, output: 500, cacheRead: 12000, cacheWrite: 0, totalTokens: 42500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			{
				id: "turn_1",
				model: "antigravity:gemini-4-neon",
				step: { inputTokens: 30000, outputTokens: 500, cacheReadTokens: 12000, cacheWriteTokens: 0, cacheWrite1hTokens: 0, reasoningTokens: 0 },
			},
		);
		assert.equal(updated, true);

		const reloaded = chatStore.getChat(chat.id)!;
		assert.equal(measuredContextTokens(reloaded.messages), 42500);
		assert.equal(reloaded.turns?.[0]?.steps[0]?.inputTokens, 30000);
		assert.equal(reloaded.turns?.[0]?.steps[0]?.cacheReadTokens, 12000);
	});

	it("does not compact a ~38.9k token Antigravity session when user thresholdTokens is 800k", async () => {
		const chat = chatStore.createChat("No Premature Compaction");
		const messages: LhMessage[] = [];
		// ~39k tokens in Chinese (~155KB UTF-8, > old 140KB byte gate, far below 800k threshold)
		for (let i = 0; i < 20; i++) {
			messages.push(newUserMessage(`第${i}轮问题：` + "动力学热力学控".repeat(120)));
			messages.push({
				id: `asst_${i}`,
				role: "assistant",
				api: "antigravity-cli",
				provider: ANTIGRAVITY_PROVIDER,
				model: "gemini-4-neon",
				stopReason: "stop",
				timestamp: i,
				content: [{ type: "text", text: `第${i}轮讲解：` + "势能面与反应能垒".repeat(120) }],
				usage: { input: 38_000, output: 906, cacheRead: 0, cacheWrite: 0, totalTokens: 38_906, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} as LhMessage & AssistantMessage);
		}
		chatStore.saveMessages(chat.id, messages);
		const model = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon")!;
		let summarizeCalled = false;
		const compacted = await ensureCompacted(
			{
				chatStore,
				engine: { model, streamFn: () => { throw new Error("unused"); } },
				modelId: "antigravity:gemini-4-neon",
				kind: "teach",
				thresholdTokens: effectiveThresholdTokens(800_000, model.contextWindow),
				systemPromptTokens: 2_000,
				summarize: async () => {
					summarizeCalled = true;
					return { summary: "should not run", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
				},
			},
			chat.id,
		);
		assert.equal(compacted, false);
		assert.equal(summarizeCalled, false);
	});
});

describe("ZX-M52 Task 2: Antigravity default 1M window, custom window editing, and StatsBar display", () => {
	it("defaults all Antigravity known and dynamic models to 1,000,000 contextWindow and realistic maxTokens", () => {
		for (const model of ANTIGRAVITY_MODELS) {
			assert.equal(model.contextWindow, 1_000_000, `${model.id} must default to 1M`);
			const expectedMax = model.id.startsWith("claude-") ? 128_000 : 65_536;
			assert.equal(model.maxTokens, expectedMax, `${model.id} maxTokens`);
		}
		assert.equal(buildAntigravityModel("gemini-5-preview").contextWindow, 1_000_000);
		assert.equal(buildAntigravityModel("gemini-5-preview").maxTokens, 65_536);
		assert.equal(resolveAntigravityModel("custom-agy-model").contextWindow, 1_000_000);
		assert.equal(resolveAntigravityModel("custom-agy-model").maxTokens, 65_536);
	});

	it("exposes Antigravity 1M window in catalog/services, persists user override, and restores 1M when cleared", async () => {
		await withAntigravityInstalled(async () => {
			// Default 1M in catalog, catalogContextLimits, and settings view
			const catalogBefore = modelCatalog();
			const neonBefore = catalogBefore.models.find((m) => m.provider === ANTIGRAVITY_PROVIDER && m.id === "gemini-4-neon");
			assert.ok(neonBefore, "antigravity:gemini-4-neon must appear in catalog");
			assert.equal(neonBefore.contextWindow, 1_000_000);
			assert.equal(catalogContextLimits().get("antigravity:gemini-4-neon"), 1_000_000);
			assert.equal(effectiveThresholdTokens(800_000, catalogContextLimits().get("antigravity:gemini-4-neon")), 800_000);

			// Claude Code stays null (CLI-reported only)
			const cc = piModels().getModel(CLAUDE_CODE_PROVIDER, "opus")!;
			assert.equal(projectModelDto(cc).contextWindow, null);
			assert.equal(catalogContextLimits().has("claude-code:opus"), false);

			// GET /api/model-services exposes editable context = 1_000_000 for Antigravity
			const getRes = await modelServicesRequest(new Request("http://localhost/api/model-services"));
			assert.equal(getRes.status, 200);
			const view1 = await getRes.json() as { providers: Array<{ id: string; models: Array<{ id: string; context?: number }> }> };
			const agy1 = view1.providers.find((p) => p.id === ANTIGRAVITY_PROVIDER);
			assert.ok(agy1);
			const neonRow = agy1.models.find((m) => m.id === "gemini-4-neon") as { id: string; context?: number; maxTokens?: number } | undefined;
			assert.equal(neonRow?.context, 1_000_000);
			assert.equal(neonRow?.maxTokens, 65_536);

			// Save custom contextWindow = 500_000 and maxTokens = 32_768
			const saveRes = await modelServicesRequest(new Request("http://localhost/api/model-services", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "save",
					provider: {
						...agy1,
						models: agy1.models.map((m) => m.id === "gemini-4-neon" ? { ...m, context: 500_000, maxTokens: 32_768 } : m),
					},
				}),
			}));
			assert.equal(saveRes.status, 200);
			assert.equal(catalogContextLimits().get("antigravity:gemini-4-neon"), 500_000);
			const catalogAfter500k = modelCatalog().models.find((m) => m.provider === ANTIGRAVITY_PROVIDER && m.id === "gemini-4-neon");
			assert.equal(catalogAfter500k?.contextWindow, 500_000);
			assert.equal(catalogAfter500k?.maxTokens, 32_768);
			assert.equal(piEngineForSpec({ provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" }).model.contextWindow, 500_000);
			assert.equal(piEngineForSpec({ provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" }).model.maxTokens, 32_768);
			assert.equal(effectiveThresholdTokens(800_000, catalogContextLimits().get("antigravity:gemini-4-neon")), 483_616);

			// Clear custom contextWindow & maxTokens -> restores defaults 1_000_000 / 65_536
			const clearRes = await modelServicesRequest(new Request("http://localhost/api/model-services", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "save",
					provider: {
						...agy1,
						models: agy1.models.map((m) => {
							if (m.id !== "gemini-4-neon") return m;
							const { context: _c, maxTokens: _mt, ...rest } = m as { id: string; context?: number; maxTokens?: number };
							return rest;
						}),
					},
				}),
			}));
			assert.equal(clearRes.status, 200);
			assert.equal(catalogContextLimits().get("antigravity:gemini-4-neon"), 1_000_000);
			assert.equal(piEngineForSpec({ provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" }).model.contextWindow, 1_000_000);
			assert.equal(piEngineForSpec({ provider: ANTIGRAVITY_PROVIDER, id: "gemini-4-neon" }).model.maxTokens, 65_536);
		});
	});

	it("StatsBar displays estimated ~tokens when measured usage is null, then exact tokens once measured", () => {
		assert.equal(formatContextMeasurement(42_000, 1_000_000, true), "~42k / 1M");
		assert.equal(formatContextMeasurement(42_500, 1_000_000, false), "42.5k / 1M");

		const msgs: LhMessage[] = [
			newUserMessage("问题内容".repeat(200)),
			{
				id: "a1",
				role: "assistant",
				api: "antigravity-cli",
				provider: ANTIGRAVITY_PROVIDER,
				model: "gemini-4-neon",
				stopReason: "toolUse",
				timestamp: 1,
				content: [{ type: "text", text: "讲解内容".repeat(200) }],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} as LhMessage & AssistantMessage,
		];
		assert.equal(measuredContextTokens(msgs), null);
		const est = estimatedContextTokens(msgs);
		assert.ok(est !== null && est > 500);

		const htmlEst = renderToStaticMarkup(
			<StatsBar chatId="c1" turns={[]} contextTokens={null} estimatedContextTokens={42_000} />,
		);
		assert.match(htmlEst, /data-testid="stats-context">~42k</);

		const htmlExact = renderToStaticMarkup(
			<StatsBar chatId="c1" turns={[]} contextTokens={42_500} estimatedContextTokens={42_000} />,
		);
		assert.match(htmlExact, /data-testid="stats-context">42\.5k</);
	});
});

describe("ZX-M52 Task 3: Double-escaped newlines and control spaces in real sample #296", () => {
	it("cleanly unescapes \\\\n without trailing backslash and preserves math environment \\\\ row breaks", () => {
		const unescaped = unescapeToolQuotes(REAL_EXPLANATION_296);
		assert.ok(!unescaped.includes("此时：\\"), "no stray trailing backslash after 此时：");
		assert.ok(!unescaped.includes("$X$。\\"), "no stray trailing backslash at paragraph boundary");
		assert.ok(!unescaped.includes("退回；\\"), "no stray trailing backslash at bullet end");
		assert.ok(unescaped.includes("此时：\n- $X$"));
		assert.ok(unescaped.includes("$X$。\n\n升温并充分反应后"));

		// Math environment genuine row breaks (cases/pmatrix) must stay intact even when followed by n/t
		const casesMath = String.raw`$$\begin{cases} a = 1 \\n = 2 \\t = 3 \end{cases}$$` + "\\\\n说明文字";
		const unescapedCases = unescapeToolQuotes(casesMath);
		assert.ok(unescapedCases.includes(String.raw`\begin{cases} a = 1 \\n = 2 \\t = 3 \end{cases}`));
		assert.ok(unescapedCases.endsWith("\n说明文字"));
	});

	it("recovers double-escaped control space \\\\  before \\\\text and renders real sample #296 inline with zero KaTeX errors", () => {
		const unescaped = unescapeToolQuotes(REAL_EXPLANATION_296);
		const repaired = repairMathForDisplay(unescaped);
		assert.ok(repaired.includes(String.raw`$16\ \text{kcal/mol}$`), repaired);
		assert.ok(repaired.includes(String.raw`$19\ \text{kcal/mol}$`), repaired);
		assert.ok(repaired.includes(String.raw`$15\ \text{kcal/mol}$`), repaired);
		assert.ok(repaired.includes(String.raw`$22\ \text{kcal/mol}$`), repaired);
		assert.ok(repaired.includes(String.raw`$15 - (-3) = 18\ \text{kcal/mol}$`), repaired);
		assert.ok(repaired.includes(String.raw`$19 - (-12) = 31\ \text{kcal/mol}$`), repaired);
		assert.ok(repaired.includes(String.raw`$I \to X$`), repaired);
		assert.ok(repaired.includes(String.raw`$I \to Y$`), repaired);
		assert.ok(!repaired.includes("\\\\ "), "no leftover double-backslash control space");

		// Render through actual ToolContentResponse (KaTeX)
		const html = renderToStaticMarkup(<ToolContentResponse mode="static">{unescaped}</ToolContentResponse>);
		const { document } = parseHTML(html);
		assert.equal(document.querySelectorAll(".katex-error").length, 0);
		const texList = [...document.querySelectorAll(".katex[data-tex]")].map((n) => n.getAttribute("data-tex"));
		assert.ok(texList.includes(String.raw`16\ \text{kcal/mol}`));
		assert.ok(texList.includes(String.raw`15 - (-3) = 18\ \text{kcal/mol}`));
		assert.ok(texList.includes(String.raw`I \to X`));
		assert.ok(!(document.documentElement?.textContent ?? "").includes("此时：\\"));
		// Genuine cases/aligned/pmatrix row breaks remain preserved
		const multiLine = "$$\n" + String.raw`\begin{cases} x = 1 \\ y = 2 \end{cases}` + "\n$$";
		assert.equal(repairMathForDisplay(multiLine), multiLine);
	});
});
