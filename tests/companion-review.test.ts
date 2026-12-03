import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { REVIEW_DEFAULTS, reviewSnapshot, reviewSnapshotFromEvents } from "../src/core/review.ts";
import { defaultLearnerProfile } from "../src/core/learner-profile.ts";
import { registerReviewTools, REVIEW_TOOL_SCOPES } from "../mcp/review-tools.ts";
import { Auth, canCall, installToolPolicy, type RequestContext } from "../mcp/auth.ts";
import type { RecordInput } from "../src/core/companion-review.ts";
import { acquireLease, LeaseBusy } from "../src/store/lease-lock.ts";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-companion-tests-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
const { learnerSnapshot, getReviewQueue, recordReview, companionReviewResponse } = await import("../src/server/companion-review.ts");
const { companionReviewStore, CompanionReviewStore, REVIEW_LOCK_STALE_MS } = await import("../src/store/companion-review.ts");
const { reviewView } = await import("../src/server/review.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const data = process.env.LH_DATA_DIR;
const now = Date.now();
let fixture: ReturnType<typeof seedCompanionReview>;
beforeEach(() => {
	assert.ok(path.resolve(data).startsWith(path.resolve(root) + path.sep));
	fs.rmSync(data, { recursive: true, force: true });
	fixture = seedCompanionReview(data, 12, now);
});
after(() => { assert.ok(root.startsWith(path.join(os.tmpdir(), "lh-companion-tests-"))); fs.rmSync(root, { recursive: true, force: true }); });
const queue = (extra = {}) => getReviewQueue({ budget_minutes: 10, modality: "voice", max_items: 10, ...extra }, now);
function answer(extra: Partial<RecordInput> = {}): RecordInput {
	const round = queue();
	return { event_id: "e1", queue_token: round.data.queue_token, item_id: round.data.items[0]!.item_id,
		response_text: "My answer", grade: "good", outcome: "solved", miss_class: null, rung: null,
		latency_s: 7, modality: "voice", occurred_at: new Date(now).toISOString(), ...extra };
}

test("snapshot and queue have spoken/data envelopes, no spoken answers, deterministic persisted items and interleaving", () => {
	const snapshot = learnerSnapshot({}, now), a = queue(), b = queue();
	assert.equal(snapshot.data.goals.length, 3);
	assert.deepEqual(snapshot.data.due_counts, { recall: 8, speak: 4, listen: 0 });
	assert.equal(a.data.items.length, 10);
	assert.notEqual(a.data.queue_token, b.data.queue_token);
	assert.deepEqual(a.data.items, b.data.items);
	assert.equal(typeof snapshot.spoken, "string");
	assert.equal(typeof a.spoken, "string");
	for (const item of a.data.items) {
		assert.ok(!a.spoken.includes(item.expected));
		assert.ok(!item.prompt_spoken.includes(item.expected));
		assert.ok(item.rubric.length > 0 && item.rubric.length <= 3);
		assert.deepEqual(Object.keys(item.hints), ["R1", "R2", "R3"]);
		assert.deepEqual(new CompanionReviewStore(companionReviewStore.directory).resolve(a.data.queue_token, item.item_id), item);
	}
	const domains = a.data.items.map((item) => fixture.nodes.find((node) => node.id === item.prop_ids[0])!.provenance[0]!.chatId);
	assert.ok(domains.every((domain, i) => !i || domain !== domains[i - 1]));
	assert.equal(queue({ budget_minutes: 2.5 }).data.items.length, 2);
	assert.equal(queue({ budget_minutes: 0.5 }).data.items.length, 0);
});

test("scope, language and domain filters use existing proposition provenance", () => {
	assert.deepEqual(learnerSnapshot({ scope: "language" }, now).data.due_counts, { recall: 0, speak: 4, listen: 0 });
	assert.deepEqual(learnerSnapshot({ scope: "domain" }, now).data.due_counts, { recall: 8, speak: 0, listen: 0 });
	assert.equal(queue({ lang: "en" }).data.items.length, 4);
	assert.equal(queue({ domain: "topic-a" }).data.items.length, 4);
	assert.equal(queue({ domain: "missing" }).data.items.length, 0);
});

test("idle lessons with a pending question remain eligible while recent and running lessons are skipped", () => {
	const lesson = fixture.chats[1]!;
	const halfHour = 30 * 60_000;
	lesson.updatedAt = new Date(now - halfHour + 1).toISOString();
	const save = () => fs.writeFileSync(path.join(data, "chats", `${lesson.id}.json`), JSON.stringify(lesson));
	save();
	assert.equal(queue({ domain: lesson.id }).data.items.length, 0, "a recent lesson without a pending question is active");
	lesson.updatedAt = new Date(now - halfHour - 1).toISOString();
	lesson.messages = [{ role: "assistant", id: "pending", timestamp: now - halfHour - 1,
		content: [{ type: "toolCall", id: "ask", name: "quiz", arguments: { question: "Why?", explanation: "Because", options: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], correctAnswer: "yes" } }] }] as unknown as LhMessage[];
	save();
	assert.equal(queue({ domain: lesson.id }).data.items.length, 4, "an idle lesson can be reviewed even with a pending question");
	beginTurn("topic-a");
	try {
		assert.equal(queue({ domain: "topic-a" }).data.items.length, 0, "a running turn is active even with a days-old last update");
		const mixed = queue();
		assert.equal(mixed.data.items.length, 8);
		assert.equal(mixed.data.excluded_active_count, undefined);
	} finally { endTurn("topic-a"); }
});

