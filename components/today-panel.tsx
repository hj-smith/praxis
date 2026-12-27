"use client";

/**
 * TODAY — the home's answer to "what do I do now?".
 *
 * The home is the knowledge map; a map alone does not say where to go next.
 * This panel floats over its top-left corner and names the three things a
 * returning learner needs: what is due for review, which session is waiting
 * for them, and where to start something new. It collapses to a single chip
 * so the map stays usable, and remembers that choice on this device.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, DumbbellIcon, LanguagesIcon, PlusIcon } from "lucide-react";
import type { ChatListItem, ReviewSnapshot } from "@/src/core";
import { ReviewButton } from "@/components/review-button";
import { displayTitle } from "@/components/session-title";
import { useServerEvent } from "@/components/server-events";
import { useI18n, useT } from "@/lib/i18n";
import { RecallSuggestions } from "@/components/recall-suggestions"; // [recall]
import { openLibrary } from "@/components/library-events"; // [recall]
import { PersonalGoalReminderBanner } from "@/components/companion/personal-goals-card";
import { TonightFocusCard } from "@/components/companion/tonight-focus-card";

const COLLAPSED_KEY = "lh.today.collapsed";
const BUDGET_KEY = "lh.today.budget";
const BUDGETS = [5, 15, 30] as const;
type TodayBudget = typeof BUDGETS[number];
type TodayAction = { id: string; kind: string; title: string; reason: string; estimatedMinutes: number; href: string; chatId?: string; sourceId?: string };
type TodayActionsResponse = { budgetMinutes: TodayBudget; primary: TodayAction | null; alternatives: TodayAction[]; dueCount: number; reviewEstimatedMinutes: number; sourceDirectoryError?: string };

export async function requestTodayData<T>(path: string, body?: unknown): Promise<T> {
	const response = await fetch(path, {
		cache: "no-store",
		...(body === undefined ? undefined : {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	});
	if (response.ok) return response.json();
	const status = `HTTP ${response.status} ${response.statusText}`.trim();
	if (response.headers.get("Content-Type")?.startsWith("text/plain")) {
		throw new Error((await response.text()).trim() || status);
	}
	const data = await response.json().catch(() => null) as {
		error?: string; data?: { error?: string }; detail?: string; spoken?: string;
	} | null;
	throw new Error(data?.error || data?.data?.error || data?.detail || data?.spoken || status);
}

/** Pure: the soonest future due time among scheduled items, if any. */
export function nextReviewTime(snapshot: ReviewSnapshot | null): Date | null {
	if (!snapshot) return null;
	const now = Date.parse(snapshot.now);
	let soonest: number | null = null;
	for (const item of snapshot.scheduled) {
		const due = Date.parse(item.due);
		if (due > now && (soonest === null || due < soonest)) soonest = due;
	}
	return soonest === null ? null : new Date(soonest);
}

/** Pure: the session most worth returning to — one waiting on the learner
 *  first, otherwise the most recently active unfinished one. Legacy spaced-review
 *  dialogue sessions are skipped here so learners return to normal lessons or
 *  use the zero-wait quick review deck instead. */
export function sessionToContinue(chats: readonly ChatListItem[]): ChatListItem | null {
	const unfinished = chats.filter((chat) => {
		if (chat.completed || chat.practiceCompleted) return false;
		const title = (chat.title ?? "").trim();
		if (/^(?:间隔复习|spaced review)\b/i.test(title)) return false;
		if (chat.kind === "practice" && title.includes("间隔复习")) return false;
		return true;
	});
	const waiting = unfinished.find((chat) => chat.pendingQuestion || chat.pendingProblem);
	return waiting ?? unfinished.find((chat) => chat.messageCount > 0) ?? null;
}

function whenLabel(date: Date, locale: string): string {
	const sameDay = date.toDateString() === new Date().toDateString();
	const time = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
	if (sameDay) return time;
	const day = date.toLocaleDateString(locale, { month: "short", day: "numeric", weekday: "short" });
	return `${day} ${time}`;
}

function isEveningShanghai(nowMs: number = Date.now()): boolean {
	const sh = new Date(nowMs + 8 * 3600_000);
	const h = sh.getUTCHours();
	return h >= 20 || h < 5;
}

