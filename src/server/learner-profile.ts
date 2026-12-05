import { createHash } from "node:crypto";
import { emit } from "../core/events.ts";
import { optimizeFsrs } from "../core/fsrs-optimize.ts";
import {
	buildLearnerProfile,
	learnerProfileSummary,
	type LearnerProfile,
	type LearnerProfilePatch,
} from "../core/learner-profile.ts";
import { collectReviewEvents, type ReviewEvent } from "../core/review.ts";
import { clamp, REQUEST_RETENTION_RANGE } from "../core/settings.ts";
import { readLearnerProfile, writeLearnerProfile } from "../store/learner-profile.ts";
import { reviewEvidence } from "./review-evidence.ts";
import { companionReviewStore } from "../store/companion-review.ts";

function evidence() {
	return reviewEvidence();
}

function fitProfile(profile: LearnerProfile, events: ReviewEvent[], nowMs: number, force: boolean): LearnerProfile {
	const sampleCount = events.filter((event) => event.missClass !== "structural"
		&& event.missClass !== "careless" && event.missClass !== "execution").length;
	const eventKey = createHash("sha256").update(JSON.stringify(events)).digest("hex");
	if (!force) {
		if (sampleCount < 200) return { ...profile, fsrs: { ...profile.fsrs, weights: null } };
		if (profile.fsrs.lastEventKey === eventKey) return profile;
		const previous = profile.fsrs.history.at(-1);
		if (previous !== undefined && previous.sampleCount >= 200
			&& sampleCount >= previous.sampleCount && sampleCount - previous.sampleCount < 50) {
			return profile;
		}
	}
	const result = optimizeFsrs(events, profile.fsrs.weights === null ? undefined : profile.fsrs.weights);
	return {
		...profile,
		fsrs: {
			weights: sampleCount < 200 ? null : result.adopted ? result.weights : profile.fsrs.weights,
			history: [...profile.fsrs.history, { ...result, at: new Date(nowMs).toISOString() }],
			lastEventKey: eventKey,
		},
	};
}

export function learnerProfileView(nowMs: number = Date.now()): LearnerProfile {
	const { nodes, chats } = evidence();
	const additionalEvents = companionReviewStore.events();
	const events = [...collectReviewEvents(nodes, chats), ...additionalEvents].filter((event) => event.at <= nowMs);
	const fitted = fitProfile(readLearnerProfile(), events, nowMs, false);
	const profile = buildLearnerProfile(fitted, nodes, chats, nowMs, { additionalEvents });
	writeLearnerProfile(profile);
	return profile;
}

export function updateLearnerProfile(patch: LearnerProfilePatch): LearnerProfile {
	const stored = readLearnerProfile();
	const manual = { ...stored.manual, ...patch };
	if (patch.requestRetention !== undefined) {
		manual.requestRetention = clamp(patch.requestRetention, ...REQUEST_RETENTION_RANGE);
	}
	writeLearnerProfile({ ...stored, manual });
	const profile = learnerProfileView();
	emit("profile-changed", {});
	return profile;
}

export function refitLearnerProfile(nowMs: number = Date.now()): LearnerProfile {
	const { nodes, chats } = evidence();
	const additionalEvents = companionReviewStore.events();
	const events = [...collectReviewEvents(nodes, chats), ...additionalEvents].filter((event) => event.at <= nowMs);
	const fitted = fitProfile(readLearnerProfile(), events, nowMs, true);
	const profile = buildLearnerProfile(fitted, nodes, chats, nowMs, { additionalEvents });
	writeLearnerProfile(profile);
	emit("profile-changed", {});
	return profile;
}

export function learnerProfilePromptSummary(): string {
	return learnerProfileSummary(learnerProfileView());
}