test("an empty round reports how many due items were skipped in data and spoken, and permits an override", async () => {
	for (const lesson of fixture.chats) {
		lesson.updatedAt = new Date(now).toISOString();
		fs.writeFileSync(path.join(data, "chats", `${lesson.id}.json`), JSON.stringify(lesson));
	}
	const request = (exclude_active_lessons?: boolean) => companionReviewResponse(new Request("http://fixture/api/review/queue", {
		method: "POST", body: JSON.stringify({ budget_minutes: 10, max_items: 10, modality: "voice", exclude_active_lessons }),
	}), "queue");
	const response = await request();
	assert.equal(response.status, 200);
	const blocked = await response.json();
	assert.deepEqual(blocked.data.items, []);
	assert.equal(blocked.data.excluded_active_count, 12);
	assert.match(blocked.spoken, /12 道到期题都来自你正在上的课/);
	assert.match(blocked.spoken, /照样复习/);
	const retried = await (await request(false)).json();
	assert.equal(retried.data.items.length, 10);
	assert.equal(retried.data.excluded_active_count, undefined);
	assert.equal(queue({ domain: "topic-a" }).data.excluded_active_count, 4);
	assert.equal(queue({ domain: "missing" }).data.excluded_active_count, undefined);
	assert.equal(queue({ budget_minutes: 0.5 }).data.excluded_active_count, undefined);
});

test("concurrent idempotent replay survives a store restart and returns the original result after later reviews", async () => {
	const input = answer();
	const results = await Promise.all(Array.from({ length: 8 }, () => recordReview(input, now)));
	assert.ok(results.every((result) => JSON.stringify(result) === JSON.stringify(results[0])));
	assert.equal(companionReviewStore.entries().length, 1);
	assert.equal(reviewView(now).scheduled.find((card) => card.id === "n_review_0")!.reps, 1);
	const duplicate = await recordReview({ ...input, event_id: "e2", occurred_at: new Date(now).toISOString(), grade: "again", outcome: "surrendered" }, now);
	assert.deepEqual(duplicate, { ...results[0], data: { ...results[0]!.data, duplicate_item: true } });
	assert.deepEqual(await recordReview(input, now + 86400000), results[0]);
	const restarted = new CompanionReviewStore(companionReviewStore.directory);
	assert.deepEqual(await restarted.record(input.event_id, () => { throw new Error("Replay must not rebuild"); }), results[0]);
	assert.equal(restarted.entries().length, 1);
	assert.equal(restarted.entries()[0]!.source, "xueban");
	assert.equal(restarted.entries()[0]!.modality, "voice");
	assert.equal(restarted.events()[0]!.confidence, undefined);
	assert.equal(fs.readdirSync(path.join(data, "chats")).length, 3);
});