export function TodayPanel({ onStartLesson }: { onStartLesson?: () => void }) {
	const t = useT();
	const { locale } = useI18n();
	const [collapsed, setCollapsed] = useState(false);
	const [eveningFirst, setEveningFirst] = useState(() => isEveningShanghai());
	useEffect(() => {
		const update = () => setEveningFirst(isEveningShanghai());
		const timer = setInterval(update, 60_000);
		document.addEventListener("visibilitychange", update);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", update);
		};
	}, []);
	const [review, setReview] = useState<ReviewSnapshot | null>(null);
	const [chats, setChats] = useState<ChatListItem[] | null>(null);
	const [refreshError, setRefreshError] = useState("");
	const [budget, setBudget] = useState<TodayBudget>(5);
	const [budgetActions, setBudgetActions] = useState<TodayActionsResponse>();
	const [budgetError, setBudgetError] = useState("");

	useEffect(() => {
		try {
			setCollapsed(window.localStorage.getItem(COLLAPSED_KEY) === "1");
		} catch {
			/* private windows: the panel simply starts open */
		}
	}, []);
	useEffect(() => {
		try {
			const saved = Number(window.localStorage.getItem(BUDGET_KEY));
			if (BUDGETS.includes(saved as TodayBudget)) setBudget(saved as TodayBudget);
		} catch { /* first visit stays at five minutes */ }
	}, []);
	const loadBudgetActions = useCallback(async (nextBudget: TodayBudget) => {
		try {
			const response = await requestTodayData<TodayActionsResponse>(`/api/today/actions?budget=${nextBudget}&locale=${encodeURIComponent(locale)}`);
			setBudgetActions(response);
			setBudgetError("");
		} catch (cause) {
			setBudgetError(cause instanceof Error ? cause.message : String(cause));
		}
	}, [locale]);
	useEffect(() => { void loadBudgetActions(budget); }, [budget, loadBudgetActions]);
	const selectBudget = (nextBudget: TodayBudget) => {
		setBudget(nextBudget);
		try { window.localStorage.setItem(BUDGET_KEY, String(nextBudget)); } catch { /* still works for this visit */ }
	};
	const toggle = () => {
		setCollapsed((value) => {
			try {
				window.localStorage.setItem(COLLAPSED_KEY, value ? "0" : "1");
			} catch {
				/* not persisted; still toggles for this visit */
			}
			return !value;
		});
	};

	const latest = useRef(0);
	const refresh = useCallback(async () => {
		const ticket = ++latest.current;
		const [reviewResult, chatsResult] = await Promise.allSettled([
			requestTodayData<ReviewSnapshot>("/api/review"),
			requestTodayData<{ chats: ChatListItem[] }>("/api/chats"),
		]);
		if (ticket !== latest.current) return;
		if (reviewResult.status === "fulfilled") setReview(reviewResult.value);
		if (chatsResult.status === "fulfilled") setChats(chatsResult.value.chats);
		setRefreshError([reviewResult, chatsResult].flatMap(result => result.status === "rejected"
			? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []).join(" · "));
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	useServerEvent("turn-settled", () => void refresh());
	useServerEvent("chats-changed", () => void refresh());

	const due = review ? review.dueReviews.length + review.dueNew.length : 0;
	const next = nextReviewTime(review);
	const resume = chats ? sessionToContinue(chats) : null;

	if (collapsed) {
		return (
			<button
				type="button"
				data-testid="today-expand"
				onClick={toggle}
				className="flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-foreground shadow-sm transition-colors hover:bg-accent"
			>
				{t("shell.today.expand")}
				{due > 0 && <span className="rounded-full bg-primary px-1.5 text-xs font-semibold text-primary-foreground tabular-nums">{due}</span>}
				<ChevronDownIcon className="size-3.5 text-muted-foreground" />
			</button>
		);
	}

	return (
		<section
			data-testid="today-panel"
			aria-label={t("shell.today")}
			// [recall] Keep longer recommendations scrollable above the home composer.
			className="md:max-h-[calc(100dvh-13rem)] w-full md:w-[20rem] max-w-[calc(100vw-2rem)] md:overflow-y-auto
				rounded-xl border border-border bg-card p-4 shadow-sm"
		>
			<div className="flex items-center justify-between">
				<h2 className="text-base font-semibold text-foreground">{t("shell.today")}</h2>
				<button
					type="button"
					data-testid="today-collapse"
					aria-label={t("shell.today.collapse")}
					onClick={toggle}
					className="rounded-md p-1 max-sm:min-h-11 max-sm:min-w-11 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<ChevronUpIcon className="size-4" />
				</button>
			</div>

			{refreshError && <p role="alert" className="mt-2 break-words text-sm text-destructive">{t("shell.today.refreshFailed", { reason: refreshError })}</p>}

			{eveningFirst && <TonightFocusCard compact />}

			<div className="mt-3 flex gap-1.5" role="group" aria-label="学习时间">
				{BUDGETS.map(value => <button key={value} type="button" aria-pressed={budget === value} data-today-budget={value}
					onClick={() => selectBudget(value)} className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${budget === value ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:bg-accent"}`}>{value} {t("shell.today.minutes")}</button>)}
			</div>
			{budgetError && <p role="status" className="mt-2 break-words text-xs text-destructive">{budgetError}</p>}
			{budgetActions?.sourceDirectoryError && (
				<p role="alert" data-testid="today-source-dir-error" className="mt-2 break-words rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive">
					{locale === "zh-CN"
						? `资料快筛暂不可用（资料目录读取失败：${budgetActions.sourceDirectoryError}）`
						: `Source quick-skim unavailable (failed to read source directory: ${budgetActions.sourceDirectoryError})`}
				</p>
			)}
			{budgetActions?.primary && <section className="mt-3 rounded-lg border border-border bg-background p-3" data-testid="today-primary-action">
				<p className="text-xs font-medium text-muted-foreground">{t("shell.today.recommended")}</p>
				<h3 className="mt-1 text-sm font-semibold">{budgetActions.primary.title}</h3>
				<p className="mt-1 text-sm text-muted-foreground">{budgetActions.primary.reason}</p>
				<div className="mt-2 flex items-center justify-between gap-2"><span className="text-xs text-muted-foreground">{budgetActions.primary.estimatedMinutes} {t("shell.today.minutes")}</span><Link href={budgetActions.primary.href} className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90">{t("shell.today.startRecommendation")}</Link></div>
			</section>}
			{(budgetActions?.alternatives?.length ?? 0) > 0 && <div className="mt-2 space-y-1" data-testid="today-alternatives">{budgetActions!.alternatives.slice(0, 2).map(action => <Link key={action.id} href={action.href} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"><span className="min-w-0 truncate">{action.title}</span><span className="shrink-0 text-xs text-muted-foreground">{action.estimatedMinutes} {t("shell.today.minutes")}</span></Link>)}</div>}

			{review && <div className="mt-3">
				{due > 0 ? (
					<>
						<p className="text-sm font-medium text-foreground">{t("shell.today.reviewDue", { n: due })}</p>
						<p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
							{locale === "zh-CN"
								? `已学到期 ${review.dueReviews.length} · 今日新学 ${review.dueNew.length}`
								: `${review.dueReviews.length} review · ${review.dueNew.length} new`}
						</p>
					</>
				) : (
					<p className="text-sm text-muted-foreground">
						{next
							? t("shell.today.reviewNext", { when: whenLabel(next, locale) })
							: review && review.stats.scheduled === 0
								? t("shell.today.reviewEmpty")
								: t("shell.today.reviewNone")}
					</p>
				)}
				{due > 0 && (
					<div className="mt-1.5 -mx-2">
						<ReviewButton />
					</div>
				)}
			</div>}

			{!eveningFirst && <TonightFocusCard compact />}

			<PersonalGoalReminderBanner />

			{resume && (
				<div className="mt-4 border-t border-border pt-3">
					<p className="text-xs font-medium text-muted-foreground">{t("shell.today.continue")}</p>
					<Link
						href={`/chat/${resume.id}`}
						data-testid="today-continue"
						className="group mt-1 flex items-start gap-2 rounded-md px-2 py-1.5 -mx-2 transition-colors hover:bg-accent"
					>
						<span className="min-w-0 flex-1">
							<span className="line-clamp-2 text-sm font-medium text-foreground">{displayTitle(resume.title, resume.kind)}</span>
							<span className="mt-0.5 block text-xs text-muted-foreground">
								{resume.pendingQuestion || resume.pendingProblem ? t("shell.today.waitingAnswer") : t("shell.today.inProgress")}
							</span>
						</span>
						<ArrowRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
					</Link>
				</div>
			)}

			<RecallSuggestions /> {/* [recall] */}

			<div className="mt-4 border-t border-border pt-3">
				<p className="text-xs font-medium text-muted-foreground">{t("shell.today.start")}</p>
				<div className="mt-1.5 flex flex-wrap gap-1.5">
					<button type="button" onClick={onStartLesson} className={START}>
						<PlusIcon className="size-3.5" />
						{t("shell.today.startLesson")}
					</button>
					<Link href="/chat/new?mode=practice" className={START}>
						<DumbbellIcon className="size-3.5" />
						{t("shell.today.startPractice")}
					</Link>
					<Link href="/chat/new?language=1" className={START}>
						<LanguagesIcon className="size-3.5" />
						{t("shell.today.startLanguage")}
					</Link>
					<button type="button" onClick={openLibrary} className={START} data-testid="library-open">
						{t("recall.library.open")}
					</button>
				</div>
			</div>
		</section>
	);
}

const START =
	"flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground transition-colors hover:bg-accent";
