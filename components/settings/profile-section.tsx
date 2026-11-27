"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { LearnerProfile, LearnerProfilePatch, ReviewSnapshot } from "@/src/core";
import { useI18n, useT, type TranslationKey } from "@/lib/i18n";
import { LEARNER_PROFILE_CHANGED, ProgressFitStatus } from "@/components/progress-fit-status";

function ProfileEditor({ initial, review }: { initial: LearnerProfile; review: ReviewSnapshot }) {
	const t = useT();
	const { locale } = useI18n();
	const [profile, setProfile] = useState(initial);
	const [manual, setManual] = useState(initial.manual);
	const [fixed, setFixed] = useState(initial.manual.dailyNewLimit !== null);
	const [limit, setLimit] = useState(initial.manual.dailyNewLimit ?? initial.automatic.adaptiveDailyNewLimit);
	const [busy, setBusy] = useState<"save" | "refit" | null>(null);
	const [notice, setNotice] = useState<TranslationKey | null>(null);
	const [error, setError] = useState<TranslationKey | null>(null);
	const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
	const eligibleReviews = review.events.filter((event) =>
		event.missClass !== "structural" && event.missClass !== "careless" && event.missClass !== "execution").length;
	const save = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setBusy("save");
		setNotice(null);
		setError(null);
		const patch: LearnerProfilePatch = { ...manual, dailyNewLimit: fixed ? limit : null };
		try {
			const response = await fetch("/api/profile", {
				method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
			});
			if (!response.ok) throw new Error(t("review.saveFailed"));
			const next = await response.json() as LearnerProfile;
			setProfile(next);
			setManual(next.manual);
			setNotice("review.saved");
			window.dispatchEvent(new Event(LEARNER_PROFILE_CHANGED));
		} catch {
			setError("review.saveFailed");
		} finally {
			setBusy(null);
		}
	};
	const refit = async () => {
		setBusy("refit");
		setNotice(null);
		setError(null);
		try {
			const response = await fetch("/api/profile/refit", { method: "POST" });
			if (!response.ok) throw new Error(t("review.refitFailed"));
			setProfile(await response.json() as LearnerProfile);
			setNotice("review.refitDone");
			window.dispatchEvent(new Event(LEARNER_PROFILE_CHANGED));
		} catch {
			setError("review.refitFailed");
		} finally {
			setBusy(null);
		}
	};
	return (
		<form onSubmit={(event) => void save(event)} className="space-y-6 text-sm" data-testid="profile-form">
			<fieldset className="min-w-0 space-y-4">
				<legend className="mb-3 font-semibold">{t("review.preferences")}</legend>
				<label className="block space-y-2">
					<span>{t("review.order")}</span>
					<select className="lh-field min-w-0 w-full" data-testid="profile-preference" value={manual.preferenceOrder ?? ""}
						onChange={(event) => setManual({ ...manual,
							preferenceOrder: event.target.value === "" ? null : event.target.value as LearnerProfile["manual"]["preferenceOrder"],
						})}>
						<option value="">{t("review.noPreference")}</option>
						<option value="examples-first">{t("review.examples")}</option>
						<option value="principles-first">{t("review.principles")}</option>
					</select>
				</label>
				<label className="block space-y-2">
					<span>{t("review.duration")}</span>
					<input type="number" min="1" step="1" className="lh-field w-full" data-testid="profile-duration"
						value={manual.sessionMinutes ?? ""} onChange={(event) => setManual({ ...manual,
							sessionMinutes: event.target.value === "" ? null : Number(event.target.value),
						})} />
				</label>
			</fieldset>
			<fieldset className="min-w-0 space-y-4 border-t border-border pt-4">
				<legend className="pr-2 font-semibold">{t("review.scheduling")}</legend>
				<label className="block space-y-2">
					<span>{t("review.capMode")}</span>
					<select className="lh-field min-w-0 w-full" data-testid="profile-cap-mode" value={fixed ? "manual" : "auto"}
						onChange={(event) => setFixed(event.target.value === "manual")}>
						<option value="auto">{t("review.automatic")}</option>
						<option value="manual">{t("review.manual")}</option>
					</select>
				</label>
				{fixed ? <label className="block space-y-2">
					<span>{t("review.fixedCap")}</span>
					<input type="number" min="5" max="40" step="1" required className="lh-field w-full"
						data-testid="profile-daily-limit" value={limit} onChange={(event) => setLimit(Number(event.target.value))} />
				</label> : <p className="text-xs leading-relaxed text-muted-foreground">
					{t("review.newLimit")}: {profile.automatic.adaptiveDailyNewLimit}
				</p>}
				<label className="block space-y-2">
					<span>{t("review.retention")} · {percent.format(manual.requestRetention)}</span>
					<input type="range" min="0.8" max="0.95" step="0.01" className="block w-full accent-primary"
						aria-describedby="profile-retention-hint" data-testid="profile-retention" value={manual.requestRetention}
						onChange={(event) => setManual({ ...manual, requestRetention: Number(event.target.value) })} />
					<span id="profile-retention-hint" className="block text-xs leading-relaxed text-muted-foreground">
						{t("review.retentionHint")}
					</span>
				</label>
			</fieldset>
			<fieldset className="min-w-0 space-y-4 border-t border-border pt-4">
				<legend className="pr-2 font-semibold">{t("review.patterns")}</legend>
				<div>
					<p className="mb-2 text-xs text-muted-foreground">{t("review.observed")}</p>
					{profile.automatic.commonErrors.length === 0
						? <p className="text-sm text-muted-foreground">{t("review.noEvidence")}</p>
						: <ul className="space-y-1">{profile.automatic.commonErrors.map((entry) => (
							<li key={entry.missClass} className="flex flex-wrap justify-between gap-2">
								<span>{t(`review.error.${entry.missClass}`)}</span><span className="tabular-nums">{entry.count}</span>
							</li>
						))}</ul>}
				</div>
				<label className="block space-y-2">
					<span>{t("review.override")}</span>
					<textarea rows={3} className="lh-field block w-full resize-y" data-testid="profile-error-notes"
						value={manual.commonErrorNotes ?? ""} aria-describedby="profile-error-notes-hint"
						onChange={(event) => setManual({ ...manual, commonErrorNotes: event.target.value === "" ? null : event.target.value })} />
					<span id="profile-error-notes-hint" className="block text-xs leading-relaxed text-muted-foreground">
						{t("review.overrideHint")}
					</span>
				</label>
			</fieldset>
			<button type="submit" className="lh-button lh-button-primary w-full sm:w-auto" disabled={busy !== null}
				data-testid="profile-save">{t(busy === "save" ? "review.saving" : "review.save")}</button>
			{notice && <p role="status" className="text-sm" data-testid="profile-notice">{t(notice)}</p>}
			{error && <p role="alert" className="text-sm text-destructive">{t(error)}</p>}
			<section className="space-y-3 border-t border-border pt-4">
				<h3 className="font-semibold">{t("review.formats")}</h3>
				{profile.automatic.questionTypes.length === 0 ? <p className="text-muted-foreground">{t("review.noEvidence")}</p>
					: <ul className="divide-y divide-border">{profile.automatic.questionTypes.map((entry) => (
						<li key={entry.type} className="space-y-1 py-2">
							<p className="flex flex-wrap justify-between gap-2">
								<span>{t(`review.format.${entry.type}` as TranslationKey)}</span>
								<span className="tabular-nums">{entry.rate === null ? "—" : percent.format(entry.rate)}</span>
							</p>
							<p className="text-xs text-muted-foreground">{t("review.attempts", { n: entry.attempts })}</p>
						</li>
					))}</ul>}
			</section>
			<section className="space-y-3 border-t border-border pt-4">
				<h3 className="font-semibold">{t("review.bestHours")}</h3>
				{profile.automatic.bestHours.length === 0 ? <p className="text-muted-foreground">{t("review.noEvidence")}</p>
					: <ul className="space-y-2">{profile.automatic.bestHours.map((entry) => (
						<li key={entry.hour} className="flex flex-wrap justify-between gap-2">
							<span>{t("review.hour", { hour: entry.hour })}</span>
							<span className="text-muted-foreground">{t("review.attempts", { n: entry.attempts })}</span>
						</li>
					))}</ul>}
			</section>
			<section className="space-y-4 border-t border-border pt-4">
				<h3 className="font-semibold">{t("review.fit")}</h3>
				<ProgressFitStatus profile={profile} totalReviews={eligibleReviews} />
				<button type="button" className="lh-button w-full sm:w-auto" data-testid="profile-refit"
					disabled={busy !== null} onClick={() => void refit()}>
					{t(busy === "refit" ? "review.refitting" : "review.refit")}
				</button>
			</section>
		</form>
	);
}

