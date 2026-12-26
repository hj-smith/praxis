/**
 * Personal recurring goals & proactive daily reminders (non-document long-term habits,
 * language speaking/listening practice, sleep routines, and custom daily plans).
 *
 * Pure domain module: no filesystem, clock side-effects, or server dependencies.
 */

export type PersonalGoalCategory = "habit" | "language" | "study" | "other";
export type PersonalGoalRepeat = "daily" | "weekdays" | "custom";
export type PersonalGoalActionKind = "checkin" | "language_chat" | "review" | "link";

export interface PersonalGoal {
	id: string;
	title: string;
	category: PersonalGoalCategory;
	/** Daily reminder time in 24h `HH:mm` (Asia/Shanghai), e.g. "23:00". */
	reminderTime: string;
	repeat: PersonalGoalRepeat;
	/** 0 = Sunday .. 6 = Saturday, used when `repeat === "custom"`. */
	daysOfWeek: number[];
	note?: string;
	actionKind: PersonalGoalActionKind;
	/** Language code (e.g. "en", "es") or internal path (e.g. "/today") when relevant. */
	actionTarget?: string;
	reminderEnabled: boolean;
	paused: boolean;
	/** Unique sorted Shanghai dates `YYYY-MM-DD` when completed/checked in. */
	checkins: string[];
	/** Last Shanghai date `YYYY-MM-DD` when a proactive reminder was fired for this goal. */
	lastRemindedDate?: string;
	createdAt: string;
	updatedAt: string;
	/** ISO timestamp when soft-deleted into the recycle bin. */
	trashedAt?: string;
}

export interface PersonalGoalTemplate {
	id: string;
	title: string;
	category: PersonalGoalCategory;
	reminderTime: string;
	repeat: PersonalGoalRepeat;
	daysOfWeek: number[];
	note: string;
	actionKind: PersonalGoalActionKind;
	actionTarget?: string;
}

export interface CreatePersonalGoalInput {
	title: string;
	category?: PersonalGoalCategory;
	reminderTime?: string;
	repeat?: PersonalGoalRepeat;
	daysOfWeek?: number[];
	note?: string;
	actionKind?: PersonalGoalActionKind;
	actionTarget?: string;
	reminderEnabled?: boolean;
}

export interface UpdatePersonalGoalInput {
	title?: string;
	category?: PersonalGoalCategory;
	reminderTime?: string;
	repeat?: PersonalGoalRepeat;
	daysOfWeek?: number[];
	note?: string;
	actionKind?: PersonalGoalActionKind;
	actionTarget?: string;
	reminderEnabled?: boolean;
	paused?: boolean;
}

export interface PersonalGoalView extends PersonalGoal {
	checkedInToday: boolean;
	streak: number;
	scheduledToday: boolean;
	dueForReminder: boolean;
	actionHref: string | null;
}

export const PERSONAL_GOAL_CATEGORIES: readonly PersonalGoalCategory[] = [
	"habit",
	"language",
	"study",
	"other",
];

export const PERSONAL_GOAL_REPEATS: readonly PersonalGoalRepeat[] = [
	"daily",
	"weekdays",
	"custom",
];

export const PERSONAL_GOAL_ACTION_KINDS: readonly PersonalGoalActionKind[] = [
	"checkin",
	"language_chat",
	"review",
	"link",
];

export const PERSONAL_GOAL_TEMPLATES: readonly PersonalGoalTemplate[] = [
	{
		id: "template-early-sleep",
		title: "23:00 早睡打卡",
		category: "habit",
		reminderTime: "23:00",
		repeat: "daily",
		daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
		note: "23:00 前放下屏幕准备休息，保持稳定作息",
		actionKind: "checkin",
	},
	{
		id: "template-en-speaking",
		title: "英语口语 15 分钟",
		category: "language",
		reminderTime: "20:00",
		repeat: "daily",
		daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
		note: "每天开口练 15 分钟英语口语，保持表达流畅度",
		actionKind: "language_chat",
		actionTarget: "en",
	},
	{
		id: "template-es-daily",
		title: "西班牙语日常练习",
		category: "language",
		reminderTime: "21:00",
		repeat: "daily",
		daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
		note: "每日西语日常表达与听力短练",
		actionKind: "language_chat",
		actionTarget: "es",
	},
];

const SHANGHAI_TZ = "Asia/Shanghai";
const REMINDER_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const WEEKDAY_MAP: Record<string, number> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

export function isValidReminderTime(value: string): boolean {
	return REMINDER_TIME_RE.test(value.trim());
}

