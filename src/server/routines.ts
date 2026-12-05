import { companionReviewStore } from "../store/companion-review.ts";
import { buildPlanItems, dayEndMs, mergeLiveStatus, planDate, validPlanDate, type PlanItemKind } from "../core/daily-plan.ts";
import { isOverconfidentReview, onTimeStats, type ReviewEvent } from "../core/review.ts";
import { captureStore } from "../store/capture.ts";
import { store } from "./daily-plan.ts";
import { reviewView } from "./review.ts";
import { teachingPriorities } from "./capture.ts";
import { currentCards } from "./inbox-research.ts";

const timezone = "Asia/Shanghai";
const startOf = (date: string) => Date.parse(`${date}T00:00:00+08:00`);
const shift = (date: string, days: number) => planDate(startOf(date) + days * 86400000);
function requestDate(req: Request, key: string) {
 const date = new URL(req.url).searchParams.get(key) ?? planDate();
 return validPlanDate(date) ? date : null;
}
function reviewCounts(events: ReviewEvent[]) {
 const xueban = events.filter(e => e.source === "xueban").length;
 const web = events.filter(e => e.source === "xueban" && e.client === "web").length;
 const mobile = events.filter(e => e.source === "xueban" && e.client === "mobile").length;
 const again = events.filter(e => e.grade === 1).length;
 return { count: events.length, by_source: { desktop: events.length - xueban, xueban }, by_client: { xueban: xueban - web - mobile, web, ...(mobile ? { mobile } : {}) }, again, again_rate: events.length ? again / events.length : null };
}
const json = (spoken: string, data: unknown) => Response.json({ spoken, data }, { headers: { "Cache-Control": "no-store" } });

export function dailyWrapupResponse(req: Request) {
 const date = requestDate(req, "date");
 if (!date) return Response.json({ data: { error: "invalid_date" } }, { status: 400 });
 const review = reviewView(), priorities = teachingPriorities(), cards = currentCards(priorities);
 const saved = store.read(date), plan = saved ? mergeLiveStatus(saved, { review, priorities, cards }) : null;
 const by_kind: Record<PlanItemKind, { done: number; skipped: number; open: number }> = {
  review: { done: 0, skipped: 0, open: 0 }, teach: { done: 0, skipped: 0, open: 0 }, inbox_followup: { done: 0, skipped: 0, open: 0 },
 };
 for (const item of plan?.items ?? []) by_kind[item.kind][item.status]++;
 const reviews_today = reviewCounts(review.events.filter(e => e.at >= startOf(date) && e.at <= dayEndMs(date)));
 const inbox = captureStore.readPriorities().inbox.filter(i => !i.duplicate_of && Date.parse(i.created_at) >= startOf(date) && Date.parse(i.created_at) <= dayEndMs(date));
 const tomorrow = shift(date, 1), next = store.read(tomorrow);
 const due_now = review.dueReviews.length + review.dueNew.length;
 const mobile = reviews_today.by_client.mobile ? `、手机 ${reviews_today.by_client.mobile} 道` : "";
 const spoken = `${reviews_today.count ? `今天复习了 ${reviews_today.count} 道，学伴 ${reviews_today.by_client.xueban} 道、网页 ${reviews_today.by_client.web} 道${mobile}，重来 ${reviews_today.again} 道。` : "今天还没有记录。"}${plan ? `计划还剩 ${by_kind.review.open} 道复习、${by_kind.teach.open} 个主题。` : "今天没有计划。"}${due_now ? (due_now <= 15 ? `还有 ${due_now} 道到期，大约 ${due_now} 分钟，要做吗？` : `还有 ${due_now} 道到期，先做 10 道，大约 10 分钟？`) : "目前没有到期题。"}`;
 return json(spoken, { date, timezone, plan: plan ? { status: plan.status, by_kind, open_items: plan.items.filter(i => i.status === "open").slice(0,5).map(i => ({ item_id: i.item_id, kind: i.kind, title: i.title })) } : null,
  reviews_today, due_now, due_reviews_now: review.dueReviews.length,
  inbox_today: { count: inbox.length, items: inbox.slice(0,5).map(i => ({ inbox_id: i.inbox_id, kind: i.kind, title: i.title })) },
  tomorrow: { date: tomorrow, status: next?.status ?? "not_built", builds_at: "23:30" } });
}

