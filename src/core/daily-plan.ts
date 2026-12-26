import type { ReviewItem, ReviewSnapshot } from "./review.ts";
import type { TeachingPriorities } from "./capture.ts";
import type { LearningCard } from "./learning-card.ts";
import { clusterVersion } from "./learning-card.ts";
export { planTodayActions } from "./time-budget-router.ts";
export type {
	TodayAction,
	TodayActionKind,
	TodayActionsResponse,
	TodayActionPlanningInput,
	TodayBudgetMinutes,
} from "./time-budget-router.ts";
export type PlanItemKind = "review" | "teach" | "inbox_followup";
export type PlanItemStatus = "open" | "done" | "skipped";
export interface PlanCaps { reviews: number; teach: number; followups: number }
export interface PlanItem {
 item_id: string; kind: PlanItemKind; order: number; title: string; reason: string;
 refs: { prop_ids?: string[]; ticket_id?: string; cluster_id?: string; cluster_version?: string; inbox_ids?: string[]; node_ids?: string[] };
 due?: string; retrievability?: number; status: PlanItemStatus; status_at?: string; note?: string;
 manual?: true; edited_title?: string; trashedAt?: string;
}
// Automatic items keep a tombstone after purging, so rebuilding cannot bring them back.
export const PURGED_PLAN_ITEM = "purged";
export interface DailyPlan {
 version: 1; date: string; timezone: string; status: "building" | "ready" | "failed";
 trigger: "nightly" | "catch_up" | "manual"; built_at: string; caps: PlanCaps;
 triage: { organizer: string; clusters: number; research: { status: string; ready: number; pending: number }; unprocessed: number; pending_fetch: number; stale: number };
 items: PlanItem[]; error?: string; custom_order?: true;
}
export function planTimezone(tz = "Asia/Shanghai") { try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(); return tz; } catch { return "Asia/Shanghai"; } }
export function planDate(now: number = Date.now(), tz = "Asia/Shanghai") { return new Intl.DateTimeFormat("en-CA", { timeZone: planTimezone(tz), year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now)); }
export function validPlanDate(date: string) { return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date; }
export function dayEndMs(date: string) { return Date.parse(`${date}T23:59:59.999+08:00`); }
export function readCaps(env: Readonly<Record<string, string | undefined>>): PlanCaps {
 const n = (key: string, fallback: number) => { const v = env[key]?.trim(); const x = v ? Number(v) : NaN; return Number.isSafeInteger(x) && x >= 0 ? x : fallback; };
 return { reviews: n("LH_PLAN_MAX_REVIEWS", 20), teach: n("LH_PLAN_MAX_TEACH", 2), followups: n("LH_PLAN_MAX_FOLLOWUPS", 3) };
}
export interface PlanInputs { review: ReviewSnapshot; priorities: TeachingPriorities; cards: LearningCard[]; now: number; staleDays: number }
export function reviewReason(item: ReviewItem, now: number, names: Map<string, string>) {
 if (item.confusionWith?.length) return `上次和「${item.confusionWith.map(id => names.get(id) ?? id).join("、")}」搞混了，一起练`;
 if (!item.reps) return "新知识点，第一次复习";
 const days = Math.max(0, Math.floor((now - Date.parse(item.due)) / 86400000));
 return `${days ? `已过期 ${days} 天` : "今天到期"}${item.retrievability === undefined ? "" : `，记得率约 ${Math.round(item.retrievability * 100)}%`}`;
}
function researchReason(card: LearningCard | undefined): string | undefined {
 if (!card?.errors?.length) return undefined;
 if (card.status === "pending") return `学习卡生成失败：${card.errors.join("；")}`;
 return `学习卡已备好，研究遇到问题：${card.errors.join("；")}`;
}
export function buildPlanItems(input: PlanInputs, caps: PlanCaps, previous?: DailyPlan): PlanItem[] {
 const { review, priorities, cards, now, staleDays } = input, items: PlanItem[] = [];
 const oldItems = previous?.items ?? [];
 const oldById = new Map(oldItems.map(item => [item.item_id, item]));
 const active = (id: string) => !oldById.get(id)?.trashedAt;
 const names = new Map(review.scheduled.map(x => [x.id, x.name]));
 const add = (item: Omit<PlanItem, "order" | "status">) => items.push({ ...item, order: items.length + 1, status: "open" });
 const sort = (a: ReviewItem, b: ReviewItem) => Date.parse(a.due) - Date.parse(b.due) || (a.retrievability ?? 1) - (b.retrievability ?? 1) || a.id.localeCompare(b.id);
 const reviews = [...[...review.dueReviews].sort(sort), ...[...review.dueNew].sort(sort)].filter(x => x.routing !== "teaching" && active(`review:${x.id}`)).slice(0, caps.reviews);
 for (const r of reviews) add({ item_id: `review:${r.id}`, kind: "review", title: r.name, reason: reviewReason(r, now, names), refs: { prop_ids: [r.id] }, due: r.due, retrievability: r.retrievability });
 const reviewed = new Set(reviews.map(x => x.id)), severity = { high: 0, medium: 1, low: 2 }, cn = { high: "高", medium: "中", low: "低" };
 let taught = 0;
 for (const t of [...priorities.needsTeaching].filter(t => !t.status || t.status === "open").sort((a,b) => severity[a.severity] - severity[b.severity] || a.created_at.localeCompare(b.created_at))) {
  if (taught >= caps.teach) break;
  if (!active(`teach:ticket:${t.ticket_id}`)) continue;
  add({ item_id: `teach:ticket:${t.ticket_id}`, kind: "teach", title: t.prop_ids.map(id => names.get(id) ?? id).join("、"), reason: `你说过“没懂”（严重度：${cn[t.severity]}），需要重讲`, refs: { ticket_id: t.ticket_id, prop_ids: t.prop_ids } }); taught++;
 }
 const clusters = priorities.clusters ?? [];
 for (const card of cards) {
  if (taught >= caps.teach) break;
  const c = clusters.find(c => c.cluster_id === card.cluster_id);
  if (card.status !== "ready" || !c || c.status !== "open" || !active(`teach:card:${c.cluster_id}`) || (card.linked_node_ids.length > 0 && card.linked_node_ids.every(id => reviewed.has(id)))) continue;
  add({ item_id: `teach:card:${c.cluster_id}`, kind: "teach", title: c.summary, reason: researchReason(card) ?? `学习卡已备好：收件箱里 ${c.item_count} 条相关内容`, refs: { cluster_id: c.cluster_id, cluster_version: card.cluster_version, node_ids: c.linked_node_ids, inbox_ids: c.item_ids } }); taught++;
 }
 let follows = 0;
 for (const c of clusters.filter(c => c.status === "open")) {
  if (follows >= caps.followups) break;
  if (!active(`inbox:${c.cluster_id}`)) continue;
  const card = cards.find(card => card.cluster_id === c.cluster_id), captured = priorities.inbox.filter(i => c.item_ids.includes(i.inbox_id));
  const age = Math.max(0, ...captured.map(i => Math.floor((now - Date.parse(i.created_at)) / 86400000)));
  if (card?.status === "ready") continue;
  const pendingReason = card?.reason;
  const reasons = [researchReason(card) ?? (pendingReason === "daily_cap" ? "学习卡还没生成（今天额度用完了），明晚再试" : pendingReason === "model_unavailable" ? "学习卡还没生成（研究模型暂不可用），稍后再试" : pendingReason === "generation_failed" ? "学习卡生成失败，稍后再试" : "学习卡还没生成，稍后再试")];
  if (captured.some(i => i.fetch_status === "pending")) reasons.push("链接还没抓取");
  if (age >= staleDays) reasons.push(`放了 ${age} 天还没整理，要不要保留？`);
  add({ item_id: `inbox:${c.cluster_id}`, kind: "inbox_followup", title: c.summary, reason: reasons.join("；"), refs: { cluster_id: c.cluster_id, cluster_version: clusterVersion(c, priorities.inbox), inbox_ids: c.item_ids, node_ids: c.linked_node_ids } }); follows++;
 }
 const rebuilt = items.map(item => {
  const old = oldById.get(item.item_id);
  if (!old) return item;
  return {
   ...item,
   ...(old.status_at ? { status: old.status, status_at: old.status_at, note: old.note } : {}),
   ...(old.edited_title === undefined ? {} : { edited_title: old.edited_title }),
  };
 });
 const regenerated = new Set(items.map(item => item.item_id));
 const next = [...rebuilt, ...oldItems.filter(item =>
  !regenerated.has(item.item_id) && (item.manual || item.edited_title !== undefined || item.trashedAt),
 )];
 if (!previous?.custom_order) return next;
 return next.sort((a, b) => (oldById.get(a.item_id)?.order ?? Infinity) - (oldById.get(b.item_id)?.order ?? Infinity))
  .map((item, index) => ({ ...item, order: index + 1 }));
}
export function mergeLiveStatus(plan: DailyPlan, live: { review: ReviewSnapshot; priorities: TeachingPriorities; cards: LearningCard[] }): DailyPlan {
 return { ...plan, items: plan.items.map(item => {
  if (item.manual || item.trashedAt || item.status_at) return item;
  const card = live.cards.find(card => card.cluster_id === item.refs.cluster_id);
  let reason = item.reason;
  if (item.kind === "inbox_followup" || (item.kind === "teach" && card?.status === "ready")) {
   reason = researchReason(card) ?? (item.kind === "inbox_followup" && card?.status === "ready" ? "学习卡已备好" : item.reason);
  }
  const done = item.kind === "review" ? live.review.scheduled.some(r => item.refs.prop_ids?.includes(r.id) && r.lastReview && Date.parse(r.lastReview) > Date.parse(plan.built_at))
   : item.refs.ticket_id ? !live.priorities.needsTeaching.some(t => t.ticket_id === item.refs.ticket_id && (!t.status || t.status === "open"))
   : item.kind === "teach" ? live.priorities.clusters?.some(c => c.cluster_id === item.refs.cluster_id && c.status === "resolved")
   : card?.status === "ready";
  return { ...item, reason, ...(done ? { status: "done" as const } : {}) };
 }) };
}

