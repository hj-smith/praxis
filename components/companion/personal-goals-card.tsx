"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import {
	BellIcon,
	BellOffIcon,
	CheckCircle2Icon,
	CircleIcon,
	ClockIcon,
	FlameIcon,
	PauseIcon,
	PlayIcon,
	PlusIcon,
	RotateCcwIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n";

export type PersonalGoalCategory = "habit" | "language" | "study" | "other";
export type PersonalGoalRepeat = "daily" | "weekdays" | "custom";
export type PersonalGoalActionKind = "checkin" | "language_chat" | "review" | "link";

export interface PersonalGoalView {
	id: string;
	title: string;
	category: PersonalGoalCategory;
	reminderTime: string;
	repeat: PersonalGoalRepeat;
	daysOfWeek: number[];
	note?: string;
	actionKind: PersonalGoalActionKind;
	actionTarget?: string;
	reminderEnabled: boolean;
	paused: boolean;
	checkins: string[];
	lastRemindedDate?: string;
	createdAt: string;
	updatedAt: string;
	trashedAt?: string;
	checkedInToday: boolean;
	streak: number;
	scheduledToday: boolean;
	dueForReminder: boolean;
	actionHref: string | null;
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

interface GoalsResponse {
	today: string;
	nowTime: string;
	dayOfWeek: number;
	goals: PersonalGoalView[];
	dueReminders: PersonalGoalView[];
	templates: PersonalGoalTemplate[];
}

const POLL_INTERVAL_MS = 30_000;

const CATEGORY_LABELS: Record<PersonalGoalCategory, { zh: string; en: string }> = {
	habit: { zh: "习惯", en: "Habit" },
	language: { zh: "语言", en: "Language" },
	study: { zh: "学习", en: "Study" },
	other: { zh: "其它", en: "Other" },
};

const WEEKDAY_LABELS = [
	{ day: 1, zh: "一", en: "Mon" },
	{ day: 2, zh: "二", en: "Tue" },
	{ day: 3, zh: "三", en: "Wed" },
	{ day: 4, zh: "四", en: "Thu" },
	{ day: 5, zh: "五", en: "Fri" },
	{ day: 6, zh: "六", en: "Sat" },
	{ day: 0, zh: "日", en: "Sun" },
] as const;

function repeatLabel(goal: Pick<PersonalGoalView, "repeat" | "daysOfWeek">, zh: boolean): string {
	if (goal.repeat === "daily") return zh ? "每天" : "Daily";
	if (goal.repeat === "weekdays") return zh ? "工作日" : "Weekdays";
	const names = WEEKDAY_LABELS
		.filter((entry) => goal.daysOfWeek.includes(entry.day))
		.map((entry) => (zh ? `周${entry.zh}` : entry.en));
	return names.length ? names.join("、") : (zh ? "自定义" : "Custom");
}

function actionLabel(goal: Pick<PersonalGoalView, "actionKind" | "actionTarget">, zh: boolean): string | null {
	if (goal.actionKind === "language_chat") {
		if (goal.actionTarget === "en") return zh ? "打开英语口语练习" : "Start English practice";
		if (goal.actionTarget === "es") return zh ? "打开西语练习" : "Start Spanish practice";
		return zh ? "打开外语练习" : "Start language practice";
	}
	if (goal.actionKind === "review") return zh ? "进入轻复习" : "Open quick review";
	if (goal.actionKind === "link" && goal.actionTarget) return zh ? "前往目标页" : "Open link";
	return null;
}

async function fetchGoals(includeTrashed = true): Promise<GoalsResponse> {
	const url = includeTrashed ? "/api/goals?include_trashed=1" : "/api/goals";
	const response = await fetch(url, { cache: "no-store" });
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: string } | null;
		throw new Error(body?.error ?? `HTTP ${response.status}`);
	}
	return response.json() as Promise<GoalsResponse>;
}

async function mutateGoals(payload: Record<string, unknown>): Promise<GoalsResponse> {
	const response = await fetch("/api/goals", {
		method: "POST",
		cache: "no-store",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: string } | null;
		throw new Error(body?.error ?? `HTTP ${response.status}`);
	}
	return response.json() as Promise<GoalsResponse>;
}