export function weeklyReviewResponse(req: Request) {
 const end_date = requestDate(req, "week_end");
 if (!end_date) return Response.json({ data: { error: "invalid_date" } }, { status: 400 });
 const now = Date.now(), start_date = shift(end_date, -6), start = startOf(start_date), end = dayEndMs(end_date) + 1;
 const review = reviewView(now), priorities = teachingPriorities(), cards = currentCards(priorities);
 const events = review.events.filter(e => e.at >= start && e.at < end);
 const names = new Map(review.scheduled.map(i => [i.id, i.name]));
 const on_time = onTimeStats(review.dueLog, start, end, now);
 const previous = onTimeStats(review.dueLog, start - 7 * 86400000, start, now);
 const confident = events.filter(e => e.confidence !== undefined && e.confidence >= 70), wrong = confident.filter(isOverconfidentReview);
 const answers = [...new Map([...events, ...companionReviewStore.supersededEvents().filter(e => e.at >= start && e.at < end)].filter(e => e.confidence !== undefined && typeof e.correct === "boolean").map(e => [JSON.stringify([e.chatId, e.concludeCallId]), e])).values()];
 const confidentAnswers = answers.filter(e => e.confidence! >= 70), confidentWrong = confidentAnswers.filter(e => !e.correct);
 const enough = answers.length >= 10, brier = enough ? answers.reduce((sum,e) => sum + (e.confidence! / 100 - Number(e.correct)) ** 2, 0) / answers.length : null;
 const calibrationSpoken = enough ? `校准分 ${brier!.toFixed(2)}（越低越好，0.25 相当于瞎猜）；说有把握的 ${confidentAnswers.length} 次里错了 ${confidentWrong.length} 次。` : `说了把握程度的回答只有 ${answers.length} 次，至少 10 次才算校准度。`;
 const uniqueWrong = [...new Map(wrong.toReversed().map(e => [e.nodeId, e])).values()];
 const firsts = new Map<string, number>();
 for (const event of review.events) if (!firsts.has(event.nodeId)) firsts.set(event.nodeId, event.at);
 const counts = reviewCounts(events);
 const inbox = priorities.inbox.filter(i => !i.duplicate_of && i.status !== "resolved").sort((a,b) => Number(!["question", "confusion"].includes(a.kind)) - Number(!["question", "confusion"].includes(b.kind)));
 const plan_days = Array.from({ length: 7 }, (_, offset) => {
  const date = shift(start_date, offset), saved = store.read(date);
  if (!saved) return { date, status: "none", items: 0, done: 0, skipped: 0, open: 0 };
  const merged = mergeLiveStatus(saved, { review, priorities, cards });
  const items = merged.items.map((item, index) => {
   const original = saved.items[index]!;
   if (item.kind !== "review" || original.status_at) return item;
   const done = review.events.some(e => item.refs.prop_ids?.includes(e.nodeId) && e.at >= Date.parse(saved.built_at) && e.at <= dayEndMs(date));
   return { ...item, status: done ? "done" : original.status };
  });
  return { date, status: saved.status, items: items.length, done: items.filter(i => i.status === "done").length, skipped: items.filter(i => i.status === "skipped").length, open: items.filter(i => i.status === "open").length };
 });
 const suggested_lessons = buildPlanItems({ review, priorities, cards, now, staleDays: 14 }, { reviews: 0, teach: 2, followups: 0 }).filter(i => i.kind === "teach").slice(0,2).map(i => ({ item_id: i.item_id, title: i.title, reason: i.reason, refs: i.refs }));
 const question = "下周想在电脑上学哪 1～2 节？";
 const mobile = counts.by_client.mobile ? `、手机 ${counts.by_client.mobile} 道` : "";
 const spoken = `${counts.count ? `这周复习了 ${counts.count} 道，学伴 ${counts.by_client.xueban} 道、网页 ${counts.by_client.web} 道${mobile}。` : "这周还没有记录。"}${on_time.rate === null ? "还没有可计算的到期按时率。" : `到期题按时率 ${Math.round(on_time.rate * 100)}%，目标 80%。` }有把握却答错 ${wrong.length} 次。${calibrationSpoken}${question}`;
 return json(spoken, { week: { start_date, end_date, timezone }, on_time: { ...on_time, target: 0.8, overdue_backlog: review.dueReviews.filter(i => Date.parse(i.due) < start).length },
  previous_week: { rate: previous.rate, on_time: previous.on_time, late: previous.late, missed: previous.missed },
  reviews: { count: counts.count, by_source: counts.by_source, by_client: counts.by_client, again_rate: counts.again_rate, new_started: [...firsts.values()].filter(at => at >= start && at < end).length },
  calibration: { answers_with_confidence: answers.length, brier, confident_answers: confidentAnswers.length, confident_wrong_answers: confidentWrong.length, confident_wrong_ratio: confidentAnswers.length ? confidentWrong.length / confidentAnswers.length : null, enough_data: enough, min_answers: 10, confident: confident.length, confident_wrong: wrong.length, items: uniqueWrong.slice(0,10).map(e => ({ prop_id: e.nodeId, title: names.get(e.nodeId) ?? e.nodeId, at: e.at, source: e.source ?? "practice" })) },
  needs_teaching: priorities.needsTeaching.filter(t => !t.status || t.status === "open").map(t => ({ ticket_id: t.ticket_id, titles: t.prop_ids.map(id => names.get(id) ?? id), severity: t.severity, created_at: t.created_at })),
  inbox_open: { count: inbox.length, items: inbox.slice(0,10).map(i => ({ inbox_id: i.inbox_id, kind: i.kind, title: i.title, created_at: i.created_at })) }, plan_days, suggested_lessons, question });
}
