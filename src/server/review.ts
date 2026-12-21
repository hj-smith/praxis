/**
 * Spaced review read model (fork feature, 2026-11-09): the FSRS snapshot
 * over the graph, transcripts and companion ledger using saved parameters.
 * Profile fitting remains in learnerProfileView/refit, off the review path.
 */

import type { ReviewSnapshot } from "../core/review.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";

export function reviewView(
	nowMs: number = Date.now(),
	locale?: string | null,
	acceptLanguage?: string | null,
): ReviewSnapshot {
	return scheduledEvidence(reviewEvidence(locale, acceptLanguage), nowMs);
}
