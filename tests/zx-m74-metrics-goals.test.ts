import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import { classifyPlanReviewItems, dayEndMs, planDate, type DailyPlan } from "../src/core/daily-plan.ts";
import {
	dueGoalReminders,
	goalActionHref,
	goalStreak,
	isGoalDueForReminder,
	PERSONAL_GOAL_TEMPLATES,
	shanghaiClock,
} from "../src/core/personal-goals.ts";
import {
	reviewDueBreakdown,
	reviewSnapshotFromEvents,
	REVIEW_DEFAULTS,
	weeklyOnTimeMetrics,
	type ReviewEvent,
} from "../src/core/review.ts";
import { createPersonalGoalsStore } from "../src/store/personal-goals.ts";
import { createDailyPlanStore } from "../src/store/daily-plan.ts";
import { PATHS } from "../config.ts";
import { dailyPlanResponse } from "../src/server/daily-plan.ts";
import {
	personalGoalsResponse,
	reviewView,
	unifiedDailyWrapupResponse,
	unifiedWeeklyReviewResponse,
} from "../src/server/review.ts";
import { GET as getQuickReviewRoute } from "../app/api/review/quick/route.ts";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";

const DAY = 86_400_000;

function makeNode(id: string, createdMs: number): GraphNode {
	return {
		id,
		name: `命题 ${id}`,
		statement: `命题 ${id} 的结论`,
		aliases: [],
		createdAt: new Date(createdMs).toISOString(),
		provenance: [{ chatId: "lesson_1", messageId: "m1" }],
	};
}

