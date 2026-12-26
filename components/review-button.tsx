"use client";

/**
 * SPACED REVIEW DOOR (fork feature, 2026-11-09): the sidebar's third door.
 * Shows how many propositions are due (FSRS over the graph + practice
 * history, GET /api/review) and opens a practice session seeded with the
 * most-due picks. The practice agent tags each problem with its target id;
 * each conclude then counts as one review — no separate grading UI.
 */

import { useT, useI18n, englishT, type T, type Locale } from "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDownIcon, RepeatIcon } from "lucide-react";
import { Popover } from "radix-ui";
import type { ReviewItem, ReviewSnapshot } from "@/src/core";
import { SessionStarter } from "@/components/start-session";
import { stashOpeningPrompt } from "@/components/opening-prompt";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { Hint } from "@/components/ui/hint";
import { DOOR } from "@/components/door-style";
import { languageName } from "@/components/language/language-picker";

import { quickReviewHref, reviewGroupsForStart, reviewLessonBody, type PreparedReview, type ReviewGroup } from "./review-session";
export { reviewLessonBody, reviewSessionBody } from "./review-session";

type ReviewView = ReviewSnapshot & { prepared?: PreparedReview | null };

async function readReviewError(response: Response, fallback: string): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text) as { error?: string };
		if (body?.error) return body.error;
	} catch { /* plain text response */ }
	return text.trim() || `${fallback} (HTTP ${response.status})`;
}

export async function startReviewGroup(group: { key: string }, fetchLike: typeof fetch, t: T = englishT, locale: Locale = "en", preparedId?: string) {
	const response = await fetchLike("/api/review", {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ groupKey: group.key, locale, preparedId }),
	});
	if (!response.ok) throw new Error(await readReviewError(response, t("lang.review.startFailed")));
	const { id, openingPrompt } = await response.json() as { id: string; openingPrompt?: string };
	if (openingPrompt !== undefined && !stashOpeningPrompt(id, openingPrompt)) throw new Error(t("lang.review.startFailed"));
	return `/chat/${id}`;
}

export function ReviewGroups({ groups, busy, onSelect }: {
	groups: ReviewSnapshot["groups"];
	busy: boolean;
	onSelect: (group: ReviewGroup) => void;
}) {
	const t = useT();
	return (
		<div data-testid="review-groups" className="space-y-1">
			<p className="mb-2 px-2 text-sm font-medium">{t("lang.review.choose")}</p>
			{groups.map((group) => (
				<button key={group.key} type="button" disabled={busy || group.picks.length === 0}
					onClick={() => onSelect(group)} data-review-group={group.key}
					className="flex min-h-11 w-full items-center justify-between gap-4 rounded-md px-2 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">
					<span>{group.language ? languageName(group.language.target) : t("lang.review.knowledge")}</span>
					<span className="shrink-0 text-xs text-muted-foreground">
						{group.due === 0 && group.picks.length > 0 ? t("review.early") : t("lang.review.groupDue", { n: group.due })}
					</span>
				</button>
			))}
		</div>
	);
}

export function reviewHint(snapshot: ReviewSnapshot | null, t: T = englishT, locale?: Locale): string {
	if (!snapshot) return t("main.spacedReview");
	const due = snapshot.dueReviews.length + snapshot.dueNew.length;
	if (snapshot.stats.scheduled === 0) return t("lang.review.empty");
	if (due === 0) {
		const next = snapshot.scheduled.find((i) => Date.parse(i.due) > Date.parse(snapshot.now));
		return next ? t("main.reviewNext", { date: new Date(next.due).toLocaleString(locale) }) : t("lang.review.noneDue");
	}
	const parts = [t("main.reviewDue", { n: snapshot.dueReviews.length }), t("main.reviewNew", { n: snapshot.dueNew.length })];
	if (snapshot.newBacklog > 0) parts.push(t("main.reviewBacklog", { n: snapshot.newBacklog }));
	return t("main.reviewSession", { parts: parts.join(" · "), n: snapshot.sessionPicks.length });
}

