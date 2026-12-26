import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";
import type { GraphContextPick, LhMessage } from "../src/core/native-messages.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-preparation-"));
process.env.LH_DATA_DIR = data;
process.env.OPENAI_API_KEY = "fixture-review-model";
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { GET, POST } = await import("../app/api/review/route.ts");
const { GET: list } = await import("../app/api/chats/route.ts");
const { GET: readChat } = await import("../app/api/chats/[id]/route.ts");
const { GET: readDetail } = await import("../app/api/graph/nodes/[id]/detail/route.ts");
const { chatStore, moveChat } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { reviewView } = await import("../src/server/review.ts");
const { getQuickReviewQueue } = await import("../src/server/quick-review.ts");
const { quickReviewCardStore } = await import("../src/store/quick-review-cards.ts");
const { prepareReview, reconcile } = await import("../src/server/review-preparation.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { newGraphContextMessage, newThinkingMessage } = await import("../src/core/native-messages.ts");

const model = { provider: "openai", id: "gpt-4" };
writeSettings({ version: 1, appearance: { language: "zh-CN" }, models: { strong: { model, thinkingLevel: "off" } } });

const file = path.join(data, "graph", "nodes.jsonl");
const get = async () => (await GET()).json();
const listed = async (all = false) => ((await (await list(new Request(`http://test/api/chats${all ? "?scope=all" : ""}`))).json()).chats as { id: string }[]).map((chat) => chat.id);
const open = async (preparedId?: string) => {
	const response = await POST(new Request("http://test/api/review", {
		method: "POST", body: JSON.stringify({ groupKey: "knowledge", locale: "zh-CN", preparedId }),
	}));
	assert.equal(response.status, 200);
	return response.json();
};

function fakeCardGenerator(seen: string[]) {
	return async (node: { id: string; name: string }) => {
		seen.push(node.id);
		return {
			cards: [
				{
					kind: "perturbation",
					prompt: `如果改变了 ${node.name} 的一个前提，结论会如何变化？`,
					answer: "前提失效时原结论不再成立。",
					takeaways: ["先核对成立前提", "注意边界条件"],
					estimatedSeconds: 20,
					invokedPremiseIds: [],
				},
				{
					kind: "boundary",
					prompt: `${node.name} 在极端条件下是否仍然适用？`,
					answer: "超出适用边界后需要改用对应近似。",
					takeaways: ["区分适用域", "避免越界外推"],
					estimatedSeconds: 20,
					invokedPremiseIds: [],
				},
			],
		};
	};
}

it("does not generate cards or create sessions without due propositions", async () => {
	const seen: string[] = [];
	const cards = await prepareReview({ generate: fakeCardGenerator(seen) });
	assert.deepEqual(cards, []);
	assert.deepEqual(seen, []);
	assert.equal((await get()).prepared, null);
	assert.deepEqual(await listed(true), []);
});

it("warms up atomic quick-review cards for top 8 due nodes without creating legacy dialogue sessions", async () => {
	const { nodes } = seedCompanionReview(data, 10);
	const expectedIds = nodes.slice(0, 8).map((node) => node.id);
	const seen: string[] = [];
	await Promise.all([
		prepareReview({ generate: fakeCardGenerator(seen) }),
		prepareReview({ generate: fakeCardGenerator(seen) }),
		prepareReview({ generate: fakeCardGenerator(seen) }),
	]);
	assert.equal(seen.length, 8);
	assert.deepEqual([...seen].sort(), [...expectedIds].sort());
	assert.equal(quickReviewCardStore.read().length, 16);
	const queue = getQuickReviewQueue({ budgetMinutes: 5 });
	assert.ok(queue.cards.length > 0);
	assert.ok(queue.cards.every((card) => expectedIds.includes(card.nodeId) ? card.source === "prepared" : true));
	// Prepared cards must always be served before any uncached fallback templates.
	const firstFallbackIdx = queue.cards.findIndex((card) => card.source === "fallback");
	if (firstFallbackIdx >= 0) {
		assert.ok(queue.cards.slice(firstFallbackIdx).every((card) => card.source === "fallback"));
	}
	assert.equal((await get()).prepared, null);
	assert.deepEqual((await listed(true)).sort(), ["language", "topic-a", "topic-b"]);
	assert.equal(chatStore.listChats().filter((chat) => chat.kind === "practice").length, 0);

	// Already cached nodes (2 cards each) are not regenerated on a subsequent run.
	const secondRun: string[] = [];
	await prepareReview({ generate: fakeCardGenerator(secondRun) });
	assert.deepEqual(secondRun, []);
	fs.rmSync(quickReviewCardStore.file, { force: true });
	fs.rmSync(file, { force: true });
	for (const id of ["topic-a", "topic-b", "language"]) chatStore.deleteChat(id);
});

it("coalesces explicit POST /api/review calls on demand without background dialogue preparation", async () => {
	const { nodes } = seedCompanionReview(data, 2);
	writeSettings({ version: 1 });
	const targets = await Promise.all([open(), open(), open()]);
	assert.ok(targets[0].openingPrompt);
	assert.deepEqual(targets, [targets[0], targets[0], targets[0]]);
	assert.equal(chatStore.listChats().filter((chat) => chat.kind === "practice" && !chat.trashedAt).length, 1);
	const created = chatStore.getChat(targets[0].id)!;
	const marker = created.messages[0];
	assert.ok(marker?.role === "custom");
	assert.deepEqual((marker.details as { propositions: GraphContextPick[] }).propositions.map(({ id }) => id), nodes.map(({ id }) => id));
	chatStore.deleteChat(targets[0].id);
});

function writeReviewChat(id: string, created: number, picks: GraphContextPick[], extra: LhMessage[] = [], options: Partial<ChatRecord> = {}) {
	const createdAt = new Date(created).toISOString();
	const chat: ChatRecord = {
		id, title: "Renamed session", kind: "practice", createdAt, updatedAt: new Date().toISOString(),
		messages: [
			{ ...newGraphContextMessage(picks, []), timestamp: created },
			{ id: "opening", role: "user", content: "Spaced review: start", timestamp: created + 1 },
			...extra,
		],
		...options,
	};
	fs.writeFileSync(path.join(data, "chats", id + ".json"), JSON.stringify(chat));
	return chat;
}

function gradedRound(id: string, target: string, at: number): LhMessage[] {
	const pose = id + "_problem";
	const conclude = id + "_conclude";
	const assistant = (call: string, name: string, args: Parameters<typeof fauxToolCall>[1], timestamp: number): LhMessage => ({
		...fauxAssistantMessage([{ ...fauxToolCall(name, args), id: call }], { stopReason: "toolUse" }),
		id: "a_" + call, timestamp,
	});
	const result = (call: string, toolName: string, timestamp: number): LhMessage => ({
		id: "r_" + call, role: "toolResult", toolCallId: call, toolName, content: [], isError: false, timestamp,
	});
	return [
		assistant(pose, "problem", { statement: "Explain it", mode: "recall", target: [target], modelSolution: "A definition" }, at),
		result(pose, "problem", at + 1),
		{ ...newThinkingMessage(pose, "Answer"), timestamp: at + 2 },
		assistant(conclude, "conclude", { outcome: "solved", rung: null, missClass: null }, at + 3),
		result(conclude, "conclude", at + 4),
	];
}

it("retires unfinished sessions from yesterday and preserves review history, current activity and restored sessions", async (t) => {
	const now = Date.parse("2026-12-04T16:20:00Z"); // 00:20 in Shanghai, still Dec 4 in UTC.
	t.mock.timers.enable({ apis: ["Date"], now });
	const old = now - 120 * 60_000;
	const recent = now - 25 * 60_000;
	const { nodes } = seedCompanionReview(data, 2, now);
	const a = nodes[0]!;
	const b = nodes[1]!;
	const partial = writeReviewChat("partial", old, [a, b], gradedRound("partial", a.id, old + 20));
	const completed = writeReviewChat("complete", old, [a], gradedRound("complete", a.id, old + 20));
	const blank = writeReviewChat("blank", old, [b]);
	const ungraded = writeReviewChat("ungraded", old, [b], [{ ...newThinkingMessage("p", "Answer"), timestamp: old + 10 }]);
	const unsent = writeReviewChat("unsent", old, [b], [], {
		messages: [{ ...newGraphContextMessage([b], []), timestamp: old }],
	});
	fs.writeFileSync(path.join(data, "review-preparation.json"), JSON.stringify([
		{ id: unsent.id, groupKey: "knowledge", pickIds: [b.id], wasDue: true, prompt: "Spaced review: start", opened: true },
	]));
	const protectedChats = [
		completed,
		writeReviewChat("today", now, [b]),
		writeReviewChat("recent", recent, [b]),
		writeReviewChat("busy", old, [b]),
		writeReviewChat("ordinary", old, [b], [], { kind: undefined }),
		writeReviewChat("other_practice", old, [b], [], { title: "Spaced review", messages: [] }),
		writeReviewChat("scene", old, [b], [], {
			language: { target: "en", native: "zh-CN" },
			messages: [{ id: "scene", role: "user", content: "Order at a cafe", timestamp: old }],
		}),
	];
	const beforeSchedule = reviewView();
	assert.ok(beforeSchedule.dueNew.some(({ id }) => id === b.id));
	assert.ok(beginTurn("busy", {}));
	try {
		await prepareReview();
		for (const { id } of protectedChats) {
			assert.equal(chatStore.getChat(id)?.trashedAt, undefined, id);
			assert.equal(chatStore.getChat(id)?.archivedAt, undefined, id);
		}
		for (const chat of [blank, unsent]) assert.ok(chatStore.getChat(chat.id)?.trashedAt);
		for (const chat of [partial, ungraded]) {
			const archived = chatStore.getChat(chat.id)!;
			assert.ok(archived.archivedAt);
			assert.equal(archived.trashedAt, undefined);
			assert.deepEqual(archived.messages, chat.messages);
		}
		assert.deepEqual(reviewView(), beforeSchedule);
		const visible = await listed();
		assert.ok(visible.includes(completed.id));
		for (const chat of [blank, unsent, partial, ungraded]) assert.ok(!visible.includes(chat.id));

		const detail = await readDetail(new Request("http://test"), { params: Promise.resolve({ id: a.id }) });
		assert.equal(detail.status, 200);
		const event = (await detail.json()).reviewEvents.find(({ chatId }: { chatId: string }) => chatId === partial.id);
		assert.ok(event);
		const historyChat = await readChat(new Request("http://test"), { params: Promise.resolve({ id: event.chatId }) });
		assert.equal(historyChat.status, 200);
		assert.deepEqual((await historyChat.json()).messages, partial.messages);

		moveChat(blank.id, "restore");
		moveChat(partial.id, "unarchive");
		t.mock.timers.setTime(now + 60 * 60_000);
		await prepareReview();
		assert.equal(chatStore.getChat(blank.id)?.trashedAt, undefined);
		assert.equal(chatStore.getChat(partial.id)?.archivedAt, undefined);
		assert.ok(chatStore.getChat("recent")?.trashedAt);
		assert.equal(chatStore.getChat("busy")?.trashedAt, undefined);
		endTurn("busy");
		await prepareReview();
		assert.ok(chatStore.getChat("busy")?.trashedAt);
	} finally {
		endTurn("busy");
		for (const { id } of [...protectedChats, partial, blank, unsent, ungraded]) chatStore.deleteChat(id);
	}
});

it("reconcile cleans up any unopened legacy hidden entry even when its picks are still due", async () => {
	const now = Date.parse("2026-12-04T12:00:00Z");
	const { nodes } = seedCompanionReview(data, 2, now);
	const staleHidden = writeReviewChat("stale_hidden", now, [nodes[0]!]);
	fs.writeFileSync(path.join(data, "review-preparation.json"), JSON.stringify([
		{ id: staleHidden.id, groupKey: "knowledge", pickIds: [nodes[0]!.id], wasDue: true, prompt: "Spaced review: start", opened: false },
	]));
	try {
		const snapshot = reviewView(now);
		assert.equal((await get()).prepared, null);
		const result = reconcile(snapshot, chatStore.listChats().map((s) => chatStore.getChat(s.id)!).filter(Boolean), now);
		assert.equal(result.entries.length, 0);
		assert.ok(chatStore.getChat(staleHidden.id)?.trashedAt);
	} finally {
		chatStore.deleteChat(staleHidden.id);
	}
});
