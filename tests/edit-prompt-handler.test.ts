import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { SideChatThread } from "../src/core/contracts.ts";
import { computePromptEditFingerprint } from "../src/core/prompt-edit.ts";

assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; these tests must not invoke real providers.");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-edit-prompt-handler-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest: realHandleChatRequest } = await import("../src/server/chat-handler.ts");
const handleChatRequest: typeof realHandleChatRequest = (request, factory) =>
	realHandleChatRequest(request, factory, undefined, async () => []);
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { getCliSessionStore } = await import("../src/agent/cli-sessions.ts");
const { hasPredictPrep, schedulePredictPrep } = await import("../src/server/predict-prep.ts");

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

function scriptedEngine(replyText: string) {
	const seenUserTexts: string[] = [];
	const faux = createFauxCore({});
	faux.setResponses([
		(context) => {
			for (const message of context.messages) {
				if (message.role === "user") {
					seenUserTexts.push(typeof message.content === "string"
						? message.content
						: message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
				}
			}
			return fauxAssistantMessage([fauxText(replyText)]);
		},
	]);
	const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
	return { engine, seenUserTexts };
}

function seedChat(messages: LhMessage[], sideChats?: SideChatThread[]) {
	const chat = chatStore.createChat("Edit test");
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "test-model" } });
	chatStore.saveMessages(chat.id, messages);
	if (sideChats?.length) chatStore.updateSideChats(chat.id, () => sideChats);
	return chat.id;
}

function post(chatId: string, input: unknown): Request {
	return new Request("http://test/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chatId, input }),
	});
}

describe("atomic edit-prompt handler", () => {
	it("truncates later messages, prunes orphaned side threads, invalidates predict-prep & CLI cursors, and regenerates", async () => {
		const messages: LhMessage[] = [
			{ id: "u1", role: "user", content: "Explain entropy", timestamp: 1 } as LhMessage,
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "First explanation" }], stopReason: "stop", timestamp: 2, provider: "openrouter", model: "test" } as LhMessage,
			{ id: "u2", role: "user", content: "What about enthalpy?", timestamp: 3 } as LhMessage,
			{ id: "a2", role: "assistant", content: [{ type: "text", text: "Second explanation" }], stopReason: "stop", timestamp: 4, provider: "openrouter", model: "test" } as LhMessage,
		];
		const side = (id: string, anchorId: string): SideChatThread => ({
			id,
			anchor: { messageId: anchorId, partId: `${anchorId}-t0`, blockIndex: 0, blockText: "x" },
			open: false,
			messages: [],
			createdAt: "2026-01-01T00:00:00Z",
		});
		const chatId = seedChat(messages, [side("s-keep", "a1"), side("s-drop", "a2")]);

		// Seed CLI resume cursors and predict-prep cache for this chat
		const cliStore = getCliSessionStore();
		cliStore.set({ provider: "antigravity", key: chatId, cliSessionId: "agy-old", model: "m", configHash: "c", messageHashes: ["h"], updatedAt: Date.now() });
		cliStore.set({ provider: "claude-code", key: chatId, cliSessionId: "cc-old", model: "m", configHash: "c", messageHashes: ["h"], updatedAt: Date.now() });
		const { engine, seenUserTexts } = scriptedEngine("Fresh Gibbs free energy explanation.");
		const seededRecord = chatStore.getChat(chatId)!;
		const fakePrediction = {
			toolCallId: "q1",
			toolName: "quiz" as const,
			nodeId: "n1",
			question: "Predict?",
			options: [{ label: "A", value: "a" }],
			correctIndices: [1],
			explanation: "Because",
		};
		schedulePredictPrep(seededRecord, fakePrediction as never, engine, () => undefined, () => false, async () => undefined, 60_000);
		assert.equal(hasPredictPrep(chatId, "q1"), true);

		const fingerprint = computePromptEditFingerprint(messages, 2); // editing u2
		const res = await handleChatRequest(
			post(chatId, { type: "edit-prompt", messageId: "u2", text: "What about Gibbs free energy?", fingerprint }),
			(opts) => createTeacherAgent(undefined, { ...opts, engine }),
		);
		assert.equal(res.status, 200);
		const handle = runningTurn(chatId);
		if (handle) await new Response(handle.subscribe()).text();

		assert.equal(cliStore.get("antigravity", chatId), undefined, "antigravity CLI cursor invalidated");
		assert.equal(cliStore.get("claude-code", chatId), undefined, "claude-code CLI cursor invalidated");
		assert.equal(hasPredictPrep(chatId, "q1"), false, "predict-prep cache invalidated");

		const updated = chatStore.getChat(chatId)!;
		assert.deepEqual(updated.sideChats?.map((t) => t.id), ["s-keep"], "orphaned side thread removed while earlier thread stays");
		assert.equal(updated.messages.some((m) => m.id === "a2"), false, "old assistant reply after edited message removed");
		const editedUser = updated.messages.find((m) => m.id === "u2");
		assert.equal(editedUser?.role === "user" ? editedUser.content : "", "What about Gibbs free energy?");
		const last = updated.messages.at(-1);
		assert.equal(last?.role, "assistant");
		assert.ok(seenUserTexts.includes("What about Gibbs free energy?"));
	});

	it("rejects stale CAS fingerprints with 409 without mutating history", async () => {
		const messages: LhMessage[] = [
			{ id: "u1", role: "user", content: "Original", timestamp: 1 } as LhMessage,
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "Reply" }], stopReason: "stop", timestamp: 2, provider: "openrouter", model: "test" } as LhMessage,
		];
		const chatId = seedChat(messages);
		const staleFp = computePromptEditFingerprint(messages, 0);
		chatStore.saveMessages(chatId, [...messages, { id: "u2", role: "user", content: "Later turn", timestamp: 3 } as LhMessage]);

		const { engine } = scriptedEngine("Should not run");
		const res = await handleChatRequest(
			post(chatId, { type: "edit-prompt", messageId: "u1", text: "Edited", fingerprint: staleFp }),
			(opts) => createTeacherAgent(undefined, { ...opts, engine }),
		);
		assert.equal(res.status, 409);
		assert.equal(chatStore.getChat(chatId)!.messages.length, 3, "history untouched on CAS conflict");
	});

	it("rejects edit-prompt with 409 when a turn is already running", async () => {
		const messages: LhMessage[] = [
			{ id: "u1", role: "user", content: "Original", timestamp: 1 } as LhMessage,
		];
		const chatId = seedChat(messages);
		const fp = computePromptEditFingerprint(messages, 0);
		assert.equal(beginTurn(chatId), true);
		try {
			const { engine } = scriptedEngine("Should not run");
			const res = await handleChatRequest(
				post(chatId, { type: "edit-prompt", messageId: "u1", text: "Edited", fingerprint: fp }),
				(opts) => createTeacherAgent(undefined, { ...opts, engine }),
			);
			assert.equal(res.status, 409);
			assert.equal(chatStore.getChat(chatId)!.messages[0]?.content, "Original");
		} finally {
			endTurn(chatId);
		}
	});
});
