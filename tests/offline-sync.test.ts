import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-offline-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
const { exportOfflinePack, getReviewQueue, recordReview, syncEvents } = await import("../src/server/companion-review.ts");
const { companionReviewStore } = await import("../src/store/companion-review.ts");
const { reviewView } = await import("../src/server/review.ts");
after(() => { assert.ok(root.startsWith(path.join(os.tmpdir(), "lh-offline-"))); fs.rmSync(root, { recursive: true, force: true }); });
test("offline packs include due cards from open lessons while online queues still exclude them", () => {
 const now = Date.now();
 const fixture = seedCompanionReview(process.env.LH_DATA_DIR!, 12, now);
 const lesson = fixture.chats[0]!;
 fs.writeFileSync(path.join(process.env.LH_DATA_DIR!, "chats", `${lesson.id}.json`), JSON.stringify({ ...lesson,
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
test("offline replay preserves newer PC reviews and retries change no intervals", async () => {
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
});
