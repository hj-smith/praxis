import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "../config.ts";
import { planDate, dayEndMs, readCaps, buildPlanItems, mergeLiveStatus, PURGED_PLAN_ITEM, type DailyPlan, type PlanItem } from "../src/core/daily-plan.ts";
import { createDailyPlanStore } from "../src/store/daily-plan.ts";
import { captureStore } from "../src/store/capture.ts";
import { dailyPlanResponse, runDailyPlan, runPlanRequest, store, updatePlanItemRequest } from "../src/server/daily-plan.ts";
import type { ReviewSnapshot, ReviewItem } from "../src/core/review.ts";
const r = (id: string, reps = 1, due = "2026-11-10T00:00:00Z"): ReviewItem => ({ id, name: id, statement: id, reps, due, state: "review", lapses: 0, stability: 1 });
test("Shanghai midnight and day end", () => { assert.equal(planDate(Date.parse("2026-11-12T15:59:59Z")), "2026-11-12"); assert.equal(planDate(Date.parse("2026-11-12T16:00:00Z")), "2026-11-13"); assert.equal(new Date(dayEndMs("2026-11-13")).toISOString(), "2026-11-13T15:59:59.999Z"); });
test("caps, reviews first, overdue order, ticket severity, manual carry and override", () => {
 assert.deepEqual(readCaps({ LH_PLAN_MAX_REVIEWS: "bad", LH_PLAN_MAX_TEACH: "0", LH_PLAN_MAX_FOLLOWUPS: "-1" }), { reviews: 20, teach: 0, followups: 3 });
 const review = { dueReviews: [r("later",1,"2026-11-11T00:00:00Z"),r("older")], dueNew: [r("new",0)], scheduled: [r("older"),r("later")] } as ReviewSnapshot;
 const priorities = { inbox: [], clusters: [], needsTeaching: [{ ticket_id: "low", prop_ids: ["later"], severity: "low" as const, created_at: "2026-11-01", evidence: "??" },{ ticket_id: "high", prop_ids: ["older"], severity: "high" as const, created_at: "2026-11-12", evidence: "??" }] };
 const input = { review, priorities, cards: [], now: dayEndMs("2026-11-13"), staleDays: 14 }, caps = { reviews: 2, teach: 1, followups: 0 };
 const items = buildPlanItems(input,caps); assert.deepEqual(items.map(i => i.item_id), ["review:older","review:later","teach:ticket:high"]);
 const previous = { built_at: "2026-11-12T00:00:00Z", items: items.map(i => i.item_id === "review:older" ? {...i,status: "skipped",status_at: "2026-11-12T01:00:00Z",note: "??"} : i) } as DailyPlan;
 const rebuilt = buildPlanItems(input,caps,previous); assert.equal(rebuilt[0]!.status,"skipped"); assert.equal(rebuilt[0]!.note,"??");
 review.scheduled[0]!.lastReview = "2026-11-12T02:00:00Z";
 assert.equal(mergeLiveStatus({...previous,items:rebuilt},{review,priorities,cards:[]}).items[0]!.status,"skipped");
});

const disk = createDailyPlanStore(PATHS.data);
const planRequest = (date: string, includeTrashed = false) => new Request(`http://localhost/api/plan?date=${date}${includeTrashed ? "&include_trashed=1" : ""}`);
const post = (path: string, body: unknown) => new Request(`http://localhost/api/plan/${path}`, { method: "POST", body: JSON.stringify(body) });

