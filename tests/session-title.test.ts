import { test } from "node:test";
import assert from "node:assert/strict";
import { chatStore } from "../src/store/chats.ts";
import { sessionProgress } from "../src/server/session-title.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const at = (i: number) => ({ id: `m${i}`, timestamp: i });

test("session titles: review progress counts posed problems against the picks", () => {
	const record = {
		id: "c", title: "t", createdAt: "", updatedAt: "", kind: "practice",
		messages: [
			{ ...at(0), role: "custom", customType: "graph-context", content: "", display: false, details: { propositions: [{}, {}, {}] } },
			{ ...at(1), role: "user", content: "间隔复习：有 3 个命题到期。" },
			{ ...at(2), role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "p1", name: "problem", arguments: {} }] },
			{ ...at(3), role: "toolResult", toolCallId: "p1", toolName: "problem", content: [], isError: false },
			{ ...at(4), role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "p2", name: "problem", arguments: {} }] },
			{ ...at(5), role: "toolResult", toolCallId: "p2", toolName: "problem", content: [], isError: false },
		] as unknown as LhMessage[],
	} as ChatRecord;
	assert.equal(sessionProgress(record), "第 2/3 题");
	assert.equal(sessionProgress({ ...record, messages: record.messages.slice(1) }), "第 2 题", "a topic practice has no total");
});

test("session titles: a teach session in its probe reads 摸底", () => {
	const record = {
		id: "c", title: "t", createdAt: "", updatedAt: "",
		messages: [
			{ ...at(1), role: "user", content: "讲讲 Tg" },
			{ ...at(2), role: "assistant", stopReason: "stop", content: [{ type: "text", text: "先摸个底" }] },
		] as unknown as LhMessage[],
	} as ChatRecord;
	assert.equal(sessionProgress(record), "摸底");
});

test("session titles: a hand rename always wins over automatic naming", () => {
	const chat = chatStore.createChat("我想理解为什么环氧树脂固化时体积会收缩");
	chatStore.saveAutoTitle(chat.id, "环氧固化收缩 · 摸底", { topic: "环氧固化收缩", inputs: 1 });
	assert.equal(chatStore.getChat(chat.id)!.title, "环氧固化收缩 · 摸底");
	chatStore.renameChat(chat.id, "我的环氧笔记");
	chatStore.saveAutoTitle(chat.id, "环氧固化收缩 · 第 2/5 步", { topic: "环氧固化收缩", inputs: 3 });
	const after = chatStore.getChat(chat.id)!;
	assert.equal(after.title, "我的环氧笔记");
	assert.equal(after.titleSource, "user");
	chatStore.deleteChat(chat.id);
});
