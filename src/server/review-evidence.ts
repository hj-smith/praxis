import { reconcileTeachingTickets } from "./capture.ts";
import { applyTeachingTickets } from "../core/teaching-priorities.ts";
import { captureStore } from "../store/capture.ts";
/** Review reads depend only on learning records, never provider setup or teacher runs. */
import { getGraph } from "../core/graph.ts";
import { graphAliases } from "../core/graph-refactor.ts";
import { collectReviewEvents, reviewSnapshotFromEvents, REVIEW_DEFAULTS, type ReviewEvent } from "../core/review.ts";
import type { LearnerProfile } from "../core/learner-profile.ts";
import { graphLearningStore } from "../store/graph-learning.ts";
import { graphStore } from "../store/graph.ts";
import { listChatsWithRecords } from "../store/chats.ts";
import { readLearnerProfile } from "../store/learner-profile.ts";
import { companionReviewStore } from "../store/companion-review.ts";
import { effectiveGraphLanguage, localizeNodesForLanguage } from "./graph-translations.ts";

export function reviewEvidence(locale?: string | null, acceptLanguage?: string | null) {
	const graph = getGraph(graphStore);
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const nodes = localizeNodesForLanguage(graph.nodes, targetLang);
	const { summaries, chats } = listChatsWithRecords();
	return { ...graph, nodes, summaries, chats };
}
export function scheduledEvidence(
	evidence: ReturnType<typeof reviewEvidence>, nowMs: number,
	additionalEvents: readonly ReviewEvent[] = companionReviewStore.events(), profile: LearnerProfile = readLearnerProfile(),
) {
	const weights = profile.fsrs.weights;
	const quickEvents = graphLearningStore.events();
	const aliases = graphAliases(evidence.nodes);
	const resolveEvents = (events: readonly ReviewEvent[]) => events.map((event) => {
		const id = aliases.get(event.nodeId);
		return id ? { ...event, nodeId: id } : event;
	});
	const transcriptEvents = collectReviewEvents(evidence.nodes, evidence.chats);
	const snapshot = reviewSnapshotFromEvents(evidence.nodes, evidence.chats,
		[...transcriptEvents, ...resolveEvents([...additionalEvents, ...quickEvents])], nowMs, {
			...REVIEW_DEFAULTS, requestRetention: profile.manual.requestRetention,
			newPerDay: profile.manual.dailyNewLimit ?? profile.automatic.adaptiveDailyNewLimit,
			...(weights === null ? {} : { weights }),
		}, new Map(evidence.chats.filter((chat) => chat.kind !== "practice")
			.map((chat) => [chat.id, Date.parse(chat.createdAt)] as const).filter(([, at]) => Number.isFinite(at))));
	reconcileTeachingTickets(evidence.nodes, evidence.chats, [...transcriptEvents, ...resolveEvents([...companionReviewStore.events(), ...quickEvents])], nowMs);
	return applyTeachingTickets(snapshot, captureStore.readPriorities().needsTeaching, evidence.nodes);
}