export function ReviewButton() {
	const t = useT();
	const { locale } = useI18n();
	const router = useRouter();
	const [snapshot, setSnapshot] = useState<ReviewView | null>(null);
	const [busy, setBusy] = useState(false);
	const opening = useRef<Promise<string> | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [open, setOpen] = useState(false);
	const [mobile, setMobile] = useState(false);
	useEffect(() => { const media = matchMedia("(max-width: 639px)"); const update = () => setMobile(media.matches); update(); media.addEventListener("change",update); return () => media.removeEventListener("change",update); }, []);

	// Only the newest request may land: an older response arriving late
	// must not resurrect already-reviewed picks.
	const latest = useRef(0);
	const refresh = useCallback(async () => {
		const ticket = ++latest.current;
		try {
			const res = await fetch("/api/review", { cache: "no-store", headers: { "Accept-Language": locale } });
			if (!res.ok) throw new Error(await readReviewError(res, t("lang.review.failed")));
			const next = (await res.json()) as ReviewView;
			if (ticket === latest.current) {
				setSnapshot(next);
				setError(null);
			}
		} catch (cause) {
			if (ticket === latest.current) setError(cause instanceof Error && cause.message ? cause.message : t("lang.review.failed"));
		}
	}, [t, locale]);

	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const schedule = useCallback(() => {
		if (timer.current) clearTimeout(timer.current);
		timer.current = setTimeout(() => void refresh(), 500);
	}, [refresh]);
	useServerEvent("turn-settled", schedule);
	useServerEvent("chats-changed", schedule);
	useServerEvent("sources-changed", schedule);
	useServerEvent("activity-changed", schedule);
	useServerEvent("graph-changed", schedule);
	useServerResync(() => void refresh());
	useEffect(() => {
		void refresh();
		// Due times pass while the app sits open.
		const interval = setInterval(() => void refresh(), 5 * 60 * 1000);
		return () => {
			clearInterval(interval);
			if (timer.current) clearTimeout(timer.current);
		};
	}, [refresh]);

	const due = snapshot ? snapshot.groups.reduce((total, group) => total + group.due, 0) : 0;
	const groups = snapshot ? reviewGroupsForStart(snapshot) : [];
	const available = groups.filter((group) => group.picks.length > 0);
	const teaching = snapshot?.needsTeaching ?? [];

	const start = async (group: { key: string }, preparedId?: string) => {
		if (opening.current) return;
		setBusy(true);
		setError(null);
		opening.current = startReviewGroup(group, fetch, t, locale, preparedId);
		try {
			const target = await opening.current;
			setOpen(false);
			router.push(target);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : t("lang.review.startFailed"));
		} finally {
			opening.current = null;
			setBusy(false);
		}
	};
	const teach = async (item: ReviewItem) => {
		setBusy(true);
		setError(null);
		try {
			const target = await new SessionStarter().start(reviewLessonBody(item, t), fetch);
			setOpen(false);
			router.push(target);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : t("lang.review.startFailed"));
		} finally {
			setBusy(false);
		}
	};

	const trigger = <button
		type="button"
		data-testid="start-review"
		disabled={busy}
		aria-busy={busy}
		onClick={() => router.push(quickReviewHref(5))}
		className={`${DOOR} min-w-0 flex-1 gap-1.5 px-1.5`}
	>
		<RepeatIcon className="size-4 shrink-0" />
		<span className="whitespace-nowrap" role={busy ? "status" : undefined}>{busy ? t("lang.review.preparing") : t("main.review")}</span>
		{due > 0 && (
			<span
				data-testid="review-due-count"
				className="ml-auto shrink-0 rounded-full bg-primary px-1.5 py-px text-xs font-semibold tabular-nums text-primary-foreground"
			>
				{due}
			</span>
		)}
		<span className="sr-only">{t("main.startReview")}</span>
	</button>;

	return (
		<div>
		<Popover.Root open={open} onOpenChange={setOpen}>
		<div className="flex min-w-0 items-center">
			<Hint label={error ?? reviewHint(snapshot, t, locale)} side="right">{trigger}</Hint>
			<Popover.Trigger asChild>
				<button type="button" disabled={busy} aria-label={t("lang.review.choose")}
					className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
					<ChevronDownIcon className="size-4" />
				</button>
			</Popover.Trigger>
		</div>
		<Popover.Portal>
			{/* The mobile sheet is viewport-fixed, so it needs no positioning box from Popper. */}
			<div className="contents max-sm:[&>[data-radix-popper-content-wrapper]]:contents">
				<Popover.Content side={mobile ? "bottom" : "right"} align="start" sideOffset={8} collisionPadding={12}
					aria-label={t("lang.review.choose")}
					className="z-50 rounded-lg border bg-background p-2 text-foreground shadow-md sm:w-[min(18rem,calc(100vw-1.5rem))] max-sm:fixed max-sm:inset-x-3 max-sm:bottom-[max(12px,env(safe-area-inset-bottom))] max-sm:max-h-[70dvh] max-sm:overflow-y-auto max-sm:[&_button]:min-h-11">
					{available.length > 0 && (
						<div>
							<p className="px-2 py-2 text-xs font-medium text-muted-foreground">{t("review.deepPractice")}</p>
							<ReviewGroups
								groups={groups}
								busy={busy}
								onSelect={(group) => {
									setOpen(false);
									router.push(quickReviewHref(5, group.key));
								}}
							/>
							<div className="mt-1 border-t border-border pt-1">
								<button
									type="button"
									disabled={busy}
									data-testid="review-dialogue-fallback"
									onClick={() => void start(available[0]!)}
									className="w-full rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
								>
									{t("review.switchToDialogue")}
								</button>
							</div>
						</div>
					)}
					{available.length === 0 && teaching.length === 0 && (
						<p className="px-2 py-1 text-sm">{error ?? (snapshot ? reviewHint(snapshot, t, locale) : t("review.loading"))}</p>
					)}
					{teaching.length > 0 && <div className="space-y-1 p-1" data-testid="review-teaching">
						<p className="px-1 py-2 text-sm font-medium">{t("review.needsTeachingCount", { n: teaching.length })}</p>
						{teaching.map((item) => <button key={item.id} type="button" disabled={busy}
							onClick={() => void teach(item)} className="w-full rounded-md p-2 text-left text-sm hover:bg-accent">
							<span className="block break-words">{item.name}</span>
							<span className="text-xs text-primary">{t("review.openTeaching")}</span>
						</button>)}
					</div>}
				</Popover.Content>
			</div>
		</Popover.Portal>
		</Popover.Root>
		{error && <p role="alert" className="px-2 pb-2 text-xs leading-relaxed text-destructive">{error}</p>}
		{teaching.length > 0 && <p className="pb-1 pl-8 pr-2 text-xs text-muted-foreground">
			{t("review.needsTeachingCount", { n: teaching.length })}
		</p>}
		{!error && due === 0 && teaching.length === 0 && snapshot && (
			<p className="truncate pb-1 pl-8 pr-2 text-xs text-muted-foreground" title={reviewHint(snapshot, t, locale)}>
				{reviewHint(snapshot, t, locale)}
			</p>
		)}
		</div>
	);
}