export interface ClassifiedPlanItems {
 dueNowReviews: PlanItem[];
 dueNowNew: PlanItem[];
 laterTodayReviews: PlanItem[];
 otherPlanReviews: PlanItem[];
 teachItems: PlanItem[];
 followupItems: PlanItem[];
 manualItems: PlanItem[];
}

/** Separate open plan items against the live FSRS snapshot so due-now reviews,
 *  later-today reviews, teaching cards, inbox followups, and manual todos never get conflated. */
export function classifyPlanReviewItems(
 items: readonly PlanItem[],
 review: Pick<ReviewSnapshot, "dueReviews" | "dueNew">,
 nowMs: number = Date.now(),
): ClassifiedPlanItems {
 const dueReviewsSet = new Set(review.dueReviews.map(item => item.id));
 const dueNewSet = new Set(review.dueNew.map(item => item.id));
 const result: ClassifiedPlanItems = {
  dueNowReviews: [],
  dueNowNew: [],
  laterTodayReviews: [],
  otherPlanReviews: [],
  teachItems: [],
  followupItems: [],
  manualItems: [],
 };
 for (const item of items) {
  if (item.trashedAt || item.status !== "open") continue;
  if (item.manual) {
   result.manualItems.push(item);
   continue;
  }
  if (item.kind === "review") {
   const props = item.refs.prop_ids ?? [];
   if (props.some(id => dueReviewsSet.has(id))) result.dueNowReviews.push(item);
   else if (props.some(id => dueNewSet.has(id))) result.dueNowNew.push(item);
   else if (item.due && Date.parse(item.due) > nowMs) result.laterTodayReviews.push(item);
   else result.otherPlanReviews.push(item);
  } else if (item.kind === "teach") {
   result.teachItems.push(item);
  } else {
   result.followupItems.push(item);
  }
 }
 return result;
}
