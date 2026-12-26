import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import { buildPlanItems, classifyPlanReviewItems, dayEndMs, mergeLiveStatus, planDate, planTimezone, PURGED_PLAN_ITEM, readCaps, validPlanDate, type DailyPlan, type PlanCaps, type PlanItem } from "../core/daily-plan.ts";
import { reviewDueBreakdown } from "../core/review.ts";
import { createDailyPlanStore } from "../store/daily-plan.ts";
import { StoreFileError } from "../store/read-file.ts";
import { captureStore } from "../store/capture.ts";
import { reviewView } from "./review.ts";
import { teachingPriorities } from "./capture.ts";
import { organizeInbox } from "./inbox-organizer.ts";
import { currentCards, researchInbox } from "./inbox-research.ts";
const planStore = createDailyPlanStore(PATHS.data);
// Wrapups and offline review only consume active items. Edit/rebuild paths read the full file.
export const store = {
 read(date: string): DailyPlan | undefined {
  try {
   const plan = planStore.read(date);
   if (!plan) return undefined;
   return { ...plan, items: visibleItems(plan) };
  } catch (error) {
   if (error instanceof StoreFileError) return undefined;
   throw error;
  }
 },
};
const state = globalThis as typeof globalThis & { __lhDailyPlanner?: { running?: Promise<DailyPlan>; activeDate?: string; started?: boolean; failures?: Map<string, string> } };
const worker = state.__lhDailyPlanner ??= {};
const timezone = () => planTimezone(process.env.LH_PLAN_TZ);
const staleDays = () => { const n = Number(process.env.LH_PLAN_STALE_DAYS ?? 14); return Number.isFinite(n) && n >= 0 ? n : 14; };
function itemTitle(item: PlanItem) { return (item.edited_title ?? item.title).trim() || "未命名条目"; }
function visibleItems(plan: DailyPlan, includeTrashed = false) {
 return includeTrashed
  ? plan.items.filter(i => i.trashedAt !== PURGED_PLAN_ITEM)
  : plan.items.filter(i => !i.trashedAt).map(i => ({ ...i, title: itemTitle(i) }));
}
function planError(error: unknown) {
 if (error instanceof SyntaxError) {
  const position = /position (\d+)/.exec(error.message)?.[1];
  return position ? `SyntaxError: JSON 第 ${position} 个字符附近格式有误` : "SyntaxError: JSON 格式有误";
 }
 return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
function newPlan(date: string, trigger: DailyPlan["trigger"], caps?: Partial<PlanCaps>): DailyPlan {
 return {
  version: 1, date, timezone: timezone(), status: "building", trigger, built_at: new Date().toISOString(),
  caps: { ...readCaps(process.env), ...caps },
  triage: { organizer: "skipped", clusters: 0, research: { status: "skipped", ready: 0, pending: 0 }, unprocessed: 0, pending_fetch: 0, stale: 0 },
  items: [],
 };
}
export function runDailyPlan(date = planDate(Date.now(), timezone()), trigger: DailyPlan["trigger"] = "manual", options: { skip_triage?: boolean; caps?: Partial<PlanCaps> } = {}): Promise<DailyPlan> {
 if (!validPlanDate(date)) return Promise.reject(new Error("invalid_date"));
 if (worker.running) {
  if (worker.activeDate === date) return worker.running;
  const next = () => runDailyPlan(date, trigger, options);
  return worker.running.then(next, next);
 }
 const pass = async () => {
  const previous = planStore.read(date);
  const plan = newPlan(date, trigger, options.caps);
  plan.items = previous?.items ?? [];
  planStore.write(plan);
  worker.failures?.delete(date);
  let input: Parameters<typeof buildPlanItems>[0] | undefined;
  try {
   if (!options.skip_triage) {
    const result = await organizeInbox();
    plan.triage.organizer = result.status;
    plan.triage.clusters = result.clusters;
    plan.triage.research = await researchInbox();
   }
   const priorities = teachingPriorities(), cards = currentCards(priorities), raw = captureStore.readPriorities().inbox;
   plan.triage.unprocessed = raw.filter(i => !i.processed_at).length;
   plan.triage.pending_fetch = raw.filter(i => i.fetch_status === "pending").length;
   plan.triage.stale = raw.filter(i => Date.now() - Date.parse(i.created_at) >= staleDays() * 86400000 && !cards.some(c => c.cluster_id === i.cluster_id && c.status === "ready")).length;
   input = { review: reviewView(dayEndMs(date)), priorities, cards, now: dayEndMs(date), staleDays: staleDays() };
  } catch (error) {
   plan.status = "failed";
   plan.error = planError(error);
  }
  // Reload after async triage to carry edits made while it was running, even on failure.
  const latest = planStore.read(date) ?? previous;
  plan.items = latest?.items ?? [];
  plan.custom_order = latest?.custom_order;
  if (input) {
   try {
    plan.items = buildPlanItems(input, plan.caps, latest);
    plan.status = "ready";
   } catch (error) {
    plan.status = "failed";
    plan.error = planError(error);
   }
  }
  planStore.write(plan);
  return plan;
 };
 worker.activeDate = date;
 worker.running = pass().catch(error => {
  // A failed read or write cannot update the plan file itself.
  (worker.failures ??= new Map()).set(date, planError(error));
  throw error;
 }).finally(() => { worker.running = undefined; worker.activeDate = undefined; });
 return worker.running;
}
function schedule(date: string, trigger: DailyPlan["trigger"], options = {}) {
 void runDailyPlan(date, trigger, options).catch(() => { /* runDailyPlan exposes the error to readers. */ });
}
export function startDailyPlanner() {
 if (worker.started) return; worker.started = true;
 const tick = async () => {
  const now = Date.now(), today = planDate(now, timezone());
  const needs = (date: string) => {
   try {
    const p = planStore.read(date);
    return !p || ((p.status === "failed" || p.status === "building") && now - Date.parse(p.built_at) > 3600000);
   } catch (error) {
    if (error instanceof StoreFileError) return false; // The read endpoint reports the error without replacing the file.
    throw error;
   }
  };
  if (needs(today)) await runDailyPlan(today, "catch_up").catch(() => { /* Error already exposed by runDailyPlan. */ });
  const raw = process.env.LH_PLAN_TIME ?? "23:30", time = /^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : "23:30";
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: timezone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const tomorrow = planDate(Date.parse(`${today}T12:00:00+08:00`) + 86400000, timezone());
  if (local >= time && needs(tomorrow)) await runDailyPlan(tomorrow, "nightly");
 };
 setTimeout(() => { void tick().catch(() => {}); }, 60000).unref();
 setInterval(() => { void tick().catch(() => {}); }, 600000).unref();
}
function requestDate(req: Request, date?: unknown) {
 const value = date ?? new URL(req.url).searchParams.get("date") ?? planDate(Date.now(), timezone());
 if (typeof value !== "string" || !validPlanDate(value)) throw new Error("invalid_date");
 return value;
}
function planFailure(error: unknown, status: number, date?: string) {
 const reason = planError(error);
 return Response.json({ error: reason, data: { date, status: "failed", error: reason } }, { status });
}
export function dailyPlanResponse(req: Request) {
 let date: string;
 try { date = requestDate(req); }
 catch (error) { return planFailure(error, 400); }
 try {
  const plan = planStore.read(date), failure = worker.failures?.get(date);
  const includeTrashed = new URL(req.url).searchParams.get("include_trashed") === "1";
  if (failure && !plan) return Response.json({ error: failure, data: { date, status: "failed", error: failure } }, { status: 500 });
  const organization_errors = captureStore.readOrganization().errors;
  if (!plan) {
   schedule(date, "catch_up");
   return Response.json({ spoken: "今天的计划正在准备，一分钟后再问我", data: { date, status: "building", organization_errors } });
  }
  if (failure || plan.status === "failed") {
   return Response.json({ spoken: "计划暂时没准备好，可以让我重新排计划", data: { ...plan, status: "failed", error: failure ?? plan.error, items: visibleItems(plan, includeTrashed), organization_errors } });
  }
  const now = Date.now();
  const review = reviewView(now), priorities = teachingPriorities(), cards = currentCards(priorities);
  const merged = mergeLiveStatus(plan, { review, priorities, cards });
  const open = merged.items.filter(i => !i.trashedAt && i.status === "open"), teaches = open.filter(i => i.kind === "teach" && !i.manual);
  const manual = open.filter(i => i.manual);
  const due = reviewDueBreakdown(review);
  const classified = classifyPlanReviewItems(open, review, now);
  const laterSuffix = classified.laterTodayReviews.length > 0 ? `（今日稍后还将到期 ${classified.laterTodayReviews.length} 道）` : "";
  const dueDetail = due.dueTotal > 0 ? `（已学到期 ${due.dueReviews}、今日新学 ${due.dueNew}）` : "";
  const spoken = plan.status === "building"
   ? "今天的计划正在准备，一分钟后再问我"
   : `当前有 ${due.dueTotal} 道到期复习${dueDetail}${laterSuffix}，要讲 ${teaches.length} 个主题${teaches.length ? `：${teaches.map(itemTitle).join("、")}` : ""}，还有 ${classified.followupItems.length} 件收件箱的事。${manual.length ? `你加了 ${manual.length} 项：${manual.map(itemTitle).join("、")}。` : ""}${open.length || due.dueTotal > 0 ? "按计划开始吧？" : "今天计划已完成。"}`;
  const newReadyCards = cards.filter(c =>
   c.status === "ready" && Date.parse(c.created_at) > Date.parse(plan.built_at)
   && !plan.items.some(i => i.kind === "teach" && i.refs.cluster_id === c.cluster_id && (i.trashedAt || i.refs.cluster_version === c.cluster_version)),
  ).slice(0, 2).map(c => ({ cluster_id: c.cluster_id, cluster_version: c.cluster_version, title: priorities.clusters.find(x => x.cluster_id === c.cluster_id)?.summary }));
  return Response.json({ spoken, data: {
   ...merged, items: visibleItems(merged, includeTrashed), organization_errors,
   live: {
    due_now: due.dueTotal,
    due_reviews_now: due.dueReviews,
    due_new_now: due.dueNew,
    new_backlog: due.newBacklog,
    plan_review_open: open.filter(i => i.kind === "review").length,
    plan_review_later: classified.laterTodayReviews.length,
    new_ready_cards: newReadyCards,
   },
  } }, { headers: { "Cache-Control": "no-store" } });
 } catch (error) { return planFailure(error, 500, date); }
}
export async function runPlanRequest(req: Request) {
 let date: string, skip_triage: boolean | undefined;
 const caps: Partial<PlanCaps> = {};
 try {
  const body = await req.json();
  date = requestDate(req, body.date);
  for (const key of ["reviews", "teach", "followups"] as const) {
   if (body.caps?.[key] === undefined) continue;
   if (!Number.isSafeInteger(body.caps[key]) || body.caps[key] < 0) throw new Error(`invalid_plan_request: caps.${key}`);
   caps[key] = body.caps[key];
  }
  if (body.skip_triage !== undefined && typeof body.skip_triage !== "boolean") throw new Error("invalid_plan_request: skip_triage");
  skip_triage = body.skip_triage;
 } catch (error) { return planFailure(error, 400); }
 try {
  planStore.read(date);
  schedule(date, "manual", { skip_triage, caps });
  return Response.json({ spoken: "好的，正在重新排计划", data: { date, status: "building" } }, { status: 202 });
 } catch (error) { return planFailure(error, 500, date); }
}
export async function updatePlanItemRequest(req: Request) {
 let body, date: string;
 try { body = await req.json(); date = requestDate(req, body.date); }
 catch (error) { return planFailure(error, 400); }
 try {
  const saved = planStore.read(date);
  if (body.action === "create") {
   if (typeof body.title !== "string") return planFailure(new Error("invalid_plan_item: title"), 400);
   const plan = saved ?? newPlan(date, "catch_up");
   const order = plan.items.reduce((max, item) => Math.max(max, item.order), 0) + 1;
   const item: PlanItem = { item_id: `manual:${randomUUID()}`, kind: "teach", title: body.title, reason: "", order, status: "open", refs: {}, manual: true };
   plan.items.push(item);
   planStore.write(plan);
   if (!saved) schedule(date, "catch_up");
   return Response.json({ spoken: "已更新计划", data: item });
  }
  const item = saved?.items.find(i => i.item_id === body.item_id && i.trashedAt !== PURGED_PLAN_ITEM);
  if (!saved || !item) return Response.json({ error: "item_not_found", data: { error: "item_not_found" } }, { status: 404 });
  switch (body.action) {
   case "move": {
    if (item.trashedAt || (body.direction !== "up" && body.direction !== "down")) {
     return planFailure(new Error("invalid_plan_item: direction"), 400);
    }
    const active = saved.items.filter(entry => !entry.trashedAt).sort((a, b) => a.order - b.order);
    const others = active.filter(entry => entry !== item);
    const neighbor = others.findIndex(entry => entry.item_id === body.neighbor_id);
    if (neighbor < 0) return planFailure(new Error("invalid_plan_item: neighbor_id"), 400);
    others.splice(neighbor + (body.direction === "down" ? 1 : 0), 0, item);
    others.forEach((entry, position) => { entry.order = position + 1; });
    saved.items = [...others, ...saved.items.filter(entry => entry.trashedAt)];
    saved.custom_order = true;
    break;
   }
   case "edit":
    if (typeof body.title !== "string") return planFailure(new Error("invalid_plan_item: title"), 400);
    item.edited_title = body.title;
    break;
   case "trash": item.trashedAt ??= new Date().toISOString(); break;
   case "restore": delete item.trashedAt; break;
   case "purge":
    if (!item.trashedAt) return planFailure(new Error("item_not_trashed"), 400);
    if (item.manual) saved.items = saved.items.filter(i => i !== item);
    else item.trashedAt = PURGED_PLAN_ITEM;
    break;
   case undefined:
    if ((body.status !== "open" && body.status !== "done" && body.status !== "skipped") || (body.note !== undefined && typeof body.note !== "string")) return planFailure(new Error("invalid_plan_item: status or note"), 400);
    item.status = body.status;
    item.status_at = new Date().toISOString();
    if (body.note !== undefined) item.note = body.note;
    break;
   default: return planFailure(new Error("invalid_plan_item: action"), 400);
  }
  planStore.write(saved);
  return Response.json({ spoken: "已更新计划", data: item });
 } catch (error) { return planFailure(error, 500, date); }
}
