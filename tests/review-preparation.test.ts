import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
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
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { reviewView } = await import("../src/server/review.ts");
const { prepareReview } = await import("../src/server/review-preparation.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { createT } = await import("../lib/i18n/translate.ts");
const { reviewSessionBody } = await import("../components/review-session.ts");
const { activeProblemOf, newGraphContextMessage, newThinkingMessage } = await import("../src/core/native-messages.ts");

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

function scriptedReview(target: string, beforeAdmission?: Promise<void>) {
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage([fauxToolCall("problem", {
		statement: "用自己的话解释这个知识点。", mode: "recall", target: [target], modelSolution: "给出定义和一个例子。",
	})], { stopReason: "toolUse" })]);
	const requests: { chatId: string; input: { text: string } }[] = [];
	const submit = async (request: Request) => {
		const body = await request.clone().json() as typeof requests[number];
		requests.push(body);
		await beforeAdmission;
		return handleChatRequest(request, (opts) => createPracticeAgent({ chatId: body.chatId, chatStore }, {
			...opts, engine: { model: faux.getModel(), streamFn: faux.streamSimple },
		}), undefined, async () => []);
	};
	return { requests, submit };
}

async function settled(id: string) {
	const handle = runningTurn(id);
	if (handle) await new Response(handle.subscribe()).text();
}

it("does not start a turn without due propositions", async () => {
	const fake = scriptedReview("n_review_0");
	await prepareReview(fake.submit);
	assert.equal(fake.requests.length, 0);
	assert.equal((await get()).prepared, null);
	assert.deepEqual(await listed(true), []);
});

it("prepares exactly once, persists the same opening and context, and reveals the ready chat on click", async () => {
	const { nodes } = seedCompanionReview(data, 2);
	const group = reviewView().groups[0]!;
	const body = reviewSessionBody(group, createT("zh-CN"), "zh-CN");
	const fake = scriptedReview(nodes[0]!.id);
	await Promise.all([prepareReview(fake.submit), prepareReview(fake.submit), prepareReview(fake.submit)]);
	assert.equal(fake.requests.length, 1);
	const { chatId, input } = fake.requests[0]!;
	await settled(chatId);
	assert.equal(input.text, body.title);
	const record = chatStore.getChat(chatId)!;
	assert.deepEqual(record.settings, { model, thinkingLevel: "off" });
	const marker = record.messages[0]!;
	assert.ok(marker.role === "custom");
	assert.deepEqual(marker.details, { propositions: body.graphContext.propositions, chains: ["Topic 0 (no premises)", "Topic 1 (no premises)"] });
	assert.ok(activeProblemOf(record.messages), "the real practice record has a clean posed problem");
	assert.deepEqual((await get()).prepared, { id: chatId, groupKey: "knowledge", status: "ready" });
	assert.ok(!(await listed()).includes(chatId));
	assert.ok(!(await listed(true)).includes(chatId));

	// One selected proposition was reviewed elsewhere. The intersection still has one due proposition.
	fs.writeFileSync(file, `${JSON.stringify(nodes[0])}\n`);
	await prepareReview(fake.submit);
	assert.equal(fake.requests.length, 1);
	assert.deepEqual(await open(chatId), { id: chatId });
	assert.ok((await listed()).includes(chatId));
	assert.equal(chatStore.getChat(chatId)?.trashedAt, undefined);
	chatStore.deleteChat(chatId);
});