test("legacy plan supports edits, manual items and recoverable deletion across rebuilds", async t => {
 const date = "2026-11-13";
 const priorities = { inbox: [], needsTeaching: ["chemistry", "physics"].map((id, index) => ({
  ticket_id: id, prop_ids: [id], severity: "high" as const, created_at: `2026-11-0${index + 1}`, evidence: "",
 })) };
 t.mock.method(captureStore, "readPriorities", () => priorities);
 const original = await runDailyPlan(date, "manual", { skip_triage: true });
 assert.equal(original.status, "ready");
 const [chemistry, physics] = original.items;
 assert.deepEqual(original.items.map(item => item.title), ["chemistry", "physics"]);
 assert.equal(chemistry!.edited_title, undefined);
 const initial = await dailyPlanResponse(planRequest(date)).json();
 assert.deepEqual(initial.data.items, original.items);

 const itemAction = async (body: object) => {
  const response = await updatePlanItemRequest(post("items", { date, ...body }));
  assert.equal(response.status, 200);
  return (await response.json()).data as PlanItem;
 };
 const manual = await itemAction({ action: "create", title: "读第 3 章" });
 assert.equal(manual.manual, true);
 await itemAction({ item_id: manual.item_id, status: "done", note: "读完" });
 await itemAction({ action: "edit", item_id: chemistry!.item_id, title: "复习电化学" });
 const deleted = await itemAction({ action: "trash", item_id: physics!.item_id });
 assert.equal(new Date(deleted.trashedAt!).toISOString(), deleted.trashedAt);

 const beforeRebuild = disk.read(date)!;
 const response = await runPlanRequest(post("run", { date, skip_triage: true, caps: { teach: 1 } }));
 assert.equal(response.status, 202);
 const rebuilt = disk.read(date)!;
 assert.equal(rebuilt.status, "ready");
 assert.deepEqual(rebuilt.items.find(i => i.manual), beforeRebuild.items.find(i => i.manual));
 assert.equal(rebuilt.items.find(i => i.item_id === chemistry!.item_id)?.edited_title, "复习电化学");
 assert.equal(rebuilt.items.find(i => i.item_id === physics!.item_id)?.trashedAt, deleted.trashedAt);
 assert.deepEqual(store.read(date)?.items.map(i => i.title), ["复习电化学", "读第 3 章"]);
 const visible = await dailyPlanResponse(planRequest(date)).json();
 assert.match(visible.spoken, /复习电化学/);
 assert.doesNotMatch(visible.spoken, /physics/);
 assert.equal(visible.data.items.find((i: PlanItem) => i.item_id === physics!.item_id), undefined);
 const withTrash = await dailyPlanResponse(planRequest(date, true)).json();
 assert.equal(withTrash.data.items.find((i: PlanItem) => i.item_id === physics!.item_id).trashedAt, deleted.trashedAt);

 await itemAction({ action: "restore", item_id: physics!.item_id });
 assert.equal(disk.read(date)?.items.find(i => i.item_id === physics!.item_id)?.trashedAt, undefined);
 assert.ok(store.read(date)?.items.some(i => i.item_id === physics!.item_id));
 for (const item of [manual, physics!]) {
  await itemAction({ action: "trash", item_id: item.item_id });
  await itemAction({ action: "purge", item_id: item.item_id });
 }
 const afterPurge = await runDailyPlan(date, "manual", { skip_triage: true });
 assert.equal(disk.read(date)?.items.some(i => i.item_id === manual.item_id), false);
 assert.equal(afterPurge.items.find(i => i.item_id === physics!.item_id)?.trashedAt, PURGED_PLAN_ITEM);
 assert.ok(!store.read(date)?.items.some(i => i.item_id === physics!.item_id));
 assert.ok(!(await dailyPlanResponse(planRequest(date, true)).json()).data.items.some((i: PlanItem) => i.item_id === physics!.item_id));
});

test("organizer failures reach plan.error and do not roll back edits made while building", async t => {
 const date = "2026-11-14";
 const manual: PlanItem = { item_id: "manual:keep", kind: "teach", title: "读第 3 章", reason: "", order: 1, status: "open", refs: {}, manual: true };
 t.mock.method(captureStore, "organizerLockPath", () => {
  const current = disk.read(date)!;
  assert.equal(current.status, "building");
  disk.write({ ...current, items: [manual] });
  throw new Error("inbox locked", { cause: "private body" });
 });
 const failed = await runDailyPlan(date);
 assert.deepEqual(failed.items, [manual]);
 assert.equal(failed.status, "failed");
 assert.equal(failed.error, "Error: inbox locked");
 assert.equal(disk.read(date)?.error, "Error: inbox locked");
 assert.equal((await dailyPlanResponse(planRequest(date)).json()).data.error, "Error: inbox locked");
});

test("today returns current organizer errors alongside an existing plan, and clears them after recovery", async t => {
 const date = "2026-11-16";
 const manual: PlanItem = { item_id: "manual:keep", kind: "teach", title: "保留课程", reason: "", order: 1, status: "open", refs: {}, manual: true };
 const original = await runDailyPlan(date, "manual", { skip_triage: true });
 disk.write({ ...original, items: [manual] });
 const errors = { embed: "connect ECONNREFUSED 127.0.0.1:11434", recall: "source index is unreadable" };
 let broken = true;
 t.mock.method(captureStore, "readOrganization", () => ({ clusters: [], ...(broken ? { errors } : {}) }));
 const first = (await dailyPlanResponse(planRequest(date)).json()).data;
 assert.deepEqual(first.organization_errors, errors);
 assert.deepEqual(first.items, [manual]);
 broken = false;
 const second = (await dailyPlanResponse(planRequest(date)).json()).data;
 assert.equal(second.organization_errors, undefined);
 assert.deepEqual(second.items, [manual]);
});

test("unreadable plan reaches the page as a read error and is preserved by both write paths", async () => {
 const date = "2026-11-15", root = join(PATHS.data, "plan"), file = join(root, `${date}.json`);
 const original = 'private body that must stay in the original file';
 mkdirSync(root, { recursive: true });
 writeFileSync(file, original);
 for (const response of [
  dailyPlanResponse(planRequest(date)),
  await runPlanRequest(post("run", { date })),
  await updatePlanItemRequest(post("items", { date, action: "create", title: "new item" })),
 ]) {
  assert.equal(response.status, 500);
  const payload = await response.json();
  assert.match(payload.data.error, /StoreFileError.*2026-11-15.json.*不是有效的 JSON/);
  assert.doesNotMatch(payload.data.error, /private body/);
 }
 assert.equal(store.read(date), undefined);
 assert.equal(readFileSync(file, "utf8"), original);
});
