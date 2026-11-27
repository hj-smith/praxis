import { test } from "node:test";
import assert from "node:assert/strict";
import { planDate, dayEndMs, readCaps, buildPlanItems, mergeLiveStatus, type DailyPlan } from "../src/core/daily-plan.ts";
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
