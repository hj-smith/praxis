/**
 * Spaced review read model (fork feature, 2026-11-09): the FSRS snapshot
 * over the graph, transcripts and companion ledger using saved parameters.
 * Profile fitting remains in learnerProfileView/refit, off the review path.
 *
 * Also hosts the unified daily wrapup, weekly review (same on-time & due-count
 * formulas as `/progress` and `/today`), and personal goals HTTP handlers so
 * `app/api/**` routes consume them via the `@/src/server` barrel.
 */

import {
	buildPlanItems,
	classifyPlanReviewItems,
	dayEndMs,
	mergeLiveStatus,
	planDate,
	validPlanDate,
	type PlanItemKind,
} from "../core/daily-plan.ts";
import {
	dueGoalReminders,
	PERSONAL_GOAL_TEMPLATES,
	shanghaiClock,
	toPersonalGoalView,
	type CreatePersonalGoalInput,
	type UpdatePersonalGoalInput,
} from "../core/personal-goals.ts";
import {
	isOverconfidentReview,
	onTimeStats,
	reviewDueBreakdown,
	shanghaiWeekWindow,
	weeklyOnTimeMetrics,
	type ReviewEvent,
	type ReviewSnapshot,
} from "../core/review.ts";
import { captureStore } from "../store/capture.ts";
import { companionReviewStore } from "../store/companion-review.ts";
import { personalGoalsStore } from "../store/personal-goals.ts";
import { teachingPriorities } from "./capture.ts";
import { store as dailyPlanStore } from "./daily-plan.ts";
import { currentCards } from "./inbox-research.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";

export function reviewView(
	nowMs: number = Date.now(),
	locale?: string | null,
	acceptLanguage?: string | null,
): ReviewSnapshot {
	return scheduledEvidence(reviewEvidence(locale, acceptLanguage), nowMs);
}

const SHANGHAI_TZ = "Asia/Shanghai";
const startOfShanghaiDay = (date: string) => Date.parse(`${date}T00:00:00+08:00`);
const shiftShanghaiDay = (date: string, days: number) => planDate(startOfShanghaiDay(date) + days * 86400000);

function parseQueryDate(req: Request, key: string, now: number): string | null {
	const date = new URL(req.url).searchParams.get(key) ?? planDate(now);
	return validPlanDate(date) ? date : null;
}

function summarizeReviewEvents(events: ReviewEvent[]) {
	const xueban = events.filter((e) => e.source === "xueban").length;
	const web = events.filter((e) => e.source === "xueban" && e.client === "web").length;
	const mobile = events.filter((e) => e.source === "xueban" && e.client === "mobile").length;
	const again = events.filter((e) => e.grade === 1).length;
	return {
		count: events.length,
		by_source: { desktop: events.length - xueban, xueban },
		by_client: { xueban: xueban - web - mobile, web, ...(mobile ? { mobile } : {}) },
		again,
		again_rate: events.length ? again / events.length : null,
	};
}

/** Unified `/api/plan/wrapup`: authoritative live FSRS due breakdown (`dueReviews + dueNew`),
 *  separated cleanly from later-today scheduled items and non-FSRS plan tasks. */