function fireDesktopNotifications(items: readonly PersonalGoalView[], zh: boolean): void {
	if (typeof window === "undefined" || typeof Notification === "undefined") return;
	if (Notification.permission !== "granted") return;
	for (const goal of items) {
		try {
			new Notification(zh ? `Praxis 日常目标提醒 · ${goal.reminderTime}` : `Praxis Goal Reminder · ${goal.reminderTime}`, {
				body: goal.note ? `${goal.title} — ${goal.note}` : goal.title,
				tag: `praxis-goal-${goal.id}-${goal.reminderTime}`,
			});
		} catch {
			/* Notification constructor may be unavailable in restricted webviews */
		}
	}
}

const EMPTY_ALERTS: PersonalGoalView[] = [];
let inlineGoalReminderHostCount = 0;
let sharedActiveAlerts: PersonalGoalView[] = EMPTY_ALERTS;
const sharedAckedKeys = new Set<string>();
const sharedSnoozeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inlineHostListeners = new Set<() => void>();
const alertListeners = new Set<() => void>();

function notifyInlineHosts() {
	for (const listener of inlineHostListeners) listener();
}

function subscribeInlineHosts(listener: () => void) {
	inlineHostListeners.add(listener);
	return () => {
		inlineHostListeners.delete(listener);
	};
}

function hasInlineGoalReminderHost(): boolean {
	return inlineGoalReminderHostCount > 0;
}

function useRegisterInlineGoalReminderHost() {
	useEffect(() => {
		inlineGoalReminderHostCount += 1;
		notifyInlineHosts();
		return () => {
			inlineGoalReminderHostCount = Math.max(0, inlineGoalReminderHostCount - 1);
			notifyInlineHosts();
		};
	}, []);
}

function subscribeSharedAlerts(listener: () => void) {
	alertListeners.add(listener);
	return () => {
		alertListeners.delete(listener);
	};
}

function getSharedAlerts(): PersonalGoalView[] {
	return sharedActiveAlerts;
}

function getServerAlerts(): PersonalGoalView[] {
	return EMPTY_ALERTS;
}

function updateSharedAlerts(updater: (prev: PersonalGoalView[]) => PersonalGoalView[]) {
	const next = updater(sharedActiveAlerts);
	if (next === sharedActiveAlerts) return;
	sharedActiveAlerts = next;
	for (const listener of alertListeners) listener();
}

