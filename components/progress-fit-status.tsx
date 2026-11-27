"use client";

import type { LearnerProfile } from "@/src/core";
import { useI18n, useT } from "@/lib/i18n";

export const LEARNER_PROFILE_CHANGED = "lh-learner-profile-changed";

export function ProgressFitStatus({ profile, totalReviews }: { profile: LearnerProfile; totalReviews: number }) {
	const t = useT();
	const { locale } = useI18n();
	const last = profile.fsrs.history.at(-1);
	const remaining = Math.max(0, 200 - totalReviews);
	return (
		<div data-testid="fit-status" className="space-y-2 text-sm">
			<p className="text-muted-foreground">{t("review.fitHint")}</p>
			<p className="text-muted-foreground">{t("review.memorySamples", { n: totalReviews })}</p>
			<p>{remaining > 0
				? t("review.fitRemaining", { n: remaining })
				: t(profile.fsrs.weights === null ? "review.fitReady" : "review.fitAdopted")}</p>
			{last && (
				<div className="space-y-1 border-l-2 border-border pl-3 text-muted-foreground">
					<p>{t("review.fitDate", { date: new Date(last.at).toLocaleString(locale) })}</p>
					<p>{t("review.fitSamples", { n: last.sampleCount })}</p>
					{last.reason !== "insufficient" && <>
						<p>{t("review.fitLoss", { before: last.before.logLoss.toFixed(4), after: last.after.logLoss.toFixed(4) })}</p>
						<p>{t("review.fitRmse", { before: last.before.rmse.toFixed(4), after: last.after.rmse.toFixed(4) })}</p>
						<p>{t(last.adopted ? "review.fitAdopted" : "review.fitKept")}</p>
					</>}
				</div>
			)}
		</div>
	);
}