export function unifiedDailyWrapupResponse(req: Request, now: number = Date.now()) {
	const date = parseQueryDate(req, "date", now);
	if (!date) return Response.json({ data: { error: "invalid_date" } }, { status: 400 });
	const review = reviewView(now);
	const priorities = teachingPriorities();
	const cards = currentCards(priorities);
	const saved = dailyPlanStore.read(date);
	const plan = saved ? mergeLiveStatus(saved, { review, priorities, cards }) : null;
	const by_kind: Record<PlanItemKind, { done: number; skipped: number; open: number }> = {
		review: { done: 0, skipped: 0, open: 0 },
		teach: { done: 0, skipped: 0, open: 0 },
		inbox_followup: { done: 0, skipped: 0, open: 0 },
	};
	for (const item of plan?.items ?? []) by_kind[item.kind][item.status]++;
	const reviews_today = summarizeReviewEvents(
		review.events.filter((e) => e.at >= startOfShanghaiDay(date) && e.at <= dayEndMs(date)),
	);
	const inbox = captureStore.readPriorities().inbox.filter(
		(i) => !i.duplicate_of && Date.parse(i.created_at) >= startOfShanghaiDay(date) && Date.parse(i.created_at) <= dayEndMs(date),
	);
	const tomorrow = shiftShanghaiDay(date, 1);
	const next = dailyPlanStore.read(tomorrow);
	const due = reviewDueBreakdown(review);
	const classified = plan ? classifyPlanReviewItems(plan.items, review, now) : null;
	const laterToday = classified?.laterTodayReviews.length ?? 0;
	const mobile = reviews_today.by_client.mobile ? `、手机 ${reviews_today.by_client.mobile} 道` : "";
	const reviewIntro = reviews_today.count
		? `今天复习了 ${reviews_today.count} 道，学伴 ${reviews_today.by_client.xueban} 道、网页 ${reviews_today.by_client.web} 道${mobile}，重来 ${reviews_today.again} 道。`
		: "今天还没有复习记录。";
	const dueSentence = due.dueTotal > 0
		? `当前共有 ${due.dueTotal} 道到期复习（已学到期 ${due.dueReviews} 道、今日新学 ${due.dueNew} 道）${laterToday > 0 ? `，今日稍后还将到期 ${laterToday} 道` : ""}`
		: `目前没有到期复习${laterToday > 0 ? `（今日稍后将到期 ${laterToday} 道）` : ""}`;
	const planOther = plan && (by_kind.teach.open > 0 || by_kind.inbox_followup.open > 0)
		? `，计划另有 ${by_kind.teach.open} 个待学主题${by_kind.inbox_followup.open ? `、${by_kind.inbox_followup.open} 件收件箱跟进` : ""}`
		: "";
	const suggestion = due.dueTotal > 0
		? (due.dueTotal <= 15
			? `；大约 ${due.dueTotal} 分钟，要做吗？`
			: "；先做 10 道，大约 10 分钟？")
		: "。";
	const spoken = `${reviewIntro}${dueSentence}${planOther}${suggestion}`;
	return Response.json(
		{
			spoken,
			data: {
				date,
				timezone: SHANGHAI_TZ,
				plan: plan
					? {
						status: plan.status,
						by_kind,
						open_items: plan.items.filter((i) => i.status === "open").slice(0, 5).map((i) => ({
							item_id: i.item_id,
							kind: i.kind,
							title: i.title,
						})),
					}
					: null,
				reviews_today,
				due_now: due.dueTotal,
				due_reviews_now: due.dueReviews,
				due_new_now: due.dueNew,
				new_backlog: due.newBacklog,
				later_today_reviews: laterToday,
				inbox_today: {
					count: inbox.length,
					items: inbox.slice(0, 5).map((i) => ({ inbox_id: i.inbox_id, kind: i.kind, title: i.title })),
				},
				tomorrow: { date: tomorrow, status: next?.status ?? "not_built", builds_at: "23:30" },
			},
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}

/** Unified `/api/review/weekly`: uses the exact same `weeklyOnTimeMetrics` function
 *  as `review.stats.onTimeReviews / review.stats.scheduledReviews` on `/progress`. */
export function unifiedWeeklyReviewResponse(req: Request, now: number = Date.now()) {
	const end_date = parseQueryDate(req, "week_end", now);
	if (!end_date) return Response.json({ data: { error: "invalid_date" } }, { status: 400 });
	const window = shanghaiWeekWindow(now, end_date);
	const start_date = window.startDate;
	const start = window.startMs;
	const end = window.endMs;
	const review = reviewView(now);
	const priorities = teachingPriorities();
	const cards = currentCards(priorities);
	const events = review.events.filter((e) => e.at >= start && e.at < end);
	const names = new Map(review.scheduled.map((i) => [i.id, i.name]));
	const on_time = weeklyOnTimeMetrics(review, now, end_date);
	const previous = onTimeStats(review.dueLog, start - 7 * 86400000, start, now);
	const confident = events.filter((e) => e.confidence !== undefined && e.confidence >= 70);
	const wrong = confident.filter(isOverconfidentReview);
	const answers = [
		...new Map(
			[...events, ...companionReviewStore.supersededEvents().filter((e) => e.at >= start && e.at < end)]
				.filter((e) => e.confidence !== undefined && typeof e.correct === "boolean")
				.map((e) => [JSON.stringify([e.chatId, e.concludeCallId]), e]),
		).values(),
	];
	const confidentAnswers = answers.filter((e) => e.confidence! >= 70);
	const confidentWrong = confidentAnswers.filter((e) => !e.correct);
	const enough = answers.length >= 10;
	const brier = enough
		? answers.reduce((sum, e) => sum + (e.confidence! / 100 - Number(e.correct)) ** 2, 0) / answers.length
		: null;
	const calibrationSpoken = enough
		? `校准分 ${brier!.toFixed(2)}（越低越好，0.25 相当于瞎猜）；说有把握的 ${confidentAnswers.length} 次里错了 ${confidentWrong.length} 次。`
		: `说了把握程度的回答只有 ${answers.length} 次，至少 10 次才算校准度。`;
	const uniqueWrong = [...new Map(wrong.toReversed().map((e) => [e.nodeId, e])).values()];
	const firsts = new Map<string, number>();
	for (const event of review.events) if (!firsts.has(event.nodeId)) firsts.set(event.nodeId, event.at);
	const counts = summarizeReviewEvents(events);
	const inbox = priorities.inbox
		.filter((i) => !i.duplicate_of && i.status !== "resolved")
		.sort((a, b) => Number(!["question", "confusion"].includes(a.kind)) - Number(!["question", "confusion"].includes(b.kind)));
	const plan_days = Array.from({ length: 7 }, (_, offset) => {
		const date = shiftShanghaiDay(start_date, offset);
		const saved = dailyPlanStore.read(date);
		if (!saved) return { date, status: "none", items: 0, done: 0, skipped: 0, open: 0 };
		const merged = mergeLiveStatus(saved, { review, priorities, cards });
		const items = merged.items.map((item, index) => {
			const original = saved.items[index]!;
			if (item.kind !== "review" || original.status_at) return item;
			const done = review.events.some(
				(e) => item.refs.prop_ids?.includes(e.nodeId) && e.at >= Date.parse(saved.built_at) && e.at <= dayEndMs(date),
			);
			return { ...item, status: done ? "done" : original.status };
		});
		return {
			date,
			status: saved.status,
			items: items.length,
			done: items.filter((i) => i.status === "done").length,
			skipped: items.filter((i) => i.status === "skipped").length,
			open: items.filter((i) => i.status === "open").length,
		};
	});
	const suggested_lessons = buildPlanItems({ review, priorities, cards, now, staleDays: 14 }, { reviews: 0, teach: 2, followups: 0 })
		.filter((i) => i.kind === "teach")
		.slice(0, 2)
		.map((i) => ({ item_id: i.item_id, title: i.title, reason: i.reason, refs: i.refs }));
	const question = "下周想在电脑上学哪 1～2 节？";
	const mobile = counts.by_client.mobile ? `、手机 ${counts.by_client.mobile} 道` : "";
	const onTimeSentence = on_time.rate === null
		? "还没有可计算的到期按时率。"
		: `本周到期应复习 ${on_time.total} 次，按时完成 ${on_time.on_time} 次（按时率 ${Math.round(on_time.rate * 100)}%，目标 80%）。`;
	const spoken = `${counts.count ? `这周复习了 ${counts.count} 道，学伴 ${counts.by_client.xueban} 道、网页 ${counts.by_client.web} 道${mobile}。` : "这周还没有记录。"}${onTimeSentence}有把握却答错 ${wrong.length} 次。${calibrationSpoken}${question}`;
	return Response.json(
		{
			spoken,
			data: {
				week: { start_date, end_date, timezone: SHANGHAI_TZ },
				on_time: {
					...on_time,
					target: 0.8,
					overdue_backlog: review.dueReviews.filter((i) => Date.parse(i.due) < start).length,
				},
				previous_week: { rate: previous.rate, on_time: previous.on_time, late: previous.late, missed: previous.missed },
				reviews: {
					count: counts.count,
					by_source: counts.by_source,
					by_client: counts.by_client,
					again_rate: counts.again_rate,
					new_started: [...firsts.values()].filter((at) => at >= start && at < end).length,
				},
				calibration: {
					answers_with_confidence: answers.length,
					brier,
					confident_answers: confidentAnswers.length,
					confident_wrong_answers: confidentWrong.length,
					confident_wrong_ratio: confidentAnswers.length ? confidentWrong.length / confidentAnswers.length : null,
					enough_data: enough,
					min_answers: 10,
					confident: confident.length,
					confident_wrong: wrong.length,
					items: uniqueWrong.slice(0, 10).map((e) => ({
						prop_id: e.nodeId,
						title: names.get(e.nodeId) ?? e.nodeId,
						at: e.at,
						source: e.source ?? "practice",
					})),
				},
				needs_teaching: priorities.needsTeaching
					.filter((t) => !t.status || t.status === "open")
					.map((t) => ({
						ticket_id: t.ticket_id,
						titles: t.prop_ids.map((id) => names.get(id) ?? id),
						severity: t.severity,
						created_at: t.created_at,
					})),
				inbox_open: {
					count: inbox.length,
					items: inbox.slice(0, 10).map((i) => ({ inbox_id: i.inbox_id, kind: i.kind, title: i.title, created_at: i.created_at })),
				},
				plan_days,
				suggested_lessons,
				question,
			},
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}

/** `/api/goals`: CRUD, check-in, soft trash/restore, and proactive daily reminder persistence. */
export async function personalGoalsResponse(
	req: Request,
	method: "GET" | "POST",
	now: number = Date.now(),
	store = personalGoalsStore,
) {
	const clock = shanghaiClock(now);
	const buildPayload = (includeTrashed: boolean, extra: Record<string, unknown> = {}) => {
		const rawGoals = store.list({ includeTrashed });
		const goals = rawGoals.map((goal) => toPersonalGoalView(goal, now));
		const dueReminders = dueGoalReminders(rawGoals, now).map((goal) => toPersonalGoalView(goal, now));
		return {
			today: clock.date,
			nowTime: clock.time,
			dayOfWeek: clock.dayOfWeek,
			goals,
			dueReminders,
			templates: PERSONAL_GOAL_TEMPLATES,
			...extra,
		};
	};

	try {
		if (method === "GET") {
			const includeTrashed = new URL(req.url).searchParams.get("include_trashed") === "1";
			return Response.json(buildPayload(includeTrashed), { headers: { "Cache-Control": "no-store" } });
		}
		let body: Record<string, unknown>;
		try {
			body = (await req.json()) as Record<string, unknown>;
		} catch {
			return Response.json({ error: "invalid_json" }, { status: 400 });
		}
		const action = typeof body.action === "string" ? body.action : "create";
		const includeTrashed = body.include_trashed !== false;

		switch (action) {
			case "create": {
				let input: CreatePersonalGoalInput;
				if (typeof body.templateId === "string") {
					const tpl = PERSONAL_GOAL_TEMPLATES.find((item) => item.id === body.templateId);
					if (!tpl) return Response.json({ error: "template_not_found" }, { status: 404 });
					input = {
						title: typeof body.title === "string" && body.title.trim() ? body.title : tpl.title,
						category: tpl.category,
						reminderTime: typeof body.reminderTime === "string" && body.reminderTime.trim() ? body.reminderTime : tpl.reminderTime,
						repeat: tpl.repeat,
						daysOfWeek: [...tpl.daysOfWeek],
						note: typeof body.note === "string" ? body.note : tpl.note,
						actionKind: tpl.actionKind,
						...(tpl.actionTarget ? { actionTarget: tpl.actionTarget } : {}),
						reminderEnabled: true,
					};
				} else {
					input = body as unknown as CreatePersonalGoalInput;
				}
				const goal = store.create(input, now);
				return Response.json(
					buildPayload(includeTrashed, { goal: toPersonalGoalView(goal, now) }),
					{ status: 201, headers: { "Cache-Control": "no-store" } },
				);
			}
			case "update": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_goal: id" }, { status: 400 });
				const updated = store.update(body.id, body as UpdatePersonalGoalInput, now);
				if (!updated) return Response.json({ error: "goal_not_found" }, { status: 404 });
				return Response.json(
					buildPayload(includeTrashed, { goal: toPersonalGoalView(updated, now) }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "pause":
			case "resume":
			case "toggle_pause": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_goal: id" }, { status: 400 });
				const paused = action === "pause" ? true : action === "resume" ? false : undefined;
				const updated = store.togglePause(body.id, paused, now);
				if (!updated) return Response.json({ error: "goal_not_found" }, { status: 404 });
				return Response.json(
					buildPayload(includeTrashed, { goal: toPersonalGoalView(updated, now) }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "checkin": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_goal: id" }, { status: 400 });
				const done = typeof body.done === "boolean" ? body.done : true;
				const date = typeof body.date === "string" ? body.date : undefined;
				const updated = store.checkin(body.id, date, done, now);
				if (!updated) return Response.json({ error: "goal_not_found" }, { status: 404 });
				return Response.json(
					buildPayload(includeTrashed, { goal: toPersonalGoalView(updated, now) }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "ack_reminder": {
				const ids = Array.isArray(body.ids)
					? body.ids.filter((id): id is string => typeof id === "string")
					: typeof body.id === "string" ? [body.id] : [];
				if (ids.length === 0) return Response.json({ error: "invalid_goal: ids" }, { status: 400 });
				const date = typeof body.date === "string" ? body.date : undefined;
				const reminded = store.markReminded(ids, date, now).map((goal) => toPersonalGoalView(goal, now));
				return Response.json(
					buildPayload(includeTrashed, { reminded }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "trash": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_goal: id" }, { status: 400 });
				const trashed = store.trash(body.id, now);
				if (!trashed) return Response.json({ error: "goal_not_found" }, { status: 404 });
				return Response.json(
					buildPayload(includeTrashed, { goal: toPersonalGoalView(trashed, now) }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "restore": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_goal: id" }, { status: 400 });
				const restored = store.restore(body.id, now);
				if (!restored) return Response.json({ error: "goal_not_found" }, { status: 404 });
				return Response.json(
					buildPayload(includeTrashed, { goal: toPersonalGoalView(restored, now) }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "purge": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_goal: id" }, { status: 400 });
				const removed = store.purge(body.id);
				if (!removed) return Response.json({ error: "goal_not_found" }, { status: 404 });
				return Response.json(
					buildPayload(includeTrashed, { purgedId: body.id }),
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			default:
				return Response.json({ error: "invalid_goal: action" }, { status: 400 });
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const status = message.startsWith("invalid_goal") || message === "goal_not_trashed" ? 400 : 500;
		return Response.json({ error: message }, { status });
	}
}
