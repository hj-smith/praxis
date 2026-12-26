"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { LearnerPerformance, LearnerProfile, ReviewItem, ReviewSnapshot } from "@/src/core";
import { useI18n, useT } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { SessionStarter } from "@/components/start-session";
import { useSettingsDialog } from "@/components/settings/settings-dialog";
import { LEARNER_PROFILE_CHANGED, ProgressFitStatus } from "@/components/progress-fit-status";
import { languageName } from "@/components/language/language-picker";
import { useServerEvent, useServerResync } from "@/components/server-events";

function ProgressSection({ title, hint, children, testid }: {
	title: string;
	hint?: string;
	children: ReactNode;
	testid?: string;
}) {
	return (
		<section className="min-w-0 border-t border-border pt-6" data-testid={testid}>
			<h2 className="text-lg font-semibold">{title}</h2>
			{hint && <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{hint}</p>}
			<div className="mt-4">{children}</div>
		</section>
	);
}

function EmptyEvidence({ children }: { children: ReactNode }) {
	return <p className="py-2 text-sm leading-relaxed text-muted-foreground">{children}</p>;
}

function PerformanceRows({ rows }: { rows: Array<LearnerPerformance & { id: string; label: string }> }) {
	const t = useT();
	const { locale } = useI18n();
	const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
	return rows.length === 0 ? <EmptyEvidence>{t("review.noEvidence")}</EmptyEvidence> : (
		<ul className="divide-y divide-border">
			{rows.map((row) => (
				<li key={row.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 text-sm">
					<span className="min-w-0 break-words">{row.label}</span>
					<span className="ml-auto shrink-0 tabular-nums">
						{row.rate === null ? t("review.noData") : percent.format(row.rate)}
					</span>
					<span className="w-full text-xs text-muted-foreground">
						{t("review.correctOf", { correct: row.independentCorrect, total: row.attempts })}
					</span>
				</li>
			))}
		</ul>
	);
}

async function readProgressError(response: Response, fallback: string): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text) as { error?: string };
		if (body?.error) return body.error;
	} catch { /* plain text response */ }
	return text.trim() || `${fallback} (HTTP ${response.status})`;
}