for (const scenario of [
	{ outcome: "solved", rung: null, miss_class: null, grade: "good" },
	{ outcome: "solvedWithHints", rung: "R1", miss_class: "cue", grade: "good", stated_confidence: 20 },
	{ outcome: "solved", rung: "R3", miss_class: "careless", grade: "good" },
	{ outcome: "surrendered", rung: null, miss_class: "structural", grade: "again", stated_confidence: 95 },
	{ outcome: "movedOn", rung: null, miss_class: "discrimination", grade: "again", stated_confidence: 90 },
] as const) test(`FSRS agrees with desktop transcript replay: ${JSON.stringify(scenario)}`, async () => {
	const input = answer(scenario), result = await recordReview(input, now);
	const targets = companionReviewStore.events().map((event) => event.nodeId);
	const timestamp = Date.parse(input.occurred_at);
	const messages = [
		{ id: "p", role: "assistant", timestamp: timestamp - 10, content: [{ type: "toolCall", id: "pose", name: "problem", arguments: { target: targets, statement: "Recall", mode: "recall" } }] },
		{ id: "pr", role: "toolResult", timestamp: timestamp - 9, toolName: "problem", toolCallId: "pose", content: [] },
		{ id: "c", role: "assistant", timestamp, content: [{ type: "toolCall", id: "conclude", name: "conclude", arguments: { outcome: input.outcome, rung: input.rung, missClass: input.miss_class, confidence: input.stated_confidence } }] },
		{ id: "cr", role: "toolResult", timestamp: timestamp + 1, toolName: "conclude", toolCallId: "conclude", content: [] },
	] as unknown as LhMessage[];
	const expected = reviewSnapshot(fixture.nodes, [...fixture.chats, { id: "desktop", kind: "practice", messages }], now, REVIEW_DEFAULTS,
		new Map(fixture.chats.map((chat) => [chat.id, Date.parse(chat.createdAt)])));
	const actual = reviewView(now);
	const fields = (card: typeof actual.scheduled[number]) => [card.due, card.stability, card.reps, card.lapses, card.lastConfidence, card.lastMissClass, card.routing];
	assert.deepEqual(fields(actual.scheduled.find((card) => card.id === targets[0])!), fields(expected.scheduled.find((card) => card.id === targets[0])!));
	assert.equal(result.data.next_due, actual.scheduled.find((card) => card.id === targets[0])!.due);
	assert.equal(result.data.routing, scenario.miss_class === "structural" ? "needsTeaching" : scenario.miss_class === "discrimination" ? "confusion" : "recall");
});

test("easy remains easy and profile includes companion confidence without fitting or writes", async () => {
	const input = answer({ grade: "easy", stated_confidence: 95 });
	await recordReview(input, now);
	assert.equal(companionReviewStore.events()[0]!.grade, 4);
	const expected = reviewSnapshotFromEvents(fixture.nodes, fixture.chats, companionReviewStore.events(), now);
	assert.equal(reviewView(now).scheduled[0]!.reps, expected.scheduled[0]!.reps);
	const profile = defaultLearnerProfile();
	profile.fsrs.lastEventKey = "unchanged";
	fs.writeFileSync(path.join(data, "profile.json"), JSON.stringify(profile));
	const bytes = fs.readFileSync(path.join(data, "profile.json"), "utf8");
	const snapshot = learnerSnapshot({}, now);
	assert.equal(snapshot.data.calibration.attempts, 1);
	assert.equal(snapshot.data.calibration.meanConfidence, 95);
	assert.equal(snapshot.data.best_time_of_day, null);
	assert.equal(fs.readFileSync(path.join(data, "profile.json"), "utf8"), bytes);
});

test("queue membership, deleted propositions and malformed input cannot write reviews", async () => {
	const input = answer();
	await assert.rejects(recordReview({ ...input, queue_token: "forged" }, now));
	await assert.rejects(recordReview({ ...input, item_id: "../forged" }, now));
	fs.writeFileSync(path.join(data, "graph", "nodes.jsonl"), "");
	await assert.rejects(recordReview(input, now));
	assert.equal(companionReviewStore.entries().length, 0);
	for (const body of ["{", JSON.stringify({}), "x".repeat(66000)]) {
		const response = await companionReviewResponse(new Request("http://fixture/api/review/events", { method: "POST", body }), "events");
		assert.ok(response.status >= 400);
		const envelope = await response.json(); assert.equal(typeof envelope.spoken, "string"); assert.ok(envelope.data.error);
	}
});