describe("ZX-M74: 统一到期复习口径与每周按时率", () => {
	it("review.stats 与 weeklyOnTimeMetrics 算出完全一致的按时率（含首次复习、逾期、漏复习与未审新卡排除）", () => {
		const nowMs = Date.parse("2026-12-27T10:00:00+08:00");
		const createdOld = Date.parse("2026-12-10T09:00:00+08:00");
		const createdRecent = Date.parse("2026-12-22T09:00:00+08:00");

		const nodes: GraphNode[] = [
			// n_first_on_time: created Dec 22 -> first due Dec 23 09:00, done Dec 23 12:00 (on time)
			makeNode("n_first_on_time", createdRecent),
			// n_first_late: created Dec 22 -> first due Dec 23 09:00, done Dec 25 12:00 (late > 24h)
			makeNode("n_first_late", createdRecent),
			// n_missed: created Dec 10 -> first review Dec 11 grade 1 (next due ~Dec 12) -> second review Dec 21 grade 1 (next due Dec 22, missed by Dec 27!)
			makeNode("n_missed", createdOld),
			// n_pending: reviewed Dec 25 grade 1 -> due Dec 26 18:00, at Dec 27 10:00 still within 24h grace -> pending (not counted in denominator)
			makeNode("n_pending", createdOld),
			// n_unreviewed_backlog: never reviewed -> must NOT inflate missed
			makeNode("n_unreviewed_backlog", createdRecent),
		];

		const events: ReviewEvent[] = [
			{
				nodeId: "n_first_on_time",
				at: Date.parse("2026-12-23T12:00:00+08:00"),
				grade: 3,
				chatId: "p1",
				concludeCallId: "c1",
				correct: true,
			},
			{
				nodeId: "n_first_late",
				at: Date.parse("2026-12-25T12:00:00+08:00"),
				grade: 3,
				chatId: "p1",
				concludeCallId: "c2",
				correct: true,
			},
			{
				nodeId: "n_missed",
				at: Date.parse("2026-12-21T09:00:00+08:00"),
				grade: 1,
				chatId: "p1",
				concludeCallId: "c3",
				correct: false,
			},
			{
				nodeId: "n_pending",
				at: Date.parse("2026-12-25T18:00:00+08:00"),
				grade: 1,
				chatId: "p1",
				concludeCallId: "c4",
				correct: false,
			},
		];

		const snapshot = reviewSnapshotFromEvents(nodes, [], events, nowMs, {
			...REVIEW_DEFAULTS,
			newPerDay: 5,
		});
		const weekly = weeklyOnTimeMetrics(snapshot, nowMs);

		// /progress reads snapshot.stats; /today weekly review reads weeklyOnTimeMetrics
		assert.equal(snapshot.stats.onTimeReviews, weekly.on_time);
		assert.equal(snapshot.stats.scheduledReviews, weekly.total);
		assert.ok(weekly.total >= 3, `expected at least 3 settled due entries, got ${weekly.total}`);
		assert.equal(weekly.on_time, 1);
		assert.equal(weekly.late, 1);
		assert.ok(weekly.missed >= 1);
		assert.equal(
			snapshot.stats.onTimeReviews / snapshot.stats.scheduledReviews,
			weekly.rate,
		);
		// Unreviewed new node must NOT be counted as missed
		const missedEntries = snapshot.dueLog.filter((e) => e.nodeId === "n_unreviewed_backlog");
		assert.equal(missedEntries.length, 0);
	});

	it("classifyPlanReviewItems 与 dailyPlan / wrapup / weekly / quick API 全站口径一致且不出现前后冲突数字", async () => {
		const now = Date.now();
		fs.rmSync(PATHS.data, { recursive: true, force: true });
		seedCompanionReview(PATHS.data, 12, now);

		const snap = reviewView(now);
		const breakdown = reviewDueBreakdown(snap);
		assert.equal(breakdown.dueTotal, breakdown.dueReviews + breakdown.dueNew);
		assert.equal(breakdown.dueTotal, 12);

		// Simulate a nightly plan built with dayEndMs that also includes 2 items due later today
		const today = planDate(now);
		const laterDueIso = new Date(now + 4 * 3600_000).toISOString();
		const planStore = createDailyPlanStore(PATHS.data);
		const plan: DailyPlan = {
			version: 1,
			date: today,
			timezone: "Asia/Shanghai",
			status: "ready",
			trigger: "nightly",
			built_at: new Date(now - 3600_000).toISOString(),
			caps: { reviews: 20, teach: 2, followups: 3 },
			triage: {
				organizer: "done",
				clusters: 0,
				research: { status: "done", ready: 0, pending: 0 },
				unprocessed: 0,
				pending_fetch: 0,
				stale: 0,
			},
			items: [
				...snap.dueReviews.map((item, idx) => ({
					item_id: `review:${item.id}`,
					kind: "review" as const,
					order: idx + 1,
					title: item.name,
					reason: "已到期",
					refs: { prop_ids: [item.id] },
					due: item.due,
					status: "open" as const,
				})),
				...snap.dueNew.map((item, idx) => ({
					item_id: `review:${item.id}`,
					kind: "review" as const,
					order: snap.dueReviews.length + idx + 1,
					title: item.name,
					reason: "新知识点",
					refs: { prop_ids: [item.id] },
					due: item.due,
					status: "open" as const,
				})),
				{
					item_id: "review:later_1",
					kind: "review",
					order: 98,
					title: "今日稍后到期项 1",
					reason: "今天到期",
					refs: { prop_ids: ["n_later_1"] },
					due: laterDueIso,
					status: "open",
				},
				{
					item_id: "review:later_2",
					kind: "review",
					order: 99,
					title: "今日稍后到期项 2",
					reason: "今天到期",
					refs: { prop_ids: ["n_later_2"] },
					due: laterDueIso,
					status: "open",
				},
			],
		};
		planStore.write(plan);

		const classified = classifyPlanReviewItems(plan.items, snap, now);
		assert.equal(classified.dueNowReviews.length + classified.dueNowNew.length, 12);
		assert.equal(classified.laterTodayReviews.length, 2);

		// 1. /api/plan
		const planBody = await dailyPlanResponse(new Request(`http://localhost/api/plan?date=${today}`)).json();
		assert.equal(planBody.data.live.due_now, 12);
		assert.equal(planBody.data.live.due_reviews_now, breakdown.dueReviews);
		assert.equal(planBody.data.live.due_new_now, breakdown.dueNew);
		assert.equal(planBody.data.live.plan_review_later, 2);
		assert.match(planBody.spoken, /当前有 12 道到期复习/);
		assert.match(planBody.spoken, /今日稍后还将到期 2 道/);

		// 2. /api/plan/wrapup — single authoritative due_now, never 14 vs 12 conflict
		const wrapupBody = await unifiedDailyWrapupResponse(
			new Request(`http://localhost/api/plan/wrapup?date=${today}`),
			now,
		).json();
		assert.equal(wrapupBody.data.due_now, 12);
		assert.equal(wrapupBody.data.due_reviews_now, breakdown.dueReviews);
		assert.equal(wrapupBody.data.due_new_now, breakdown.dueNew);
		assert.equal(wrapupBody.data.later_today_reviews, 2);
		assert.match(wrapupBody.spoken, /当前共有 12 道到期复习/);
		assert.doesNotMatch(wrapupBody.spoken, /计划还剩 14 道/);

		// 3. /api/review/weekly matches reviewView().stats exactly
		const weeklyBody = await unifiedWeeklyReviewResponse(
			new Request(`http://localhost/api/review/weekly?week_end=${today}`),
			now,
		).json();
		assert.equal(weeklyBody.data.on_time.on_time, snap.stats.onTimeReviews);
		assert.equal(weeklyBody.data.on_time.total, snap.stats.scheduledReviews);
		const expectedRate = snap.stats.scheduledReviews ? snap.stats.onTimeReviews / snap.stats.scheduledReviews : null;
		assert.equal(weeklyBody.data.on_time.rate, expectedRate);

		// 4. /api/review/quick exposes authoritative dueTotal + breakdown alongside roundCount
		const quickBody = await getQuickReviewRoute(
			new Request("http://localhost/api/review/quick?budget=5&locale=zh-CN"),
		).json();
		assert.equal(quickBody.dueTotal, 12);
		assert.equal(quickBody.dueReviewsCount + quickBody.dueNewCount, 12);
		assert.equal(quickBody.roundCount, quickBody.cards.length);
		assert.equal(quickBody.deferredCount, Math.max(0, 12 - quickBody.cards.length));
	});
});