export function ProgressDashboard() {
	const t = useT();
	const { locale } = useI18n();
	const router = useRouter();
	const settings = useSettingsDialog();
	const [data, setData] = useState<{ profile: LearnerProfile; review: ReviewSnapshot } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [starting, setStarting] = useState<string | null>(null);
	const starter = useRef(new SessionStarter());
	const refresh = useCallback(async () => {
		setError(null);
		try {
			const [profileResponse, reviewResponse] = await Promise.all([
				fetch("/api/profile", { cache: "no-store" }),
				fetch("/api/review", { cache: "no-store" }),
			]);
			if (!profileResponse.ok) throw new Error(await readProgressError(profileResponse, t("review.loadFailed")));
			if (!reviewResponse.ok) throw new Error(await readProgressError(reviewResponse, t("review.loadFailed")));
			const profile = await profileResponse.json() as LearnerProfile;
			const review = await reviewResponse.json() as ReviewSnapshot;
			setData({ profile, review });
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : t("review.loadFailed"));
		}
	}, [t]);
	useEffect(() => { void refresh(); }, [refresh]);
	useEffect(() => {
		const onProfileChange = () => void refresh();
		window.addEventListener(LEARNER_PROFILE_CHANGED, onProfileChange);
		return () => window.removeEventListener(LEARNER_PROFILE_CHANGED, onProfileChange);
	}, [refresh]);
	useServerEvent("turn-settled", () => void refresh());
	useServerEvent("chats-changed", () => void refresh());
	useServerEvent("sources-changed", () => void refresh());
	useServerEvent("profile-changed", () => void refresh());
	useServerResync(() => void refresh());

	const startLesson = async (item: ReviewItem) => {
		setStarting(item.id);
		setError(null);
		try {
			const path = await starter.current.start({
				title: t("review.shortLessonPrompt", { name: item.name }),
				graphContext: { propositions: [{ id: item.id, name: item.name, statement: item.statement }] },
				...(item.language ? { language: item.language } : {}),
			}, fetch);
			router.push(path);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : t("review.startFailed"));
		} finally {
			setStarting(null);
		}
	};
	const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
	return (
		<main className="flex h-dvh min-w-0 flex-col bg-background text-foreground" data-testid="progress-page">
			<TopBar><h1 className="text-base font-semibold sm:text-lg">{t("review.progress")}</h1></TopBar>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto max-w-5xl space-y-8 px-5 py-7 sm:px-8 sm:py-10">
					<div className="flex flex-wrap items-start justify-between gap-4">
						<div>
							<p className="text-2xl font-semibold">{t("review.progress")}</p>
							<p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">{t("review.subtitle")}</p>
						</div>
						<button type="button" className="lh-button" onClick={() => settings.open("profile")}>
							{t("review.openProfile")}
						</button>
					</div>
					{error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
						<p>{error}</p>
						<button type="button" className="lh-button" onClick={() => void refresh()}>{t("review.retry")}</button>
					</div>}
					{data === null ? !error && <p role="status" className="text-sm text-muted-foreground">{t("review.loading")}</p> : <>
						<dl className="grid gap-6 border-y border-border py-6 sm:grid-cols-3" data-testid="progress-summary">
							<div>
								<dt className="text-sm text-muted-foreground">{t("review.onTime")}</dt>
								<dd className="mt-1 text-3xl font-semibold tabular-nums">
									{data.review.stats.scheduledReviews === 0 ? "—"
										: `${Math.round((data.review.stats.onTimeReviews / data.review.stats.scheduledReviews) * 100)}%`}
								</dd>
								<dd className="mt-2 text-xs leading-relaxed text-muted-foreground">
									{t("review.onTimeDetail", { done: data.review.stats.onTimeReviews, total: data.review.stats.scheduledReviews })}
								</dd>
							</div>
							<div>
								<dt className="text-sm text-muted-foreground">{t("review.backlog")}</dt>
								<dd className="mt-1 text-3xl font-semibold tabular-nums">
									{data.review.dueReviews.length + data.review.dueNew.length}
								</dd>
								<dd className="mt-2 text-xs leading-relaxed text-muted-foreground">
									{locale === "zh-CN"
										? `已学到期 ${data.review.dueReviews.length} 项 · 今日新学 ${data.review.dueNew.length} 项`
										: `${data.review.dueReviews.length} due reviews · ${data.review.dueNew.length} new today`}
								</dd>
							</div>
							<div>
								<dt className="text-sm text-muted-foreground">{t("review.newLimit")}</dt>
								<dd className="mt-1 text-3xl font-semibold tabular-nums">{data.review.stats.dailyNewLimit}</dd>
								<dd className="mt-2 text-xs leading-relaxed text-muted-foreground">
									{t("review.pendingNew", { n: data.review.newBacklog })}
								</dd>
							</div>
						</dl>
						<ProgressSection title={t("review.independent")} hint={t("review.independentHint")} testid="weekly-correctness">
							{data.profile.automatic.weeklyCorrectness.length === 0
								? <EmptyEvidence>{t("review.noEvidence")}</EmptyEvidence>
								: <ul className="space-y-4">
									{data.profile.automatic.weeklyCorrectness.map((week) => (
										<li key={week.from} className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
											<span>{t("review.week", { date: new Date(week.from).toLocaleDateString(locale) })}</span>
											<span className="tabular-nums">{week.rate === null ? "—" : percent.format(week.rate)}</span>
											<div aria-hidden="true" className="col-span-2 h-1.5 overflow-hidden rounded-sm bg-muted">
												<div className="h-full bg-primary" style={{ width: `${(week.rate ?? 0) * 100}%` }} />
											</div>
											<span className="col-span-2 text-xs text-muted-foreground">{t("review.attempts", { n: week.attempts })}</span>
										</li>
									))}
								</ul>}
						</ProgressSection>
						<ProgressSection title={t("review.needsTeaching")} hint={t("review.needsTeachingHint")} testid="needs-teaching">
							{data.review.needsTeaching.length === 0 ? <EmptyEvidence>{t("review.noTeaching")}</EmptyEvidence>
								: <ul className="divide-y divide-border">{data.review.needsTeaching.map((item) => (
									<li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
										<div className="min-w-0 flex-1 basis-48">
											<p className="break-words text-sm font-medium">{item.name}</p>
											<p className="mt-1 break-words text-sm leading-relaxed text-muted-foreground">{item.statement}</p>
										</div>
										<button type="button" className="lh-button lh-button-primary" disabled={starting !== null}
											onClick={() => void startLesson(item)} data-testid={`short-lesson-${item.id}`}>
											{t(starting === item.id ? "review.starting" : "review.shortLesson")}
										</button>
									</li>
								))}</ul>}
						</ProgressSection>
						<div className="grid gap-8 md:grid-cols-2">
							<ProgressSection title={t("review.overconfident")} hint={t("review.overconfidentHint")} testid="overconfident">
								{data.review.overconfident.length === 0 ? <EmptyEvidence>{t("review.noOverconfidence")}</EmptyEvidence>
									: <ul className="divide-y divide-border">{data.review.overconfident.map((item) => (
										<li key={item.id} className="py-3 text-sm">
											<p className="break-words font-medium">{item.name}</p>
											<p className="mt-1 break-words leading-relaxed text-muted-foreground">{item.statement}</p>
										</li>
									))}</ul>}
							</ProgressSection>
							<ProgressSection title={t("review.confusions")} hint={t("review.confusionsHint")} testid="confusion-pairs">
								{data.review.confusionPairs.length === 0 ? <EmptyEvidence>{t("review.noConfusions")}</EmptyEvidence>
									: <ul className="divide-y divide-border">{data.review.confusionPairs.map((pair) => {
										const nodes = [...data.review.scheduled, ...data.review.needsTeaching];
										const a = nodes.find((item) => item.id === pair.a);
										const b = nodes.find((item) => item.id === pair.b);
										return <li key={`${pair.a}:${pair.b}`} className="py-3 text-sm">
											<p className="break-words">{a ? a.name : pair.a} / {b ? b.name : pair.b}</p>
											<p className="mt-1 text-xs text-muted-foreground">{t("review.pairCount", { n: pair.count })}</p>
										</li>;
									})}</ul>}
							</ProgressSection>
						</div>
						<div className="grid gap-8 md:grid-cols-2">
							<ProgressSection title={t("review.targets")} hint={t("review.groupHint")} testid="goal-progress">
								<PerformanceRows rows={data.profile.automatic.goals.map((goal) => ({ ...goal, label: goal.title }))} />
							</ProgressSection>
							<ProgressSection title={t("review.languages")} testid="language-progress">
								<PerformanceRows rows={data.profile.automatic.languages.map((language) => ({
									...language, id: language.target, label: languageName(language.target),
								}))} />
							</ProgressSection>
						</div>
						<ProgressSection title={t("review.fit")}>
							<ProgressFitStatus profile={data.profile} totalReviews={data.review.events.filter((event) =>
								event.missClass !== "structural" && event.missClass !== "careless" && event.missClass !== "execution").length} />
						</ProgressSection>
					</>}
				</div>
			</div>
		</main>
	);
}