export function isValidGoalDate(value: string): boolean {
	return DATE_RE.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00+08:00`));
}

export function normalizeDaysOfWeek(days?: readonly number[]): number[] {
	if (!Array.isArray(days)) return [1, 2, 3, 4, 5];
	const clean = [...new Set(days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
	return clean.length > 0 ? clean : [0, 1, 2, 3, 4, 5, 6];
}

export function shanghaiClock(nowMs: number = Date.now(), tz: string = SHANGHAI_TZ): {
	date: string;
	time: string;
	dayOfWeek: number;
} {
	const instant = new Date(nowMs);
	const date = new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(instant);
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone: tz,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(instant);
	const weekdayShort = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		weekday: "short",
	}).format(instant);
	const dayOfWeek = WEEKDAY_MAP[weekdayShort] ?? instant.getUTCDay();
	return { date, time, dayOfWeek };
}

export function isGoalScheduledForDay(
	goal: Pick<PersonalGoal, "repeat" | "daysOfWeek">,
	dayOfWeek: number,
): boolean {
	if (goal.repeat === "daily") return true;
	if (goal.repeat === "weekdays") return dayOfWeek >= 1 && dayOfWeek <= 5;
	return goal.daysOfWeek.length === 0 ? true : goal.daysOfWeek.includes(dayOfWeek);
}

export function isGoalCheckedInOn(goal: Pick<PersonalGoal, "checkins">, date: string): boolean {
	return goal.checkins.includes(date);
}

function shiftDate(date: string, deltaDays: number): string {
	const ms = Date.parse(`${date}T12:00:00+08:00`) + deltaDays * 86400000;
	return shanghaiClock(ms).date;
}

function dayOfWeekForDate(date: string): number {
	return shanghaiClock(Date.parse(`${date}T12:00:00+08:00`)).dayOfWeek;
}

/** Count consecutive scheduled days completed up through `todayDate` (if today is not
 *  checked in yet, continue counting backward from yesterday so streak stays intact). */
export function goalStreak(
	goal: Pick<PersonalGoal, "checkins" | "repeat" | "daysOfWeek">,
	todayDate: string,
): number {
	if (goal.checkins.length === 0) return 0;
	const checked = new Set(goal.checkins);
	let cursor = checked.has(todayDate) ? todayDate : shiftDate(todayDate, -1);
	let streak = 0;
	for (let step = 0; step < 366; step++) {
		const dow = dayOfWeekForDate(cursor);
		if (isGoalScheduledForDay(goal, dow)) {
			if (!checked.has(cursor)) break;
			streak++;
		}
		cursor = shiftDate(cursor, -1);
	}
	return streak;
}

/** True when an active goal has reached its daily reminder time, is scheduled today,
 *  has not been checked in today, and has not already proactively reminded today. */
export function isGoalDueForReminder(
	goal: PersonalGoal,
	nowMs: number = Date.now(),
	tz: string = SHANGHAI_TZ,
): boolean {
	if (goal.trashedAt || goal.paused || !goal.reminderEnabled) return false;
	if (!isValidReminderTime(goal.reminderTime)) return false;
	const { date, time, dayOfWeek } = shanghaiClock(nowMs, tz);
	if (!isGoalScheduledForDay(goal, dayOfWeek)) return false;
	if (isGoalCheckedInOn(goal, date)) return false;
	if (goal.lastRemindedDate === date) return false;
	return time >= goal.reminderTime;
}

export function dueGoalReminders(
	goals: readonly PersonalGoal[],
	nowMs: number = Date.now(),
	tz: string = SHANGHAI_TZ,
): PersonalGoal[] {
	return goals
		.filter((goal) => isGoalDueForReminder(goal, nowMs, tz))
		.sort((a, b) => a.reminderTime.localeCompare(b.reminderTime) || a.createdAt.localeCompare(b.createdAt));
}

export function goalActionHref(
	goal: Pick<PersonalGoal, "actionKind" | "actionTarget">,
): string | null {
	if (goal.actionKind === "language_chat") {
		const target = goal.actionTarget?.trim();
		return target ? `/chat/new?language=1&target=${encodeURIComponent(target)}` : "/chat/new?language=1";
	}
	if (goal.actionKind === "review") return "/review?budget=5";
	if (goal.actionKind === "link") {
		const href = goal.actionTarget?.trim();
		return href && href.startsWith("/") ? href : null;
	}
	return null;
}

export function toPersonalGoalView(
	goal: PersonalGoal,
	nowMs: number = Date.now(),
	tz: string = SHANGHAI_TZ,
): PersonalGoalView {
	const { date, dayOfWeek } = shanghaiClock(nowMs, tz);
	return {
		...goal,
		checkedInToday: isGoalCheckedInOn(goal, date),
		streak: goalStreak(goal, date),
		scheduledToday: isGoalScheduledForDay(goal, dayOfWeek),
		dueForReminder: isGoalDueForReminder(goal, nowMs, tz),
		actionHref: goalActionHref(goal),
	};
}

export function sanitizeCreateGoalInput(raw: unknown): CreatePersonalGoalInput {
	if (typeof raw !== "object" || raw === null) throw new Error("invalid_goal: body");
	const input = raw as Record<string, unknown>;
	const title = typeof input.title === "string" ? input.title.trim() : "";
	if (!title || title.length > 120) throw new Error("invalid_goal: title");
	const category = PERSONAL_GOAL_CATEGORIES.includes(input.category as PersonalGoalCategory)
		? (input.category as PersonalGoalCategory)
		: "habit";
	const reminderTime = typeof input.reminderTime === "string" ? input.reminderTime.trim() : "21:00";
	if (!isValidReminderTime(reminderTime)) throw new Error("invalid_goal: reminderTime");
	const repeat = PERSONAL_GOAL_REPEATS.includes(input.repeat as PersonalGoalRepeat)
		? (input.repeat as PersonalGoalRepeat)
		: "daily";
	const daysOfWeek = repeat === "custom"
		? normalizeDaysOfWeek(input.daysOfWeek as number[] | undefined)
		: repeat === "weekdays" ? [1, 2, 3, 4, 5] : [0, 1, 2, 3, 4, 5, 6];
	const defaultAction: PersonalGoalActionKind = category === "language" ? "language_chat" : "checkin";
	const actionKind = PERSONAL_GOAL_ACTION_KINDS.includes(input.actionKind as PersonalGoalActionKind)
		? (input.actionKind as PersonalGoalActionKind)
		: defaultAction;
	const actionTarget = typeof input.actionTarget === "string" && input.actionTarget.trim()
		? input.actionTarget.trim().slice(0, 120)
		: undefined;
	const note = typeof input.note === "string" && input.note.trim()
		? input.note.trim().slice(0, 300)
		: undefined;
	const reminderEnabled = typeof input.reminderEnabled === "boolean" ? input.reminderEnabled : true;
	return {
		title,
		category,
		reminderTime,
		repeat,
		daysOfWeek,
		actionKind,
		...(actionTarget === undefined ? {} : { actionTarget }),
		...(note === undefined ? {} : { note }),
		reminderEnabled,
	};
}

export function sanitizeUpdateGoalInput(raw: unknown): UpdatePersonalGoalInput {
	if (typeof raw !== "object" || raw === null) throw new Error("invalid_goal: body");
	const input = raw as Record<string, unknown>;
	const patch: UpdatePersonalGoalInput = {};
	if (input.title !== undefined) {
		const title = typeof input.title === "string" ? input.title.trim() : "";
		if (!title || title.length > 120) throw new Error("invalid_goal: title");
		patch.title = title;
	}
	if (input.category !== undefined) {
		if (!PERSONAL_GOAL_CATEGORIES.includes(input.category as PersonalGoalCategory)) {
			throw new Error("invalid_goal: category");
		}
		patch.category = input.category as PersonalGoalCategory;
	}
	if (input.reminderTime !== undefined) {
		const reminderTime = typeof input.reminderTime === "string" ? input.reminderTime.trim() : "";
		if (!isValidReminderTime(reminderTime)) throw new Error("invalid_goal: reminderTime");
		patch.reminderTime = reminderTime;
	}
	if (input.repeat !== undefined) {
		if (!PERSONAL_GOAL_REPEATS.includes(input.repeat as PersonalGoalRepeat)) {
			throw new Error("invalid_goal: repeat");
		}
		patch.repeat = input.repeat as PersonalGoalRepeat;
	}
	if (input.daysOfWeek !== undefined) {
		if (!Array.isArray(input.daysOfWeek)) throw new Error("invalid_goal: daysOfWeek");
		patch.daysOfWeek = normalizeDaysOfWeek(input.daysOfWeek as number[]);
	}
	if (input.actionKind !== undefined) {
		if (!PERSONAL_GOAL_ACTION_KINDS.includes(input.actionKind as PersonalGoalActionKind)) {
			throw new Error("invalid_goal: actionKind");
		}
		patch.actionKind = input.actionKind as PersonalGoalActionKind;
	}
	if (input.actionTarget !== undefined) {
		patch.actionTarget = typeof input.actionTarget === "string" ? input.actionTarget.trim().slice(0, 120) : "";
	}
	if (input.note !== undefined) {
		patch.note = typeof input.note === "string" ? input.note.trim().slice(0, 300) : "";
	}
	if (input.reminderEnabled !== undefined) {
		if (typeof input.reminderEnabled !== "boolean") throw new Error("invalid_goal: reminderEnabled");
		patch.reminderEnabled = input.reminderEnabled;
	}
	if (input.paused !== undefined) {
		if (typeof input.paused !== "boolean") throw new Error("invalid_goal: paused");
		patch.paused = input.paused;
	}
	return patch;
}