test("confusion evidence creates a bounded comparison item and active partners remain excluded", async () => {
	const input = answer({ outcome: "surrendered", grade: "again", miss_class: "discrimination" });
	await recordReview(input, now);
	const entry = companionReviewStore.entries()[0]!;
	entry.events[0]!.confusionPair = ["n_review_0", "n_review_1"];
	fs.writeFileSync(path.join(data, "review", "events.json"), JSON.stringify({ version: 1, entries: [entry] }));
	const round = queue({ max_items: 1 });
	assert.equal(round.data.items.length, 1);
	assert.deepEqual([...round.data.items[0]!.prop_ids].sort(), ["n_review_0", "n_review_1"]);
	assert.equal(round.data.items[0]!.rubric.length, 3);
	assert.equal(round.data.items[0]!.expected, round.data.items[0]!.prop_ids.map((id) => fixture.nodes.find((node) => node.id === id)!.statement).join("\n"));
	const result = await recordReview({ ...input, event_id: "pair-review", item_id: round.data.items[0]!.item_id, queue_token: round.data.queue_token }, now);
	assert.equal(result.data.routing, "confusion");
	assert.equal(companionReviewStore.entries()[1]!.events.length, 2);
	beginTurn("topic-b");
	try { assert.ok(queue({ max_items: 1 }).data.items[0]!.prop_ids.every((id) => id !== "n_review_1")); }
	finally { endTurn("topic-b"); }
});

test("persisted practice problems supply deterministic prompts and expected solutions", () => {
	const chat = { ...fixture.chats[0]!, id: "practice", kind: "practice", messages: [
		{ id: "p", role: "assistant", timestamp: now - 10, content: [{ type: "toolCall", id: "problem", name: "problem", arguments: { target: ["n_review_0"], mode: "recall", statement: "Explain the previously studied principle.", modelSolution: "A recorded model solution." } }] },
		{ id: "pr", role: "toolResult", timestamp: now - 9, toolName: "problem", toolCallId: "problem", content: [] },
	] };
	fs.writeFileSync(path.join(data, "chats", "practice.json"), JSON.stringify(chat));
	const item = queue().data.items.find((candidate) => candidate.prop_ids[0] === "n_review_0")!;
	assert.equal(item.prompt_text, "Explain the previously studied principle.");
	assert.equal(item.prompt_spoken, item.prompt_text);
	assert.equal(item.expected, "A recorded model solution.");
});

test("a dead writer lock recovers, and a failed ledger commit can be retried exactly once", async () => {
	const input = answer();
	const exited = spawn(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true, stdio: "ignore" });
	await once(exited, "exit");
	const lock = path.join(data, "review", "events.lease");
	fs.writeFileSync(lock, JSON.stringify({ pid: exited.pid, timestamp: Date.now(), nonce: "dead-writer" }));
	const original = fs.renameSync;
	fs.renameSync = (from, to) => {
		if (String(to) === path.join(data, "review", "events.json")) throw Object.assign(new Error("Fixture commit failure"), { code: "EIO" });
		return original(from, to);
	};
	try { await assert.rejects(recordReview(input, now), /Fixture commit failure/); }
	finally { fs.renameSync = original; }
	assert.equal(companionReviewStore.entries().length, 0);
	assert.equal(fs.existsSync(lock), false);
	const result = await recordReview(input, now);
	assert.deepEqual(await recordReview(input, now), result);
	assert.equal(companionReviewStore.entries().length, 1);
});