export function ProfileSection() {
	const t = useT();
	const [data, setData] = useState<{ profile: LearnerProfile; review: ReviewSnapshot } | null>(null);
	const [error, setError] = useState(false);
	useEffect(() => {
		Promise.all([fetch("/api/profile", { cache: "no-store" }), fetch("/api/review", { cache: "no-store" })])
			.then(async ([profile, review]) => {
				if (!profile.ok || !review.ok) throw new Error(t("review.loadFailed"));
				setData({ profile: await profile.json() as LearnerProfile, review: await review.json() as ReviewSnapshot });
			})
			.catch(() => setError(true));
	}, [t]);
	return (
		<section className="min-w-0 px-4 py-5 sm:px-6" data-testid="section-profile">
			<style>{`
				@media (max-width: 639px) {
					[data-testid="settings-dialog"]:has([data-testid="section-profile"]) > div {
						flex-direction: column;
					}
					[data-testid="settings-dialog"]:has([data-testid="section-profile"]) [data-testid="settings-nav"] {
						display: grid;
						grid-template-columns: repeat(4, minmax(0, 1fr));
						width: 100%;
						border-right: 0;
						border-bottom: 1px solid var(--border);
					}
					[data-testid="settings-dialog"]:has([data-testid="section-profile"]) [data-testid="settings-nav"] button {
						padding: 0.5rem 0.25rem;
						font-size: 0.75rem;
					}
					[data-testid="settings-dialog"]:has([data-testid="section-profile"]) [data-testid="settings-content"] {
						min-height: 0;
					}
				}
			`}</style>
			<h2 className="text-sm font-semibold">{t("review.profile")}</h2>
			<p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t("review.profileHint")}</p>
			<div className="mt-5">{error ? <p role="alert" className="text-sm text-destructive">{t("review.loadFailed")}</p>
				: data === null ? <p role="status" className="text-sm text-muted-foreground">{t("review.loading")}</p>
					: <ProfileEditor initial={data.profile} review={data.review} />}</div>
		</section>
	);
}