/** Shared polling & once-per-day proactive reminder trigger hook. */
function useProactiveGoalReminders(options: { includeTrashed: boolean; silentErrors?: boolean; enabled?: boolean }) {
	const enabled = options.enabled ?? true;
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const [state, setState] = useState<GoalsResponse | null>(null);
	const activeAlerts = useSyncExternalStore(subscribeSharedAlerts, getSharedAlerts, getServerAlerts);
	const [error, setError] = useState("");

	const handleReminders = useCallback(async (data: GoalsResponse) => {
		const freshDue = data.dueReminders.filter(
			(goal) => !sharedAckedKeys.has(`${data.today}:${goal.id}`),
		);
		if (freshDue.length === 0) return;
		for (const goal of freshDue) sharedAckedKeys.add(`${data.today}:${goal.id}`);
		updateSharedAlerts((prev) => {
			const existing = new Set(prev.map((item) => item.id));
			const additions = freshDue.filter((item) => !existing.has(item.id));
			return additions.length > 0 ? [...prev, ...additions] : prev;
		});
		fireDesktopNotifications(freshDue, zh);
		try {
			const updated = await mutateGoals({
				action: "ack_reminder",
				ids: freshDue.map((goal) => goal.id),
				date: data.today,
				include_trashed: options.includeTrashed,
			});
			setState(updated);
		} catch {
			/* Keep in-page alert visible even if ack fails transiently */
		}
	}, [options.includeTrashed, zh]);

	const refresh = useCallback(async () => {
		if (!enabled) return;
		try {
			const data = await fetchGoals(options.includeTrashed);
			setState(data);
			setError("");
			// Remove alerts for goals that were checked in, paused, or trashed.
			updateSharedAlerts((prev) => {
				const filtered = prev.filter((alert) => {
					const latest = data.goals.find((goal) => goal.id === alert.id);
					return latest !== undefined && !latest.trashedAt && !latest.paused && !latest.checkedInToday;
				});
				return filtered.length === prev.length ? prev : filtered;
			});
			await handleReminders(data);
		} catch (cause) {
			if (!options.silentErrors) {
				setError(cause instanceof Error ? cause.message : String(cause));
			}
		}
	}, [enabled, handleReminders, options.includeTrashed, options.silentErrors]);

	useEffect(() => {
		if (!enabled) return;
		void refresh();
		const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);
		const onVisible = () => {
			if (document.visibilityState === "visible") void refresh();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [enabled, refresh]);

	const dismissAlert = useCallback((id: string) => {
		const pending = sharedSnoozeTimers.get(id);
		if (pending) {
			clearTimeout(pending);
			sharedSnoozeTimers.delete(id);
		}
		updateSharedAlerts((prev) => prev.filter((item) => item.id !== id));
	}, []);

	const snoozeAlert = useCallback((goal: PersonalGoalView, minutes = 15) => {
		updateSharedAlerts((prev) => prev.filter((item) => item.id !== goal.id));
		const existing = sharedSnoozeTimers.get(goal.id);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(() => {
			sharedSnoozeTimers.delete(goal.id);
			updateSharedAlerts((prev) => (prev.some((item) => item.id === goal.id) ? prev : [...prev, goal]));
			fireDesktopNotifications([goal], zh);
		}, minutes * 60_000);
		sharedSnoozeTimers.set(goal.id, timer);
	}, [zh]);

	return { state, setState, activeAlerts, dismissAlert, snoozeAlert, error, setError, refresh };
}

/** Global floating reminder card mounted in RootLayout so due goals fire on every page
 *  (chat, reader, review, graph, source study, and Home whenever TodayPanel is collapsed or in 3D/terrain mode)
 *  while staying hidden whenever an inline reminder surface is actively mounted on screen. */
export function PersonalGoalGlobalReminder() {
	const handledInline = useSyncExternalStore(subscribeInlineHosts, hasInlineGoalReminderHost, () => false);
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const { activeAlerts, dismissAlert, snoozeAlert, refresh } = useProactiveGoalReminders({
		includeTrashed: false,
		silentErrors: true,
		enabled: !handledInline,
	});
	const [busyId, setBusyId] = useState<string | null>(null);

	if (handledInline || activeAlerts.length === 0) return null;

	const quickCheckin = async (goal: PersonalGoalView) => {
		setBusyId(goal.id);
		try {
			await mutateGoals({ action: "checkin", id: goal.id, done: true, include_trashed: false });
			dismissAlert(goal.id);
			await refresh();
		} catch {
			/* Keep card visible if network blips */
		} finally {
			setBusyId(null);
		}
	};

	return (
		<aside
			role="status"
			aria-live="polite"
			data-testid="personal-goal-global-reminder"
			className="fixed bottom-4 right-4 z-50 w-[min(22rem,calc(100vw-2rem))] space-y-2 rounded-xl border border-primary/40 bg-popover/95 p-3.5 text-popover-foreground shadow-lg backdrop-blur"
		>
			<div className="flex items-center justify-between gap-2 text-xs font-semibold text-primary">
				<span className="inline-flex items-center gap-1.5">
					<BellIcon className="size-3.5" />
					<span>{zh ? "日常目标到点提醒" : "Daily Goal Reminder"}</span>
				</span>
				<button
					type="button"
					aria-label={zh ? "关闭提醒" : "Dismiss"}
					onClick={() => activeAlerts.forEach((g) => dismissAlert(g.id))}
					className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-3.5" />
				</button>
			</div>
			{activeAlerts.map((goal) => {
				const cta = actionLabel(goal, zh);
				return (
					<div key={goal.id} className="space-y-2 rounded-lg border border-border/70 bg-background/90 p-2.5 text-xs">
						<div className="flex items-center justify-between gap-2">
							<span className="font-medium text-foreground">{goal.title}</span>
							<span className="shrink-0 tabular-nums text-muted-foreground">{goal.reminderTime}</span>
						</div>
						{goal.note && <p className="text-muted-foreground">{goal.note}</p>}
						<div className="flex flex-wrap items-center gap-1.5">
							<button
								type="button"
								disabled={busyId === goal.id}
								onClick={() => void quickCheckin(goal)}
								className="rounded bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
							>
								{zh ? "立即打卡" : "Check in"}
							</button>
							{goal.actionHref && cta && (
								<Link
									href={goal.actionHref}
									onClick={() => dismissAlert(goal.id)}
									className="rounded border border-border px-2 py-1 text-foreground hover:bg-accent"
								>
									{cta}
								</Link>
							)}
							<button
								type="button"
								onClick={() => snoozeAlert(goal, 15)}
								className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
							>
								<ClockIcon className="size-3" />
								<span>{zh ? "15 分钟后再提" : "Snooze 15m"}</span>
							</button>
						</div>
					</div>
				);
			})}
		</aside>
	);
}

/** Lightweight proactive reminder banner for Home's TodayPanel. Fails silently when offline. */
export function PersonalGoalReminderBanner() {
	useRegisterInlineGoalReminderHost();
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const { activeAlerts, dismissAlert, refresh } = useProactiveGoalReminders({
		includeTrashed: false,
		silentErrors: true,
	});
	const [busyId, setBusyId] = useState<string | null>(null);

	if (activeAlerts.length === 0) return null;

	const quickCheckin = async (goal: PersonalGoalView) => {
		setBusyId(goal.id);
		try {
			await mutateGoals({ action: "checkin", id: goal.id, done: true, include_trashed: false });
			dismissAlert(goal.id);
			await refresh();
		} catch {
			/* Keep banner quiet in TodayPanel */
		} finally {
			setBusyId(null);
		}
	};

	return (
		<div
			data-testid="personal-goal-reminder-banner"
			className="mt-3 space-y-2 rounded-lg border border-primary/40 bg-primary/5 p-3"
		>
			<div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
				<BellIcon className="size-3.5" />
				<span>{zh ? "日常目标到点提醒" : "Daily Goal Reminder"}</span>
			</div>
			{activeAlerts.map((goal) => {
				const cta = actionLabel(goal, zh);
				return (
					<div key={goal.id} className="space-y-1.5 rounded-md bg-background/80 p-2 text-xs">
						<div className="flex items-center justify-between gap-2">
							<span className="font-medium text-foreground">{goal.title}</span>
							<span className="shrink-0 tabular-nums text-muted-foreground">{goal.reminderTime}</span>
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							<button
								type="button"
								disabled={busyId === goal.id}
								onClick={() => void quickCheckin(goal)}
								className="rounded bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
							>
								{zh ? "立即打卡" : "Check in"}
							</button>
							{goal.actionHref && cta && (
								<Link
									href={goal.actionHref}
									className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
								>
									{cta}
								</Link>
							)}
							<button
								type="button"
								onClick={() => dismissAlert(goal.id)}
								className="ml-auto text-xs text-muted-foreground hover:text-foreground"
							>
								{zh ? "知道了" : "Dismiss"}
							</button>
						</div>
					</div>
				);
			})}
		</div>
	);
}

interface GoalDraft {
	title: string;
	category: PersonalGoalCategory;
	reminderTime: string;
	repeat: PersonalGoalRepeat;
	daysOfWeek: number[];
	actionKind: PersonalGoalActionKind;
	actionTarget: string;
	note: string;
	reminderEnabled: boolean;
}

const EMPTY_DRAFT: GoalDraft = {
	title: "",
	category: "habit",
	reminderTime: "21:00",
	repeat: "daily",
	daysOfWeek: [1, 2, 3, 4, 5],
	actionKind: "checkin",
	actionTarget: "",
	note: "",
	reminderEnabled: true,
};

function draftFromGoal(goal: PersonalGoalView): GoalDraft {
	return {
		title: goal.title,
		category: goal.category,
		reminderTime: goal.reminderTime,
		repeat: goal.repeat,
		daysOfWeek: [...goal.daysOfWeek],
		actionKind: goal.actionKind,
		actionTarget: goal.actionTarget ?? "",
		note: goal.note ?? "",
		reminderEnabled: goal.reminderEnabled,
	};
}

export function PersonalGoalsCard() {
	useRegisterInlineGoalReminderHost();
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const { state, setState, activeAlerts, dismissAlert, error, setError, refresh } =
		useProactiveGoalReminders({ includeTrashed: true, silentErrors: true });
	const [busy, setBusy] = useState(false);
	const [formMode, setFormMode] = useState<null | { kind: "create" } | { kind: "edit"; goal: PersonalGoalView }>(null);
	const [notifPermission, setNotifPermission] = useState<string>("unsupported");

	useEffect(() => {
		if (typeof window !== "undefined" && typeof Notification !== "undefined") {
			setNotifPermission(Notification.permission);
		}
	}, []);

	const requestNotificationPermission = async () => {
		if (typeof window === "undefined" || typeof Notification === "undefined") return;
		try {
			const next = await Notification.requestPermission();
			setNotifPermission(next);
		} catch {
			/* ignore */
		}
	};

	const runAction = async (payload: Record<string, unknown>) => {
		setBusy(true);
		setError("");
		try {
			const next = await mutateGoals({ ...payload, include_trashed: true });
			setState(next);
			return true;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return false;
		} finally {
			setBusy(false);
		}
	};

	const goals = state?.goals ?? [];
	const activeGoals = goals.filter((goal) => !goal.trashedAt);
	const trashedGoals = goals.filter((goal) => Boolean(goal.trashedAt));
	const templates = state?.templates ?? [];
	const activeTitles = new Set(activeGoals.map((goal) => goal.title));

	return (
		<section
			data-testid="personal-goals-section"
			className="space-y-4 border-t py-6"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 className="text-lg font-semibold">
						{zh ? "日常目标与主动提醒" : "Daily Goals & Proactive Reminders"}
					</h2>
					<p className="text-xs text-muted-foreground">
						{zh
							? "管理早睡、英语口语、西语等长期习惯，到点在任意页面自动提醒。"
							: "Track sleep, speaking, and daily routines with proactive reminders across every page."}
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					{notifPermission === "default" && (
						<button
							type="button"
							className="lh-button"
							onClick={() => void requestNotificationPermission()}
						>
							<BellIcon className="size-3.5" />
							<span>{zh ? "开启桌面通知" : "Enable notifications"}</span>
						</button>
					)}
					{notifPermission === "granted" && (
						<span className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground">
							<BellIcon className="size-3 text-primary" />
							{zh ? "桌面通知已开启" : "Notifications on"}
						</span>
					)}
					{notifPermission === "denied" && (
						<span className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground">
							<BellOffIcon className="size-3" />
							{zh ? "桌面通知已被浏览器禁用" : "Notifications blocked"}
						</span>
					)}
					<button
						type="button"
						data-testid="personal-goal-create-toggle"
						className="lh-button lh-button-primary"
						disabled={busy}
						onClick={() => setFormMode({ kind: "create" })}
					>
						<PlusIcon className="size-3.5" />
						<span>{zh ? "新建目标" : "New goal"}</span>
					</button>
				</div>
			</div>

			{activeAlerts.length > 0 && (
				<div
					data-testid="personal-goal-active-alerts"
					className="space-y-2 rounded-xl border border-primary/50 bg-primary/10 p-4"
				>
					<div className="flex items-center gap-2 text-sm font-semibold text-primary">
						<BellIcon className="size-4" />
						<span>{zh ? `有 ${activeAlerts.length} 项日常目标到点啦` : `${activeAlerts.length} goal reminder(s) due now`}</span>
					</div>
					<ul className="space-y-2">
						{activeAlerts.map((goal) => {
							const cta = actionLabel(goal, zh);
							return (
								<li
									key={goal.id}
									className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background px-3 py-2.5 text-sm"
								>
									<div className="min-w-0 flex-1">
										<p className="font-medium">
											{goal.title}
											<span className="ml-2 text-xs tabular-nums text-muted-foreground">
												{goal.reminderTime}
											</span>
										</p>
										{goal.note && <p className="text-xs text-muted-foreground">{goal.note}</p>}
									</div>
									<div className="flex flex-wrap items-center gap-2">
										<button
											type="button"
											className="lh-button lh-button-primary"
											disabled={busy}
											onClick={async () => {
												if (await runAction({ action: "checkin", id: goal.id, done: true })) {
													dismissAlert(goal.id);
												}
											}}
										>
											{zh ? "立即打卡" : "Check in now"}
										</button>
										{goal.actionHref && cta && (
											<Link href={goal.actionHref} className="lh-button">
												{cta}
											</Link>
										)}
										<button
											type="button"
											className="lh-button"
											onClick={() => dismissAlert(goal.id)}
										>
											{zh ? "知道了" : "Dismiss"}
										</button>
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			)}

			{error && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}

			{templates.filter((tpl) => tpl.id !== "template-early-sleep").length > 0 && (
				<div className="flex flex-wrap items-center gap-2" data-testid="personal-goal-templates">
					<span className="text-xs text-muted-foreground">
						{zh ? "一键模板：" : "Quick templates:"}
					</span>
					{templates.filter((tpl) => tpl.id !== "template-early-sleep").map((tpl) => {
						const added = activeTitles.has(tpl.title);
						return (
							<button
								key={tpl.id}
								type="button"
								disabled={busy || added}
								onClick={() => void runAction({ action: "create", templateId: tpl.id })}
								className="rounded-full border border-border bg-card px-3 py-1 text-xs transition-colors hover:bg-accent disabled:opacity-50"
							>
								{added ? `${tpl.title}（${zh ? "已添加" : "Added"}）` : `+ ${tpl.title}`}
							</button>
						);
					})}
				</div>
			)}

			{formMode && (
				<PersonalGoalForm
					zh={zh}
					busy={busy}
					initial={formMode.kind === "edit" ? draftFromGoal(formMode.goal) : EMPTY_DRAFT}
					submitLabel={formMode.kind === "edit" ? (zh ? "保存修改" : "Save changes") : (zh ? "创建目标" : "Create goal")}
					onCancel={() => setFormMode(null)}
					onSubmit={async (draft) => {
						const ok = formMode.kind === "edit"
							? await runAction({
								action: "update",
								id: formMode.goal.id,
								...draft,
							})
							: await runAction({
								action: "create",
								...draft,
							});
						if (ok) {
							setFormMode(null);
							await refresh();
						}
					}}
				/>
			)}

			{activeGoals.length === 0 ? (
				<p className="text-sm text-muted-foreground">
					{zh
						? "还没有日常目标。可以点击上方一键模板，或新建口语、阅读、习惯打卡目标。"
						: "No daily goals yet. Pick a template above or create your own routine."}
				</p>
			) : (
				<ul className="divide-y rounded-lg border border-border" data-testid="personal-goals-list">
					{activeGoals.map((goal) => {
						const cta = actionLabel(goal, zh);
						return (
							<li key={goal.id} className="space-y-2 p-3.5">
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="min-w-0 flex-1 space-y-1">
										<div className="flex flex-wrap items-center gap-2">
											<span className={`font-medium ${goal.paused ? "text-muted-foreground line-through" : ""}`}>
												{goal.title}
											</span>
											<span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
												{zh ? CATEGORY_LABELS[goal.category].zh : CATEGORY_LABELS[goal.category].en}
											</span>
											<span className="text-xs tabular-nums text-muted-foreground">
												{repeatLabel(goal, zh)} {goal.reminderTime}
											</span>
											{goal.streak > 0 && (
												<span className="inline-flex items-center gap-0.5 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary tabular-nums">
													<FlameIcon className="size-3" />
													{zh ? `连续 ${goal.streak} 天` : `${goal.streak}d streak`}
												</span>
											)}
											{goal.paused && (
												<span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
													{zh ? "已暂停" : "Paused"}
												</span>
											)}
										</div>
										{goal.note && <p className="text-xs text-muted-foreground">{goal.note}</p>}
									</div>
									<span className={`shrink-0 text-xs font-medium ${goal.checkedInToday ? "text-primary" : "text-muted-foreground"}`}>
										{goal.checkedInToday
											? (zh ? "今日已打卡" : "Done today")
											: goal.scheduledToday
												? (zh ? "今日待打卡" : "Pending today")
												: (zh ? "今日不排期" : "Not today")}
									</span>
								</div>
								<div className="flex flex-wrap items-center gap-2">
									<button
										type="button"
										disabled={busy || goal.paused}
										className={`lh-button ${goal.checkedInToday ? "" : "lh-button-primary"}`}
										onClick={() => void runAction({ action: "checkin", id: goal.id, done: !goal.checkedInToday })}
									>
										{goal.checkedInToday
											? <CheckCircle2Icon className="size-3.5" />
											: <CircleIcon className="size-3.5" />}
										<span>{goal.checkedInToday ? (zh ? "取消今日打卡" : "Undo check-in") : (zh ? "今日打卡" : "Check in")}</span>
									</button>
									{goal.actionHref && cta && !goal.paused && (
										<Link href={goal.actionHref} className="lh-button">
											{cta}
										</Link>
									)}
									<button
										type="button"
										disabled={busy}
										className="lh-button"
										onClick={() => setFormMode({ kind: "edit", goal })}
									>
										{zh ? "编辑目标" : "Edit goal"}
									</button>
									<button
										type="button"
										disabled={busy}
										className="lh-button"
										onClick={() => void runAction({ action: goal.paused ? "resume" : "pause", id: goal.id })}
									>
										{goal.paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
										<span>{goal.paused ? (zh ? "恢复提醒" : "Resume") : (zh ? "暂停" : "Pause")}</span>
									</button>
									<button
										type="button"
										disabled={busy}
										className="lh-button"
										onClick={() => void runAction({ action: "trash", id: goal.id })}
									>
										<Trash2Icon className="size-3.5" />
										<span>{zh ? "移入回收站" : "Move to trash"}</span>
									</button>
								</div>
							</li>
						);
					})}
				</ul>
			)}

			{trashedGoals.length > 0 && (
				<details className="border-t pt-3" data-testid="personal-goals-trash">
					<summary className="cursor-pointer text-sm font-medium text-muted-foreground">
						{zh ? `目标回收站（${trashedGoals.length}）` : `Goals trash (${trashedGoals.length})`}
					</summary>
					<ul className="mt-2 divide-y">
						{trashedGoals.map((goal) => (
							<li key={goal.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
								<span className="min-w-0 break-words text-muted-foreground">
									{goal.title} · {goal.reminderTime}
								</span>
								<div className="flex flex-wrap gap-2">
									<button
										type="button"
										disabled={busy}
										className="lh-button"
										onClick={() => void runAction({ action: "restore", id: goal.id })}
									>
										<RotateCcwIcon className="size-3.5" />
										<span>{zh ? "恢复目标" : "Restore goal"}</span>
									</button>
									<button
										type="button"
										disabled={busy}
										className="lh-button"
										onClick={() => {
											if (window.confirm(zh ? `确定永久删除「${goal.title}」吗？删除后无法找回。` : `Permanently delete "${goal.title}"?`)) {
												void runAction({ action: "purge", id: goal.id });
											}
										}}
									>
										{zh ? "永久删除" : "Delete permanently"}
									</button>
								</div>
							</li>
						))}
					</ul>
				</details>
			)}
		</section>
	);
}

function PersonalGoalForm({
	zh,
	busy,
	initial,
	submitLabel,
	onSubmit,
	onCancel,
}: {
	zh: boolean;
	busy: boolean;
	initial: GoalDraft;
	submitLabel: string;
	onSubmit: (draft: GoalDraft) => Promise<void>;
	onCancel: () => void;
}) {
	const [draft, setDraft] = useState<GoalDraft>(initial);

	const toggleDay = (day: number) => {
		setDraft((prev) => {
			const has = prev.daysOfWeek.includes(day);
			const next = has ? prev.daysOfWeek.filter((d) => d !== day) : [...prev.daysOfWeek, day].sort((a, b) => a - b);
			return { ...prev, daysOfWeek: next.length ? next : [day] };
		});
	};

	return (
		<form
			data-testid="personal-goal-form"
			className="space-y-3 rounded-lg border border-border bg-card p-4"
			onSubmit={async (event) => {
				event.preventDefault();
				if (!draft.title.trim()) return;
				await onSubmit(draft);
			}}
		>
			<div className="grid gap-3 sm:grid-cols-2">
				<label className="block space-y-1 text-xs">
					<span className="font-medium text-muted-foreground">{zh ? "目标名称" : "Goal name"}</span>
					<Input
						required
						placeholder={zh ? "例如：英语口语 15 分钟 / 每天读 10 页" : "e.g. English speaking 15m"}
						value={draft.title}
						onChange={(event) => setDraft((prev) => ({ ...prev, title: event.target.value }))}
					/>
				</label>
				<label className="block space-y-1 text-xs">
					<span className="font-medium text-muted-foreground">{zh ? "每日提醒时间（北京时间）" : "Daily reminder (HH:mm)"}</span>
					<Input
						type="time"
						required
						value={draft.reminderTime}
						onChange={(event) => setDraft((prev) => ({ ...prev, reminderTime: event.target.value }))}
					/>
				</label>
				<label className="block space-y-1 text-xs">
					<span className="font-medium text-muted-foreground">{zh ? "分类" : "Category"}</span>
					<select
						className="lh-field w-full"
						value={draft.category}
						onChange={(event) => {
							const category = event.target.value as PersonalGoalCategory;
							setDraft((prev) => ({
								...prev,
								category,
								actionKind: category === "language" ? "language_chat" : prev.actionKind === "language_chat" ? "checkin" : prev.actionKind,
							}));
						}}
					>
						<option value="habit">{zh ? "习惯" : "Habit"}</option>
						<option value="language">{zh ? "语言" : "Language"}</option>
						<option value="study">{zh ? "学习" : "Study"}</option>
						<option value="other">{zh ? "其它" : "Other"}</option>
					</select>
				</label>
				<label className="block space-y-1 text-xs">
					<span className="font-medium text-muted-foreground">{zh ? "重复周期" : "Repeat"}</span>
					<select
						className="lh-field w-full"
						value={draft.repeat}
						onChange={(event) => setDraft((prev) => ({ ...prev, repeat: event.target.value as PersonalGoalRepeat }))}
					>
						<option value="daily">{zh ? "每天" : "Daily"}</option>
						<option value="weekdays">{zh ? "工作日（周一至周五）" : "Weekdays"}</option>
						<option value="custom">{zh ? "自定义星期" : "Custom days"}</option>
					</select>
				</label>
				<label className="block space-y-1 text-xs">
					<span className="font-medium text-muted-foreground">{zh ? "关联动作" : "Linked action"}</span>
					<select
						className="lh-field w-full"
						value={draft.actionKind}
						onChange={(event) => setDraft((prev) => ({ ...prev, actionKind: event.target.value as PersonalGoalActionKind }))}
					>
						<option value="checkin">{zh ? "仅打卡记录连续天数" : "Check-in & streak only"}</option>
						<option value="language_chat">{zh ? "一键打开外语练习" : "Open language practice"}</option>
						<option value="review">{zh ? "一键进入轻复习" : "Open quick review"}</option>
					</select>
				</label>
				{draft.actionKind === "language_chat" && (
					<label className="block space-y-1 text-xs">
						<span className="font-medium text-muted-foreground">{zh ? "目标语种" : "Target language"}</span>
						<select
							className="lh-field w-full"
							value={draft.actionTarget}
							onChange={(event) => setDraft((prev) => ({ ...prev, actionTarget: event.target.value }))}
						>
							<option value="">{zh ? "默认外语练习" : "Default language"}</option>
							<option value="en">{zh ? "英语 (en)" : "English (en)"}</option>
							<option value="es">{zh ? "西班牙语 (es)" : "Spanish (es)"}</option>
							<option value="ja">{zh ? "日语 (ja)" : "Japanese (ja)"}</option>
							<option value="fr">{zh ? "法语 (fr)" : "French (fr)"}</option>
							<option value="de">{zh ? "德语 (de)" : "German (de)"}</option>
						</select>
					</label>
				)}
			</div>

			{draft.repeat === "custom" && (
				<div className="space-y-1">
					<span className="block text-xs font-medium text-muted-foreground">
						{zh ? "选择星期" : "Select weekdays"}
					</span>
					<div className="flex flex-wrap gap-1.5">
						{WEEKDAY_LABELS.map((entry) => {
							const selected = draft.daysOfWeek.includes(entry.day);
							return (
								<button
									key={entry.day}
									type="button"
									aria-pressed={selected}
									onClick={() => toggleDay(entry.day)}
									className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
										selected ? "border-primary bg-primary/10 font-medium text-primary" : "border-border text-muted-foreground hover:bg-accent"
									}`}
								>
									{zh ? `周${entry.zh}` : entry.en}
								</button>
							);
						})}
					</div>
				</div>
			)}

			<label className="block space-y-1 text-xs">
				<span className="font-medium text-muted-foreground">{zh ? "备注（可选）" : "Note (optional)"}</span>
				<Input
					placeholder={zh ? "例如：23:00 前放下手机；或口语练习主题" : "Optional reminder note"}
					value={draft.note}
					onChange={(event) => setDraft((prev) => ({ ...prev, note: event.target.value }))}
				/>
			</label>

			<label className="flex items-center gap-2 text-xs">
				<input
					type="checkbox"
					checked={draft.reminderEnabled}
					onChange={(event) => setDraft((prev) => ({ ...prev, reminderEnabled: event.target.checked }))}
				/>
				<span>{zh ? "到点主动弹出提醒（每日一次）" : "Proactive reminder at scheduled time (once daily)"}</span>
			</label>

			<div className="flex flex-wrap gap-2">
				<button type="submit" className="lh-button lh-button-primary" disabled={busy || !draft.title.trim()}>
					{submitLabel}
				</button>
				<button type="button" className="lh-button" disabled={busy} onClick={onCancel}>
					{zh ? "取消" : "Cancel"}
				</button>
			</div>
		</form>
	);
}