test("queue answers clamp ahead times to now and early times to queue creation", async () => {
	const input = answer(), received = now + 60000;
	assert.equal(companionReviewStore.queue(input.queue_token).created_at, new Date(now).toISOString());
	await recordReview({ ...input, occurred_at: new Date(received + 600000).toISOString() }, received);
	assert.equal(companionReviewStore.events()[0]!.at, received);
	assert.equal(companionReviewStore.entries()[0]!.input.occurred_at, new Date(received).toISOString());
	const duplicate = await recordReview({ ...input, event_id: "skewed-duplicate", occurred_at: new Date(received + 600000).toISOString() }, received);
	assert.equal(duplicate.data.duplicate_item, true);
	const other = answer({ event_id: "lower-bound" });
	await recordReview({ ...other, occurred_at: new Date(now - 3600000).toISOString() }, received);
	assert.equal(companionReviewStore.events().at(-1)!.at, now);
	assert.equal(companionReviewStore.entries().at(-1)!.input.occurred_at, new Date(now).toISOString());
});

test("PATCH replaces a review on the original clock and recalculates next due without appending", async () => {
	const { PATCH } = await import("../app/api/review/companion/events/[eventId]/route.ts");
	const input = answer(), first = await recordReview(input, now);
	const ledger = path.join(data, "review", "events.json");
	const before = JSON.parse(fs.readFileSync(ledger, "utf8")).entries[0];
	const responses = path.join(data, "review", "responses");
	const responseFile = path.join(responses, fs.readdirSync(responses)[0]!);
	const savedAnswer = fs.readFileSync(responseFile, "utf8");
	// Account for queues and items already pruned by earlier versions.
	for (const directory of ["queues", "items"]) fs.rmSync(path.join(data, "review", directory), { recursive: true });
	const patch = (body: unknown, eventId = input.event_id) => PATCH(new Request(`http://fixture/api/review/companion/events/${eventId}`, {
		method: "PATCH", body: JSON.stringify(body),
	}), { params: Promise.resolve({ eventId }) });
	const forgot = await patch({ grade: "again", miss_class: "cue", occurred_at: new Date(now + 3600000).toISOString() });
	assert.equal(forgot.status, 200);
	const forgotResult = await forgot.json();
	assert.ok(Date.parse(forgotResult.data.next_due) < Date.parse(first.data.next_due));
	const entries = JSON.parse(fs.readFileSync(ledger, "utf8")).entries;
	assert.equal(entries.length, 1);
	assert.equal(entries[0].event_id, input.event_id);
	assert.equal(entries[0].input.grade, "again");
	assert.equal(entries[0].events[0].grade, 1);
	assert.equal(entries[0].events[0].correct, false);
	assert.equal(entries[0].events[0].missClass, "cue");
	assert.equal(entries[0].events[0].at, before.events[0].at);
	assert.equal(entries[0].input.occurred_at, before.input.occurred_at);
	assert.deepEqual(await recordReview(input, now), forgotResult);
	const cleared = await patch({ miss_class: null });
	assert.equal(cleared.status, 200);
	assert.equal(companionReviewStore.events()[0]!.missClass, null);
	assert.equal(companionReviewStore.events()[0]!.grade, 1);
	const remembered = await patch({ grade: "good" });
	assert.equal(remembered.status, 200);
	assert.equal((await remembered.json()).data.next_due, first.data.next_due);
	assert.equal(reviewView(now).scheduled.find(card => card.id === before.events[0].nodeId)!.reps, 1);
	assert.deepEqual(companionReviewStore.events(), before.events);
	assert.equal(fs.readFileSync(responseFile, "utf8"), savedAnswer);
	assert.equal((await patch({ grade: "good" }, "missing")).status, 404);
});

test("different concurrent event IDs for one queue item return its first result without new events", async () => {
	const input = answer({ response_text: "答".repeat(5000), audio_ref: "fixture-audio" });
	const results = await Promise.all(Array.from({ length: 10 }, (_, index) => recordReview({ ...input, event_id: `race-${index}` }, now)));
	assert.equal(results.filter((result) => result.data.duplicate_item).length, 9);
	assert.ok(results.every((result) => result.data.next_due === results[0]!.data.next_due));
	assert.equal(companionReviewStore.entries().length, 1);
	assert.equal(companionReviewStore.events().length, 1);
	const ledger = fs.readFileSync(path.join(data, "review", "events.json"), "utf8");
	assert.ok(!ledger.includes("response_text") && !ledger.includes("audio_ref"));
	const responses = fs.readdirSync(path.join(data, "review", "responses"));
	assert.equal(responses.length, 1);
	assert.equal(JSON.parse(fs.readFileSync(path.join(data, "review", "responses", responses[0]!), "utf8")).response_text, input.response_text);
});

