import { shanghaiClock } from "./personal-goals.ts";

export const NIGHT_STATUSES = ["ordinary", "fallback", "partial", "missed", "exempt"] as const;
export type TonightLogStatus = (typeof NIGHT_STATUSES)[number];
export function isNightStatus(value: unknown): value is TonightLogStatus {
	return NIGHT_STATUSES.some(status => status === value);
}

export interface TonightPlan {
	mode?: "active" | "paused" | "released";
	reason?: string;
	reviewDate?: string;
	muteUntil?: string;
}

export function reminderAllowed(focus: TonightFocusConfig, nowMs = Date.now()) {
	return focus.reminderEnabled && (focus.mode ?? "active") === "active"
		&& !(focus.muteUntil && Date.parse(focus.muteUntil) > nowMs);
}

export interface TonightFocusConfig extends TonightPlan {
	title: string;
	ordinaryAction: string;
	fallbackAction: string;
	/** Daily bedtime reminder in 24h `HH:mm` (Asia/Shanghai), e.g. "22:30". */
	reminderTime: string;
	reminderEnabled: boolean;
	/** Last Shanghai date `YYYY-MM-DD` when the bedtime reminder fired. */
	lastRemindedDate?: string;
	updatedAt: string;
}

export interface TonightDayLog {
	status: TonightLogStatus;
	recordedAt: string;
}

export interface TonightNote {
	id: string;
	text: string;
	url?: string;
	source: "web" | "mobile" | "shortcut";
	createdAt: string;
	updatedAt: string;
	trashedAt?: string;
}

export interface TonightFocusState {
	version: 1;
	focus: TonightFocusConfig;
	/** Keyed by Shanghai date `YYYY-MM-DD`. Missing date means unknown (never failure). */
	logs: Record<string, TonightDayLog>;
	notes: TonightNote[];
}

export interface TonightFocusPayload {
	today: string;
	nowTime: string;
	focus: TonightFocusConfig;
	/** Null means not tapped yet today — unknown, never counted as failure. */
	todayStatus: TonightLogStatus | null;
	todayRecordedAt: string | null;
	reminderDue: boolean;
	historyDays?: Array<{ date: string; status: TonightLogStatus | null }>;
	recentDays: Array<{ date: string; status: TonightLogStatus | null }>;
	notes: TonightNote[];
	trashedCount: number;
}

export const DEFAULT_TONIGHT_FOCUS: Omit<TonightFocusConfig, "updatedAt"> = {
	title: "今晚早睡",
	ordinaryAction: "23:00 放下手机和电脑，准备上床休息",
	fallbackAction: "实在忙晚了，花 60 秒把手机放到客厅充电再睡",
	reminderTime: "22:30",
	reminderEnabled: true,
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Hours before 05:00 Asia/Shanghai belong to the previous evening's "tonight" cycle,
 *  so tapping "60s fallback" at 00:20 logs to last night and won't pre-check tomorrow night. */
export const TONIGHT_DAY_CUTOFF_HOUR = 5;

export function isValidTonightTime(value: string): boolean {
	return TIME_RE.test(value.trim());
}

export function isValidTonightDate(value: string): boolean {
	return DATE_RE.test(value) && Number.isFinite(Date.parse(value)) && shiftDate(value, 0) === value;
}

function shiftDate(isoDate: string, deltaDays: number): string {
	const [y, m, d] = isoDate.split("-").map(Number);
	const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
	return dt.toISOString().slice(0, 10);
}

/** Cycle-adjusted Shanghai clock: 00:00–04:59 maps to the previous calendar date
 *  with cycleMinutes in [1440..1739] so bedtime comparisons and reminder dedupe stay aligned. */
export function tonightCycleClock(nowMs: number = Date.now()): {
	date: string;
	time: string;
	hour: number;
	cycleMinutes: number;
} {
	const { date: calDate, time } = shanghaiClock(nowMs);
	const [hStr, mStr] = time.split(":");
	const hour = Number(hStr ?? 0);
	const minute = Number(mStr ?? 0);
	if (hour < TONIGHT_DAY_CUTOFF_HOUR) {
		return {
			date: shiftDate(calDate, -1),
			time,
			hour,
			cycleMinutes: (hour + 24) * 60 + minute,
		};
	}
	return {
		date: calDate,
		time,
		hour,
		cycleMinutes: hour * 60 + minute,
	};
}

export function reminderTimeToCycleMinutes(reminderTime: string): number {
	const [hStr, mStr] = reminderTime.trim().split(":");
	const hour = Number(hStr ?? 0);
	const minute = Number(mStr ?? 0);
	return (hour < TONIGHT_DAY_CUTOFF_HOUR ? hour + 24 : hour) * 60 + minute;
}

export function defaultTonightState(nowMs: number = Date.now()): TonightFocusState {
	return {
		version: 1,
		focus: {
			...DEFAULT_TONIGHT_FOCUS,
			updatedAt: new Date(nowMs).toISOString(),
		},
		logs: {},
		notes: [],
	};
}

export function isTonightReminderDue(
	state: TonightFocusState,
	nowMs: number = Date.now(),
): boolean {
	const { focus, logs } = state;
	if (!reminderAllowed(focus, nowMs)) return false;
	if (!isValidTonightTime(focus.reminderTime)) return false;
	const { date, cycleMinutes } = tonightCycleClock(nowMs);
	if (logs[date]) return false;
	if (focus.lastRemindedDate === date) return false;
	return cycleMinutes >= reminderTimeToCycleMinutes(focus.reminderTime);
}

export function toTonightPayload(
	state: TonightFocusState,
	options: { includeTrashed?: boolean; nowMs?: number } = {},
): TonightFocusPayload {
	const nowMs = options.nowMs ?? Date.now();
	const { date: today, time: nowTime } = tonightCycleClock(nowMs);
	const todayLog = state.logs[today] ?? null;
	const historyDays: Array<{ date: string; status: TonightLogStatus | null }> = [];
	for (let offset = 13; offset >= 0; offset--) {
		const day = shiftDate(today, -offset);
		historyDays.push({ date: day, status: state.logs[day]?.status ?? null });
	}
	const sortedNotes = [...state.notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	const trashedCount = sortedNotes.filter((n) => Boolean(n.trashedAt)).length;
	const notes = options.includeTrashed ? sortedNotes : sortedNotes.filter((n) => !n.trashedAt);
	return {
		today,
		nowTime,
		focus: state.focus,
		todayStatus: todayLog?.status ?? null,
		todayRecordedAt: todayLog?.recordedAt ?? null,
		reminderDue: isTonightReminderDue(state, nowMs),
		historyDays,
		recentDays: historyDays.slice(-7),
		notes,
		trashedCount,
	};
}

export function sanitizeTonightNoteUrl(raw?: string): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (!/^https?:\/\//i.test(trimmed)) return undefined;
	return trimmed.slice(0, 1000);
}
