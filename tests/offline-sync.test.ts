import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, beforeEach, after } from "node:test";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-offline-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
const { companionReviewResponse, exportOfflinePack, getReviewQueue, recordReview, syncEvents } = await import("../src/server/companion-review.ts");
const { companionReviewStore } = await import("../src/store/companion-review.ts");
const { reviewView } = await import("../src/server/review.ts");
beforeEach(() => fs.rmSync(path.join(root, "data"), { recursive: true, force: true }));
after(() => { assert.ok(root.startsWith(path.join(os.tmpdir(), "lh-offline-"))); fs.rmSync(root, { recursive: true, force: true }); });
test("offline packs include due cards from active lessons while online queues exclude them", () => {
 const now = Date.now();
 const fixture = seedCompanionReview(process.env.LH_DATA_DIR!, 12, now);
 const lesson = fixture.chats[0]!;
 fs.writeFileSync(path.join(process.env.LH_DATA_DIR!, "chats", `${lesson.id}.json`), JSON.stringify({ ...lesson,
  updatedAt: new Date(now - 1000).toISOString(),
  messages: [{ role: "assistant", id: "pending", timestamp: now - 1000,
   content: [{ type: "toolCall", id: "ask", name: "quiz", arguments: { question: "Why?", explanation: "Because", options: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }], correctAnswer: "yes" } }] }],
 }));
 const pack = exportOfflinePack({}, now).data;
 const queue = getReviewQueue({ budget_minutes: 120, modality: "any", max_items: 100 }, now).data;
 assert.ok(pack.items.some(item => item.prop_ids.includes("n_review_0")));
 assert.ok(queue.items.every(item => !item.prop_ids.includes("n_review_0")));
 assert.equal(pack.items.length, 12);
 assert.equal(queue.items.length, 8);
});
test("offline replay preserves newer PC reviews and retries change no intervals", async (t) => {
 const now = Date.now(), hour = 3600000;
 seedCompanionReview(process.env.LH_DATA_DIR!, 12, now);
 const pack = exportOfflinePack({}, now).data, [a,b] = pack.items;
 assert.ok(a && b);
 const answer = { response_text: "answer", grade: "good" as const, outcome: "solved" as const, miss_class: null, rung: null, latency_s: 7, modality: "voice" as const };
 const q = getReviewQueue({ budget_minutes: 120, modality: "voice", max_items: 100 }, now + 2 * hour).data;
 const online = q.items.find(i => i.prop_ids.includes(b.prop_ids[0]!))!;
 assert.ok(online);
 await recordReview({ ...answer, event_id: "pc", queue_token: q.queue_token, item_id: online.item_id, occurred_at: new Date(now + 2 * hour).toISOString() }, now + 2 * hour);
 const due = (id: string, at: number) => reviewView(at).scheduled.find(c => c.id === id)!.due;
 const bDue = due(b.prop_ids[0]!, now + 2 * hour);
 const events = [b,a].map((item,i) => ({ ...answer, event_id: i ? "u1" : "u2", pack_id: pack.pack_id, item_id: item.item_id, occurred_at: new Date(now + hour).toISOString() }));
 const first = (await syncEvents({ events }, now + 3 * hour)).data;
 assert.deepEqual(first.accepted, ["u1", "u2"]);
 assert.deepEqual(first.no_interval_change, ["u2"]);
 assert.equal(due(b.prop_ids[0]!, now + 3 * hour), bDue);
 const count = companionReviewStore.entries().length, aDue = due(a.prop_ids[0]!, now + 3 * hour);
 const second = (await syncEvents({ events }, now + 4 * hour)).data;
 assert.deepEqual(second.duplicates, ["u1", "u2"]);
 assert.equal(second.accepted.length, 0);
 assert.equal(companionReviewStore.entries().length, count);
 assert.equal(due(a.prop_ids[0]!, now + 4 * hour), aDue);
 const { PATCH } = await import("../app/api/review/companion/events/[eventId]/route.ts");
 t.mock.timers.enable({ apis: ["Date"], now: now + 4 * hour });
 const correction = await PATCH(new Request("http://fixture/api/review/companion/events/u2", {
  method: "PATCH", body: JSON.stringify({ grade: "again", miss_class: "cue" }),
 }), { params: Promise.resolve({ eventId: "u2" }) });
 assert.equal(correction.status, 200);
 assert.equal((await correction.json()).data.next_due, bDue);
 assert.equal(companionReviewStore.entries().length, count);
 const corrected = companionReviewStore.entries().find(e => e.event_id === "u2")!;
 assert.deepEqual(corrected.events, []);
 assert.equal(corrected.superseded![0]!.grade, 1);
 assert.equal(corrected.superseded![0]!.missClass, "cue");
 assert.equal(corrected.superseded![0]!.at, now + hour);
 assert.equal(due(b.prop_ids[0]!, now + 4 * hour), bDue);
});

test("an eight-day offline pack syncs more than 200 answers and clamps both ends of the clock", async (t) => {
 const now = Date.now(), hour = 3600000;
 t.mock.timers.enable({ apis: ["Date"], now });
 seedCompanionReview(process.env.LH_DATA_DIR!, 12, now);
 const pack = exportOfflinePack({ days: 8 }, now - hour).data;
 assert.equal(pack.plan.length, 8);
 const [a, b] = pack.items;
 assert.ok(a && b);
 const metadata = { pack_id: pack.pack_id, response_text: "answer", grade: "good", outcome: "solved", miss_class: null, rung: null, latency_s: 7, modality: "voice" };
 const early = { ...metadata, event_id: "clock-early", item_id: a.item_id, occurred_at: new Date(now - 2 * hour).toISOString() };
 const late = { ...metadata, event_id: "clock-late", item_id: b.item_id, occurred_at: new Date(now + hour).toISOString() };
 const response = await companionReviewResponse(new Request("http://fixture/api/review/sync", {
  method: "POST", body: JSON.stringify({ events: [early, late, ...Array(199).fill(late)] }),
 }), "sync");
 assert.equal(response.status, 200);
 const { data } = await response.json();
 assert.deepEqual(data.accepted, ["clock-early", "clock-late"]);
 assert.equal(data.duplicates.length, 199);
 assert.deepEqual(data.rejected, []);
 for (const [id, at] of [[early.event_id, now - hour], [late.event_id, now]] as const) {
  const entry = companionReviewStore.entries().find(e => e.event_id === id)!;
  assert.equal(entry.input.occurred_at, new Date(at).toISOString());
  assert.equal(entry.events[0]!.at, at);
 }
});