test("two concurrent distinct review answers persist in commit order with their own due dates", async () => {
	const first = answer();
	const second = { ...first, event_id: "second", item_id: companionReviewStore.queue(first.queue_token).item_ids[1]!, occurred_at: new Date(now + 1000).toISOString() };
	const results = await Promise.all([recordReview(first, now), recordReview(second, now + 1000)]);
	const entries = companionReviewStore.entries();
	assert.deepEqual(entries.map(entry => entry.event_id), [first.event_id, second.event_id]);
	assert.deepEqual(entries.map(entry => entry.result.data.next_due), results.map(result => result.data.next_due));
	assert.deepEqual(companionReviewStore.events().map(event => event.at), [now, now + 1000]);
});

test("a round can be resumed 30 hours later and opening a new round keeps it on disk", async () => {
	const input = answer(), later = now + 30 * 3600000;
	await recordReview(input, now);
	const reviewDir = path.join(data, "review"), queueDir = path.join(reviewDir, "queues");
	const [queueFile] = fs.readdirSync(queueDir);
	const queuePath = path.join(queueDir, queueFile!);
	const storedQueue = fs.readFileSync(queuePath, "utf8");
	const oldItems = fs.readdirSync(path.join(reviewDir, "items"));
	const itemId = companionReviewStore.queue(input.queue_token).item_ids[2]!;
	getReviewQueue({ budget_minutes: 10, modality: "voice", max_items: 10 }, later);
	const result = await recordReview({ ...input, event_id: "day-two", item_id: itemId, occurred_at: new Date(later).toISOString() }, later);
	assert.ok(result.data.next_due);
	assert.equal(companionReviewStore.entries().length, 2);
	assert.equal(companionReviewStore.events().at(-1)!.at, later);
	assert.equal(fs.readFileSync(queuePath, "utf8"), storedQueue);
	assert.ok(oldItems.every(file => fs.existsSync(path.join(reviewDir, "items", file))));
});

test("the review lease takes over a stale live PID and ignores old lock directories", async () => {
	const input = answer();
	const legacy = path.join(data, "review", "events.lock"), recovery = `${legacy}.recovery`;
	for (const directory of [legacy, recovery]) {
		fs.mkdirSync(directory);
		fs.writeFileSync(path.join(directory, "pid"), String(process.pid));
	}
	const active = path.join(data, "review", "events.lease"), stale = Date.now() - REVIEW_LOCK_STALE_MS - 1000;
	fs.writeFileSync(active, JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce: "reused-pid" }));
	fs.utimesSync(active, stale / 1000, stale / 1000);
	await recordReview(input, now);
	assert.equal(fs.existsSync(active), false);
	assert.ok(fs.statSync(legacy).isDirectory());
	assert.ok(fs.statSync(recovery).isDirectory());
	assert.equal(companionReviewStore.events().length, 1);
});

test("a replaced lock owner cannot commit or release the replacement writer's lock", async () => {
	const input = answer(); await recordReview(input, now);
	const lock = path.join(data, "review", "events.lease");
	try {
		await assert.rejects(companionReviewStore.record("lost-owner", (entries) => {
			fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce: "replacement" }));
			return { ...entries[0]!, event_id: "lost-owner" };
		}), LeaseBusy);
		assert.equal(companionReviewStore.entries().length, 1);
		assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).nonce, "replacement");
	} finally { fs.rmSync(lock, { force: true }); }
});