it("recycles a fully stale batch and sends three concurrent clicks into its replacement", async () => {
	const { nodes } = seedCompanionReview(data, 2);
	fs.writeFileSync(file, `${JSON.stringify(nodes[0])}\n`);
	const old = scriptedReview(nodes[0]!.id);
	await prepareReview(old.submit);
	const stale = old.requests[0]!.chatId;
	await settled(stale);
	fs.writeFileSync(file, `${JSON.stringify(nodes[1])}\n`);
	const admission = Promise.withResolvers<void>();
	const fresh = scriptedReview(nodes[1]!.id, admission.promise);
	const requested = Promise.withResolvers<void>();
	const preparing = prepareReview((request) => {
		requested.resolve();
		return fresh.submit(request);
	});
	await requested.promise;
	const now = (await get()).prepared;
	assert.equal(now.status, "preparing");
	assert.notEqual(now.id, stale);
	assert.ok(chatStore.getChat(stale)?.trashedAt);
	assert.ok((await listed(true)).includes(stale));
	assert.ok(!(await listed()).includes(stale));
	const clicks = Promise.all([open(stale), open(now.id), open()]);
	admission.resolve();
	assert.deepEqual(await clicks, [{ id: now.id }, { id: now.id }, { id: now.id }]);
	await preparing;
	await settled(now.id);
	assert.ok(activeProblemOf(chatStore.getChat(now.id)!.messages));
	assert.equal(fresh.requests.length, 1);
	assert.equal(chatStore.listChats().filter((chat) => chat.kind === "practice" && !chat.trashedAt).length, 1);
	chatStore.deleteChat(now.id);
});

it("coalesces the fallback start when there is no prepared session", async () => {
	writeSettings({ version: 1 });
	const targets = await Promise.all([open(), open(), open()]);
	assert.ok(targets[0].openingPrompt);
	assert.deepEqual(targets, [targets[0], targets[0], targets[0]]);
	assert.equal(chatStore.listChats().filter((chat) => chat.kind === "practice" && !chat.trashedAt).length, 1);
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

it("drops yesterday's hidden preparation at Shanghai midnight and prepares a fresh group", async (t) => {
	const beforeMidnight = Date.parse("2026-12-04T13:55:00Z"); // 21:55 in Shanghai.
	t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight });
	writeSettings({ version: 1, models: { strong: { model, thinkingLevel: "off" } } });
	const { nodes } = seedCompanionReview(data, 2, beforeMidnight);
	fs.writeFileSync(file, JSON.stringify(nodes[0]) + "\n");
	const old = scriptedReview(nodes[0]!.id);
	await prepareReview(old.submit);
	const stale = old.requests[0]!.chatId;
	await settled(stale);
	assert.equal((await get()).prepared.id, stale);

	t.mock.timers.setTime(Date.parse("2026-12-04T16:00:00Z"));
	assert.equal((await get()).prepared, null);
	fs.writeFileSync(file, JSON.stringify(nodes[1]) + "\n");
	const fresh = scriptedReview(nodes[1]!.id);
	await prepareReview(fresh.submit);
	const next = fresh.requests[0]!.chatId;
	await settled(next);
	assert.notEqual(next, stale);
	assert.ok(chatStore.getChat(stale)?.trashedAt);
	assert.equal((await get()).prepared.id, next);
	assert.deepEqual(await open(stale), { id: next });
	const marker = chatStore.getChat(next)?.messages[0];
	assert.ok(marker?.role === "custom");
	assert.deepEqual((marker.details as { propositions: GraphContextPick[] }).propositions.map(({ id }) => id), [nodes[1]!.id]);
	chatStore.deleteChat(next);
});

it("keeps a recent hidden batch protected across midnight without reopening it", async (t) => {
	const beforeMidnight = Date.parse("2026-12-04T15:59:00Z");
	t.mock.timers.enable({ apis: ["Date"], now: beforeMidnight });
	const { nodes } = seedCompanionReview(data, 1, beforeMidnight);
	const fake = scriptedReview(nodes[0]!.id);
	await prepareReview(fake.submit);
	const stale = fake.requests[0]!.chatId;
	await settled(stale);

	t.mock.timers.setTime(beforeMidnight + 2 * 60_000);
	assert.equal((await get()).prepared, null);
	await prepareReview(fake.submit);
	assert.equal(fake.requests.length, 1);
	assert.equal(chatStore.getChat(stale)?.trashedAt, undefined);
	assert.ok(!(await listed()).includes(stale));

	writeSettings({ version: 1 });
	const opened = await open(stale);
	assert.ok(opened.openingPrompt);
	assert.notEqual(opened.id, stale);
	t.mock.timers.setTime(beforeMidnight + 61 * 60_000);
	await prepareReview(fake.submit);
	assert.ok(chatStore.getChat(stale)?.trashedAt);
	assert.equal(chatStore.getChat(opened.id)?.trashedAt, undefined);
});