describe("ZX-M74: 日常目标与主动提醒（CRUD、软删找回、连胜与每日一次到点触发）", () => {
	function tempStore(t: { after: (fn: () => void) => void }) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-goals-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		return { dir, store: createPersonalGoalsStore(dir) };
	}

	it("支持快捷模板、自定义目标、编辑、暂停/恢复、打卡连续天数与软删除回收站找回", async (t) => {
		const { dir, store } = tempStore(t);
		const day1 = Date.parse("2026-12-25T20:30:00+08:00");
		const day2 = Date.parse("2026-12-26T20:30:00+08:00");
		const day3 = Date.parse("2026-12-27T20:30:00+08:00");

		// Create from built-in templates (早睡 + 英语口语 + 西班牙语)
		assert.equal(PERSONAL_GOAL_TEMPLATES.length, 3);
		const sleepRes = await personalGoalsResponse(
			new Request("http://localhost/api/goals", {
				method: "POST",
				body: JSON.stringify({ action: "create", templateId: "template-early-sleep" }),
			}),
			"POST",
			day1,
			store,
		);
		assert.equal(sleepRes.status, 201);
		const sleepCreated = (await sleepRes.json()).goal;
		assert.equal(sleepCreated.title, "23:00 早睡打卡");
		assert.equal(sleepCreated.reminderTime, "23:00");
		assert.equal(sleepCreated.actionHref, null);

		const enRes = await personalGoalsResponse(
			new Request("http://localhost/api/goals", {
				method: "POST",
				body: JSON.stringify({ action: "create", templateId: "template-en-speaking" }),
			}),
			"POST",
			day1,
			store,
		);
		const enGoal = (await enRes.json()).goal;
		assert.equal(enGoal.category, "language");
		assert.equal(enGoal.actionHref, "/chat/new?language=1&target=en");
		assert.equal(goalActionHref(enGoal), "/chat/new?language=1&target=en");

		// Custom goal edit
		const editedRes = await personalGoalsResponse(
			new Request("http://localhost/api/goals", {
				method: "POST",
				body: JSON.stringify({
					action: "update",
					id: sleepCreated.id,
					title: "22:45 准备睡觉",
					reminderTime: "22:45",
					repeat: "weekdays",
				}),
			}),
			"POST",
			day1,
			store,
		);
		const edited = (await editedRes.json()).goal;
		assert.equal(edited.title, "22:45 准备睡觉");
		assert.equal(edited.reminderTime, "22:45");
		assert.equal(edited.repeat, "weekdays");

		// Check-in across 3 days -> streak = 3
		store.checkin(enGoal.id, "2026-12-25", true, day1);
		store.checkin(enGoal.id, "2026-12-26", true, day2);
		store.checkin(enGoal.id, "2026-12-27", true, day3);
		const reloaded = createPersonalGoalsStore(dir).get(enGoal.id)!;
		assert.equal(goalStreak(reloaded, "2026-12-27"), 3);

		// Undo today's check-in -> streak still counts consecutive days through yesterday (2)
		store.checkin(enGoal.id, "2026-12-27", false, day3);
		assert.equal(goalStreak(store.get(enGoal.id)!, "2026-12-27"), 2);

		// Pause / Resume
		const paused = store.togglePause(enGoal.id, true, day3)!;
		assert.equal(paused.paused, true);
		assert.equal(isGoalDueForReminder(paused, day3), false);
		const resumed = store.togglePause(enGoal.id, false, day3)!;
		assert.equal(resumed.paused, false);

		// Soft delete -> recycle bin -> restore -> trash -> purge
		assert.throws(() => store.purge(enGoal.id), /goal_not_trashed/);
		const trashed = store.trash(enGoal.id, day3)!;
		assert.ok(trashed.trashedAt);
		assert.equal(store.list().some((g) => g.id === enGoal.id), false);
		assert.equal(store.list({ includeTrashed: true }).some((g) => g.id === enGoal.id), true);

		const restored = store.restore(enGoal.id, day3)!;
		assert.equal(restored.trashedAt, undefined);
		assert.deepEqual(restored.checkins, ["2026-12-25", "2026-12-26"]);

		store.trash(enGoal.id, day3);
		assert.equal(store.purge(enGoal.id), true);
		assert.equal(store.get(enGoal.id), undefined);
	});

	it("到点主动提醒：未到点不触发、到点触发一次并持久化 lastRemindedDate、次日重新触发", async (t) => {
		const { dir, store } = tempStore(t);
		const before = Date.parse("2026-12-27T22:59:00+08:00");
		const atDue = Date.parse("2026-12-27T23:00:00+08:00");
		const laterSameDay = Date.parse("2026-12-27T23:15:00+08:00");
		const nextDayDue = Date.parse("2026-12-28T23:00:00+08:00");

		const goal = store.create({
			title: "23:00 早睡打卡",
			category: "habit",
			reminderTime: "23:00",
			repeat: "daily",
			actionKind: "checkin",
		}, before);

		assert.equal(shanghaiClock(before).time, "22:59");
		assert.equal(dueGoalReminders(store.list(), before).length, 0);

		// At 23:00 -> due!
		const dueList = dueGoalReminders(store.list(), atDue);
		assert.deepEqual(dueList.map((g) => g.id), [goal.id]);

		// Acknowledge reminder via API -> persists lastRemindedDate in personal-goals.json
		const ackRes = await personalGoalsResponse(
			new Request("http://localhost/api/goals", {
				method: "POST",
				body: JSON.stringify({ action: "ack_reminder", ids: [goal.id] }),
			}),
			"POST",
			atDue,
			store,
		);
		assert.equal(ackRes.status, 200);
		const ackBody = await ackRes.json();
		assert.equal(ackBody.dueReminders.length, 0);

		// Reload from disk: same day 23:15 must NOT trigger again
		const freshStore = createPersonalGoalsStore(dir);
		assert.equal(freshStore.get(goal.id)?.lastRemindedDate, "2026-12-27");
		assert.equal(dueGoalReminders(freshStore.list(), laterSameDay).length, 0);

		// Next day 23:00 -> triggers again!
		assert.deepEqual(dueGoalReminders(freshStore.list(), nextDayDue).map((g) => g.id), [goal.id]);

		// If already checked in on next day, must NOT remind
		freshStore.checkin(goal.id, "2026-12-28", true, nextDayDue);
		assert.equal(dueGoalReminders(freshStore.list(), nextDayDue).length, 0);
	});
});