test("review HTTP distinguishes invalid input and waits for another writer to release its lease", async () => {
	const input = answer();
	const request = (body: unknown) => companionReviewResponse(new Request("http://fixture/api/review/events", { method: "POST", body: JSON.stringify(body) }), "events");
	for (const [body, status, code] of [
		[{ ...input, item_id: "missing" }, 404, "unknown_item"],
		[{ ...input, occurred_at: "yesterday" }, 422, "invalid_time"],
	] as const) { const response = await request(body); assert.equal(response.status, status); assert.equal((await response.json()).data.error, code); }
	const lock = path.join(data, "review", "events.lease");
	const lease = await acquireLease(lock, REVIEW_LOCK_STALE_MS);
	let finished = false;
	const waiting = request(input).then(response => { finished = true; return response; });
	try {
		await delay(130);
		assert.equal(finished, false);
		assert.equal(companionReviewStore.entries().length, 0);
	} finally { lease.release(); }
	const saved = await waiting;
	assert.equal(saved.status, 200);
	assert.ok((await saved.json()).data.next_due);
	assert.equal(companionReviewStore.entries().length, 1);
});

test("review HTTP routes expose the cause of a read failure without writing to the ledger", async () => {
	const input = answer(), url = "http://fixture/api/review/events";
	const ledger = path.join(data, "review", "events.json");
	fs.writeFileSync(ledger, "{");
	const response = await companionReviewResponse(new Request(url, { method: "POST", body: JSON.stringify(input) }), "events");
	assert.equal(response.status, 500);
	assert.match((await response.json()).spoken, /JSON/);
	assert.equal(fs.readFileSync(ledger, "utf8"), "{");
});

test("review and language requests accept long budgets, answers and topics", async () => {
	const { drillInput, storyInput } = await import("../src/core/language-tools.ts");
	const { gradeWebReview } = await import("../src/server/web-review.ts");
	assert.equal(queue({ budget_minutes: 121 }).data.items.length, 10);
	assert.equal(drillInput.parse({ lang: "en", budget_minutes: 121 }).budget_minutes, 121);
	const topic = "题".repeat(301);
	assert.equal(storyInput.parse({ lang: "en", topic }).topic, topic);
	const input = answer({ response_text: "答".repeat(23000) });
	const response = await companionReviewResponse(new Request("http://fixture/api/review/events", { method: "POST", body: JSON.stringify(input) }), "events");
	assert.equal(response.status, 200);
	const responses = path.join(data, "review", "responses");
	assert.equal(JSON.parse(fs.readFileSync(path.join(responses, fs.readdirSync(responses)[0]!), "utf8")).response_text, input.response_text);
	const grade = await gradeWebReview(new Request("http://fixture/api/review/grade", { method: "POST", body: JSON.stringify({ ...input, item_id: "missing", rung: "R0" }) }));
	assert.equal(grade.status, 404);
	assert.deepEqual(await grade.json(), { error: "unknown_item" });
});

test("best time needs five distinct question attempts, and deleted confusion partners are omitted", async () => {
	const round = queue(), input = answer();
	for (let index = 0; index < 5; index++) {
		await recordReview({ ...input, event_id: `hour-${index}`, queue_token: round.data.queue_token, item_id: round.data.items[index]!.item_id }, now);
		const best = learnerSnapshot({}, now).data.best_time_of_day;
		if (index < 4) assert.equal(best, null); else { assert.equal(best!.attempts, 5); assert.equal(best!.hour, new Date(now).getHours()); }
	}
	const entries = companionReviewStore.entries();
	entries[0]!.events[0]!.confusionPair = ["n_review_0", "gone"];
	entries[0]!.events[0]!.missClass = "discrimination";
	fs.writeFileSync(path.join(data, "review", "events.json"), JSON.stringify({ version: 1, entries }));
	const later = getReviewQueue({ budget_minutes: 10, modality: "voice", max_items: 10 }, now + 10 * 86400000);
	assert.ok(later.data.items.every((item) => !item.confusion_with.includes("gone")));
});

