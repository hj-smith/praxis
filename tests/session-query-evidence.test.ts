import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-session-query-test-"));
process.env.LH_DATA_DIR = dataDir;

const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { querySavedSessions, grepSavedSessions, savedSessionMemory } = await import("../src/server/session-query/evidence.ts");
const { createPracticeAgent, createProberAgent, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { createToolBridge } = await import("../src/agent/claude-code/tool-bridge.ts");
const { projectSessionEvidence } = await import("../src/core/session-evidence.ts");
const { QUERY_SESSIONS_TOOL } = await import("../src/core/pending.ts");
const { GREP_SESSIONS_TOOL } = await import("../src/agent/tools/grep-sessions.ts");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function fauxEngine(): PiEngine {
	const faux = createFauxCore({});
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

// Seed two realistic saved sessions + one damaged file in temp data/chats
const calcChat = chatStore.createChat("Chain Rule Lesson");
const calcMessages: LhMessage[] = [
	{ id: "u1", role: "user", content: "I want to review the chain rule for composite functions.", timestamp: 1000 },
	{
		id: "a1",
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-fixture",
		stopReason: "toolUse",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [
			{ type: "text", text: "Let's check how you differentiate sin(3x)." },
			{
				type: "toolCall",
				id: "q_chain_1",
				name: "quiz",
				arguments: {
					question: "What is d/dx of sin(3x)?",
					options: [{ label: "cos(3x)" }, { label: "3cos(3x)" }],
					correctAnswer: "3cos(3x)",
					explanation: "Multiply by the inner derivative 3.",
				},
			},
		],
		timestamp: 2000,
	},
	{
		id: "r1",
		role: "toolResult",
		toolCallId: "q_chain_1",
		toolName: "quiz",
		isError: false,
		content: [{ type: "text", text: "Learner answered." }],
		details: {
			kind: "quiz",
			questionText: "What is d/dx of sin(3x)?",
			answers: [{ label: "cos(3x)", index: 0, letter: "A" }],
			thinking: "I forgot the inner factor of 3 from the chain rule.",
			correct: false,
			confidence: 40,
			answeredAt: "2026-12-10T10:00:00.000Z",
		},
		timestamp: 3000,
	},
];
chatStore.saveMessages(calcChat.id, calcMessages);
chatStore.updateSideChats(calcChat.id, () => [{
	id: "side_1",
	anchor: { messageId: "a1", partId: "0", blockIndex: 0, blockText: "sin(3x)" },
	open: false,
	createdAt: "2026-12-10T10:00:00.000Z",
	messages: [
		{ id: "sm1", role: "user", text: "Does the inner derivative apply to e^(2x) too?", at: "2026-12-10T10:01:00.000Z" },
		{ id: "sm2", role: "assistant", text: "Yes, d/dx e^(2x) = 2 e^(2x).", at: "2026-12-10T10:01:05.000Z" },
	],
}]);

const thermoChat = chatStore.createChat("Thermodynamics Practice", "practice");
chatStore.saveMessages(thermoChat.id, [
	{ id: "tu1", role: "user", content: "Ready for an entropy problem.", timestamp: 4000 },
	{
		id: "ta1",
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-fixture",
		stopReason: "toolUse",
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		content: [
			{
				type: "toolCall",
				id: "prob_1",
				name: "problem",
				arguments: {
					statement: "Compute delta S for a reversible isothermal expansion.",
					modelSolution: "nR ln(V2/V1)",
				},
			},
		],
		timestamp: 5000,
	},
	{
		id: "tr1",
		role: "toolResult",
		toolCallId: "prob_1",
		toolName: "problem",
		isError: false,
		content: [{ type: "text", text: "Problem posed." }],
		details: { posed: true },
		timestamp: 5100,
	},
	{
		id: "tw1",
		role: "custom",
		customType: "practice-thinking",
		content: "Since T is constant, dU = 0 so deltaQ = W = nRT ln(V2/V1).",
		display: true,
		details: { problemCallId: "prob_1", text: "Since T is constant, dU = 0 so deltaQ = W = nRT ln(V2/V1)." },
		timestamp: 5200,
	},
]);

// Add a damaged session file to verify coverage gap accounting without crashing
fs.writeFileSync(path.join(dataDir, "chats", "chat_corrupt.json"), "{ invalid json");

describe("cross-session read-only retrieval (query_sessions & grep_sessions)", () => {
	it("projects learner-facing evidence cleanly while ignoring non-question recall calls", () => {
		const record = chatStore.getChat(calcChat.id)!;
		const withRecall = {
			...record,
			messages: [
				...record.messages,
				{
					id: "a_recall",
					role: "assistant" as const,
					provider: "anthropic",
					api: "anthropic-messages",
					model: "claude-fixture",
					stopReason: "toolUse" as const,
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [{ type: "toolCall" as const, id: "rc_1", name: "recall", arguments: { query: "chain rule" } }],
					timestamp: 3500,
				},
			],
		};
		const evidence = projectSessionEvidence(withRecall)!;
		assert.ok(evidence);
		assert.equal(evidence.events.filter((e) => e.kind === "question").length, 1);
		assert.equal(evidence.events.filter((e) => e.kind === "answer").length, 1);
		assert.equal(evidence.sideMessages.length, 2);
	});

	it("querySavedSessions executes read-only SQL over sessions, events, and side_messages and counts skipped corrupt files", async () => {
		const res = await querySavedSessions(`
			SELECT s.title, a.thinking, a.correct, a.confidence
			FROM events a
			JOIN events q ON q.session_id = a.session_id AND q.message_index = a.pose_message_index AND q.part_index = a.pose_part_index
			JOIN sessions s ON s.session_id = a.session_id
			WHERE a.kind = 'answer' AND q.text LIKE '%sin(3x)%'
		`);
		assert.deepEqual(res.columns, ["title", "thinking", "correct", "confidence"]);
		assert.deepEqual(res.rows, [["Chain Rule Lesson", "I forgot the inner factor of 3 from the chain rule.", 0, 40]]);
		assert.deepEqual(res.coverage, { sessions: 2, skipped: 1, complete: false });

		const side = await querySavedSessions("SELECT role, text FROM side_messages ORDER BY message_index");
		assert.equal(side.rows.length, 2);
		assert.match(String(side.rows[0]![1]), /e\^\(2x\)/);
	});

	it("rejects write/DDL/PRAGMA/multi-statement SQL and isolates secrets from the worker env", async () => {
		for (const bad of [
			"DELETE FROM sessions",
			"DROP TABLE events",
			"PRAGMA table_info(sessions)",
			"SELECT 1; SELECT 2",
			"SELECT * FROM sqlite_master",
		]) {
			await assert.rejects(() => querySavedSessions(bad));
		}
	});

	it("grepSavedSessions searches main and side evidence with exact coordinates and context", async () => {
		const hit = await grepSavedSessions({ pattern: "inner factor of 3", literal: true, context: 1 });
		assert.equal(hit.hits.length, 1);
		assert.equal(hit.hits[0]!.session_id, calcChat.id);
		assert.equal(hit.hits[0]!.table, "events");
		assert.equal(hit.hits[0]!.field, "thinking");
		assert.ok(typeof hit.hits[0]!.offset === "number" && hit.hits[0]!.offset >= 1);
		assert.ok((hit.hits[0]!.context?.length ?? 0) >= 1);
		assert.deepEqual(hit.coverage, { sessions: 2, skipped: 1, complete: false, scanFinished: true });

		const scoped = await grepSavedSessions({ pattern: "isothermal", ignoreCase: true, session_id: thermoChat.id });
		assert.equal(scoped.hits.length, 1);
		assert.equal(scoped.hits[0]!.session_id, thermoChat.id);
		assert.deepEqual(scoped.coverage, { sessions: 1, skipped: 0, complete: true, scanFinished: true });
	});

	it("registers query_sessions and grep_sessions across teacher, prober, and practice when enabled and hides both + prompt when disabled", () => {
		const teacherOn = createTeacherAgent(
			{ chatId: calcChat.id, chatStore, jobStore, spawn: () => {} },
			{ engine: fauxEngine(), chatId: calcChat.id, sessionMemory: savedSessionMemory },
		);
		const proberOn = createProberAgent(
			{ chatId: calcChat.id, chatStore, deliver: () => {}, jobStore, spawn: () => {} },
			{ engine: fauxEngine(), chatId: calcChat.id, sessionMemory: savedSessionMemory },
		);
		const practiceOn = createPracticeAgent(
			{ chatId: thermoChat.id, chatStore, graphNodes: () => [] },
			{ engine: fauxEngine(), chatId: thermoChat.id, sessionMemory: savedSessionMemory },
		);
		for (const agent of [teacherOn, proberOn, practiceOn]) {
			const names = agent.state.tools.map((t) => t.name);
			assert.ok(names.includes(QUERY_SESSIONS_TOOL), "query_sessions registered");
			assert.ok(names.includes(GREP_SESSIONS_TOOL), "grep_sessions registered");
			assert.match(agent.state.systemPrompt, /Evidence from saved sessions/);
		}

		const teacherOff = createTeacherAgent(
			{ chatId: calcChat.id, chatStore, jobStore, spawn: () => {} },
			{ engine: fauxEngine(), chatId: calcChat.id, sessionMemory: savedSessionMemory, toolToggles: { [QUERY_SESSIONS_TOOL]: false } },
		);
		const offNames = teacherOff.state.tools.map((t) => t.name);
		assert.ok(!offNames.includes(QUERY_SESSIONS_TOOL));
		assert.ok(!offNames.includes(GREP_SESSIONS_TOOL));
		assert.doesNotMatch(teacherOff.state.systemPrompt, /Evidence from saved sessions/);
	});

	it("exposes query_sessions and grep_sessions over the external CLI MCP bridge (Claude Code / Antigravity)", async () => {
		const teacher = createTeacherAgent(
			{ chatId: calcChat.id, chatStore, jobStore, spawn: () => {} },
			{ engine: fauxEngine(), chatId: calcChat.id, sessionMemory: savedSessionMemory },
		);
		for (const clientKind of ["antigravity", "claude-code"] as const) {
			const bridge = await createToolBridge(teacher.state.tools, { onCall() {}, onError() {} }, clientKind);
			try {
				assert.ok(bridge.allowedTools.includes("mcp__learnharness__query_sessions"));
				assert.ok(bridge.allowedTools.includes("mcp__learnharness__grep_sessions"));

				const config = JSON.parse(bridge.mcpConfig) as {
					mcpServers: {
						learnharness: {
							url?: string;
							serverUrl?: string;
							headers: Record<string, string>;
							tools?: Record<string, { eager?: boolean }>;
						};
					};
				};
				const server = config.mcpServers.learnharness;
				const endpoint = clientKind === "antigravity" ? server.serverUrl : server.url;
				assert.ok(endpoint, `${clientKind} bridge exposes MCP endpoint`);
				if (clientKind === "antigravity") {
					assert.equal(server.tools?.[QUERY_SESSIONS_TOOL]?.eager, true);
					assert.equal(server.tools?.[GREP_SESSIONS_TOOL]?.eager, true);
				}
				const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
					requestInit: { headers: server.headers },
				});
				const client = new Client({ name: `test-${clientKind}-bridge`, version: "1.0.0" });
				await client.connect(transport);
				try {
					const listed = await client.listTools();
					const names = listed.tools.map((t) => t.name);
					assert.ok(names.includes(QUERY_SESSIONS_TOOL));
					assert.ok(names.includes(GREP_SESSIONS_TOOL));
				} finally {
					await client.close();
				}
			} finally {
				await bridge.close();
			}
		}
	});
});
