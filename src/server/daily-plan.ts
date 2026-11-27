import { PATHS } from "../../config.ts";
import { buildPlanItems, dayEndMs, mergeLiveStatus, planDate, planTimezone, readCaps, validPlanDate, type DailyPlan, type PlanCaps, type PlanItemStatus } from "../core/daily-plan.ts";
import { createDailyPlanStore } from "../store/daily-plan.ts";
import { captureStore } from "../store/capture.ts";
import { reviewView } from "./review.ts";
import { teachingPriorities } from "./capture.ts";
import { organizeInbox } from "./inbox-organizer.ts";
import { currentCards, researchInbox } from "./inbox-research.ts";
export const store = createDailyPlanStore(PATHS.data);
const state = globalThis as typeof globalThis & { __lhDailyPlanner?: { running?: Promise<DailyPlan>; activeDate?: string; started?: boolean } };
const worker = state.__lhDailyPlanner ??= {};
const timezone = () => planTimezone(process.env.LH_PLAN_TZ);
const staleDays = () => { const n = Number(process.env.LH_PLAN_STALE_DAYS ?? 14); return Number.isFinite(n) && n >= 0 ? n : 14; };
export function runDailyPlan(date = planDate(Date.now(), timezone()), trigger: DailyPlan["trigger"] = "manual", options: { skip_triage?: boolean; caps?: Partial<PlanCaps> } = {}): Promise<DailyPlan> {
 if (!validPlanDate(date)) return Promise.reject(new Error("invalid_date"));
 if (worker.running) return worker.activeDate === date ? worker.running : worker.running.then(() => runDailyPlan(date, trigger, options));
 const pass = async () => {
  const previous = store.read(date);
  const plan: DailyPlan = { version: 1, date, timezone: timezone(), status: "building", trigger, built_at: new Date().toISOString(), caps: { ...readCaps(process.env), ...options.caps }, triage: { organizer: "skipped", clusters: 0, research: { status: "skipped", ready: 0, pending: 0 }, unprocessed: 0, pending_fetch: 0, stale: 0 }, items: previous?.items ?? [] };
  store.write(plan);
  try {
   if (!options.skip_triage) { const result = await organizeInbox(); plan.triage.organizer = result.status; plan.triage.clusters = result.clusters; plan.triage.research = await researchInbox(); }
   const priorities = teachingPriorities(), cards = currentCards(priorities), raw = captureStore.readPriorities().inbox;
   plan.triage.unprocessed = raw.filter(i => !i.processed_at).length;
   plan.triage.pending_fetch = raw.filter(i => i.fetch_status === "pending").length;
   plan.triage.stale = raw.filter(i => Date.now() - Date.parse(i.created_at) >= staleDays() * 86400000 && !cards.some(c => c.cluster_id === i.cluster_id && c.status === "ready")).length;
   plan.items = buildPlanItems({ review: reviewView(dayEndMs(date)), priorities, cards, now: dayEndMs(date), staleDays: staleDays() }, plan.caps, store.read(date) ?? previous);
   plan.status = "ready";
  } catch { plan.status = "failed"; plan.error = "plan_build_failed"; }
  store.write(plan); return plan;
 };
 worker.activeDate = date; worker.running = pass().finally(() => { worker.running = undefined; worker.activeDate = undefined; }); return worker.running;
}
function schedule(date: string, trigger: DailyPlan["trigger"], options = {}) { void runDailyPlan(date, trigger, options).catch(() => {}); }
export function startDailyPlanner() {
 if (worker.started) return; worker.started = true;
 const tick = async () => {
  const now = Date.now(), today = planDate(now, timezone());
  const needs = (date: string) => { const p = store.read(date); return !p || ((p.status === "failed" || p.status === "building") && now - Date.parse(p.built_at) > 3600000); };
  if (needs(today)) await runDailyPlan(today, "catch_up");
  const raw = process.env.LH_PLAN_TIME ?? "23:30", time = /^([01]\d|2[0-3]):[0-5]\d$/.test(raw) ? raw : "23:30";
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: timezone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const tomorrow = planDate(Date.parse(`${today}T12:00:00+08:00`) + 86400000, timezone());
  if (local >= time && needs(tomorrow)) await runDailyPlan(tomorrow, "nightly");
 };
 setTimeout(() => { void tick().catch(() => {}); }, 60000).unref();
 setInterval(() => { void tick().catch(() => {}); }, 600000).unref();
}
function requestDate(req: Request, date?: unknown) { const value = date ?? new URL(req.url).searchParams.get("date") ?? planDate(Date.now(), timezone()); if (typeof value !== "string" || !validPlanDate(value)) throw new Error("invalid_date"); return value; }
export function dailyPlanResponse(req: Request) {
 try {
  const date = requestDate(req), plan = store.read(date);
  if (!plan) { schedule(date, "catch_up"); return Response.json({ spoken: "今天的计划正在准备，一分钟后再问我", data: { date, status: "building" } }); }
  const review = reviewView(), priorities = teachingPriorities(), cards = currentCards(priorities), merged = mergeLiveStatus(plan, { review, priorities, cards });
  const open = merged.items.filter(i => i.status === "open"), teaches = open.filter(i => i.kind === "teach");
  const spoken = plan.status === "building" ? "今天的计划正在准备，一分钟后再问我" : plan.status === "failed" ? "计划暂时没准备好，可以让我重新排计划" : `今天有 ${open.filter(i => i.kind === "review").length} 道到期复习，要讲 ${teaches.length} 个主题${teaches.length ? `：${teaches.map(i => i.title).join("、")}` : ""}，还有 ${open.filter(i => i.kind === "inbox_followup").length} 件收件箱的事。${open.length ? "按计划开始吧？" : "今天计划已完成。"}`;
  return Response.json({ spoken, data: { ...merged, live: { due_now: review.dueReviews.length + review.dueNew.length, new_ready_cards: cards.filter(c => c.status === "ready" && Date.parse(c.created_at) > Date.parse(plan.built_at) && !plan.items.some(i => i.kind === "teach" && i.refs.cluster_id === c.cluster_id && i.refs.cluster_version === c.cluster_version)).slice(0,2).map(c => ({ cluster_id: c.cluster_id, cluster_version: c.cluster_version, title: priorities.clusters.find(x => x.cluster_id === c.cluster_id)?.summary })) } } }, { headers: { "Cache-Control": "no-store" } });
 } catch { return Response.json({ spoken: "计划读取失败", data: { error: "plan_read_failed" } }, { status: 400 }); }
}
export async function runPlanRequest(req: Request) {
 try { const body = await req.json(), date = requestDate(req, body.date); const caps: Partial<PlanCaps> = {}; for (const key of ["reviews", "teach", "followups"] as const) { if (body.caps?.[key] !== undefined) { if (!Number.isSafeInteger(body.caps[key]) || body.caps[key] < 0) throw new Error(); caps[key] = body.caps[key]; } }
  if (body.skip_triage !== undefined && typeof body.skip_triage !== "boolean") throw new Error();
  schedule(date, "manual", { skip_triage: body.skip_triage, caps }); return Response.json({ spoken: "好的，正在重新排计划", data: { date, status: "building" } }, { status: 202 });
 } catch { return Response.json({ data: { error: "invalid_plan_request" } }, { status: 400 }); }
}
export async function updatePlanItemRequest(req: Request) {
 try { const body = await req.json(), date = requestDate(req, body.date); if (!["open", "done", "skipped"].includes(body.status) || (body.note !== undefined && typeof body.note !== "string")) throw new Error();
  const plan = store.read(date), item = plan?.items.find(i => i.item_id === body.item_id); if (!plan || !item) return Response.json({ data: { error: "item_not_found" } }, { status: 404 });
  item.status = body.status as PlanItemStatus; item.status_at = new Date().toISOString(); if (body.note !== undefined) item.note = body.note; store.write(plan);
  return Response.json({ spoken: "已更新计划", data: item });
 } catch { return Response.json({ data: { error: "invalid_plan_item" } }, { status: 400 }); }
}