test("MCP scope lists and calls enforce answer-bearing queue privacy", async () => {
	for (const scope of ["read", "review", "full"] as const) {
		const auth = new Auth({ NODE_ENV: "test", LH_MCP_TOKEN_FILE: path.join(root, "absent-fixture"), LH_MCP_TOKENS_FILE: path.join(root, "credentials-fixture") });
		const context: RequestContext = { identity: { key: "a".repeat(64), name: "fixture", scope } };
		const server = new McpServer({ name: "review-tests", version: "1" });
		installToolPolicy(server, context, auth);
		registerReviewTools(server, async (url, init) => companionReviewResponse(new Request(`http://fixture${url}`, init), url.includes("snapshot") ? "snapshot" : url.endsWith("queue") ? "queue" : "events"));
		const client = new Client({ name: "review-tests", version: "1" });
		const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
		try {
			const listed = (await client.listTools()).tools.map((tool) => tool.name);
			assert.deepEqual(listed.sort(), (scope === "read" ? ["learner_snapshot"] : ["learner_snapshot", "get_review_queue", "record_review", "export_offline_pack", "sync_events"]).sort());
			const result = await client.callTool({ name: "learner_snapshot", arguments: {} });
			assert.ok((result.structuredContent as { spoken: string }).spoken);
			if (scope === "read") {
				const denied = await client.callTool({ name: "get_review_queue", arguments: { budget_minutes: 10, modality: "voice", max_items: 10 } });
				assert.ok(denied.isError);
			}
			for (const tool of Object.keys(REVIEW_TOOL_SCOPES)) {
				assert.equal(canCall(scope, tool), scope !== "read" || tool === "learner_snapshot");
				if (canCall(scope, tool) && tool !== "sync_events") assert.equal(await auth.authorizeTool({ method: "tools/call", params: { name: tool, arguments: {} } }, context, {} as ServerResponse, new Set(Object.keys(REVIEW_TOOL_SCOPES))), true);
			}
		} finally { await client.close(); await server.close(); }
	}
});

test("MCP review deadline returns a spoken/data error within three seconds", async () => {
	const server = new McpServer({ name: "deadline", version: "1" });
	registerReviewTools(server, () => new Promise(() => {}));
	const client = new Client({ name: "deadline", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
	try {
		const start = performance.now();
		const result = await client.callTool({ name: "learner_snapshot", arguments: {} });
		assert.ok(performance.now() - start < 3000); assert.ok(result.isError);
		assert.deepEqual(result.content, [{ type: "text", text: "Review deadline" }]);
		assert.equal((result.structuredContent as { data: { error: string } }).data.error, "Review deadline");
	} finally { await client.close(); await server.close(); }
});


test("the teaching flag route returns the original storage error and retains the voice response fields", async (t) => {
 const { stores } = await import("../src/server/stores.ts");
 const { StoreFileError } = await import("../src/store/read-file.ts");
 const { POST } = await import("../app/api/review/flag/route.ts");
 const failure = new StoreFileError("fixture-graph.json", "permission denied");
 t.mock.method(stores.graphStore, "readNodes", () => { throw failure; });
 const response = await POST(new Request("http://localhost/api/review/flag", { method: "POST", body: "{}" }));
 assert.equal(response.status, 500);
 assert.deepEqual(await response.json(), {
  error: failure.message,
  spoken: "保存失败，请检查输入后重试。",
  data: { code: "capture_failed", error: failure.message },
 });
});

test("teaching flags exclude companion and ordinary picks and a later graded review resolves them", async () => {
 const { captureStore } = await import("../src/store/capture.ts");
 const { captureRequest } = await import("../src/server/capture.ts");
 const input = answer({ event_id: "teaching-resolution", occurred_at: new Date(Date.now() + 1000).toISOString() });
 const item = companionReviewStore.resolve(input.queue_token, input.item_id);
 const id = item.prop_ids[0]!;
 const flagged = { prop_ids: [id], evidence: "Needs another explanation", severity: "high", event_id: "integration-flag", padding: "x".repeat(15 * 1024 * 1024) };
 const response = await captureRequest(new Request("http://localhost/api/review/flag", { method: "POST", body: JSON.stringify(flagged) }), "flag");
 assert.equal(response.status, 200);
 assert.ok(captureStore.readPriorities().needsTeaching.some(ticket => ticket.prop_ids.includes(id)));
 assert.ok(queue().data.items.every(card => !card.prop_ids.includes(id)));
 const ordinary = reviewView(now);
 assert.ok(ordinary.needsTeaching.some(card => card.id === id));
 assert.ok(ordinary.groups.every(group => group.picks.every(card => card.id !== id)));
 await recordReview(input, Date.now() + 2000);
 assert.ok(!captureStore.readPriorities().needsTeaching.some(ticket => ticket.prop_ids.includes(id)));
});
