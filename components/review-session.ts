/** The review session bodies (pure — no React), shared by the review door
 * and the remote MCP server (mcp/learnharness-mcp.ts). */
import { englishT, type Locale, type T } from "@/lib/i18n/translate";
import { REVIEW_DEFAULTS, reviewOpeningPrompt, type ReviewItem, type ReviewSnapshot } from "@/src/core";

export type ReviewGroup = ReviewSnapshot["groups"][number];
export interface PreparedReview {
	id: string;
	groupKey: string;
	status: "preparing" | "ready";
}

export function quickReviewHref(budget: 5 | 15 | 30 = 5, groupKey?: string): string {
	const params = new URLSearchParams({ budget: String(budget) });
	if (groupKey) params.set("groupKey", groupKey);
	return `/review?${params}`;
}

export function reviewGroupsForStart(snapshot: ReviewSnapshot): ReviewGroup[] {
	return snapshot.groups.map((group) => {
		if (group.picks.length > 0) return group;
		const picks = snapshot.scheduled.filter((item) => item.routing !== "teaching"
			&& (item.language ? `lang:${item.language.target}` : "knowledge") === group.key)
			.slice(0, REVIEW_DEFAULTS.perSession);
		return { ...group, picks };
	});
}

export function reviewSessionBody(group: ReviewGroup, t: T = englishT, locale: Locale = "en") {
	const routing: string[] = [];
	const cue = group.picks.filter((item) => item.lastMissClass === "cue");
	const execution = group.picks.filter((item) => item.routing === "execution");
	const unpaired = group.picks.filter((item) => item.routing === "discrimination" && item.confusionWith?.length === 0);
	if (cue.length > 0) routing.push(t("review.routingCue", { ids: cue.map((item) => item.id).join(", ") }));
	if (unpaired.length > 0) {
		routing.push(t("review.routingUnpaired", { ids: unpaired.map((item) => item.id).join(", ") }));
	}
	if (execution.length > 0) {
		routing.push(t("review.routingExecution", { ids: execution.map((item) => item.id).join(", ") }));
	}
	const seenPairs = new Set<string>();
	for (const item of group.picks) {
		for (const other of item.confusionWith ?? []) {
			const [a, b] = [item.id, other].sort() as [string, string];
			const key = JSON.stringify([a, b]);
			if (seenPairs.has(key)) continue;
			seenPairs.add(key);
			routing.push(t("review.routingDiscrimination", { a, b }));
		}
	}
	const opening = locale === "en" ? reviewOpeningPrompt(group.picks.length)
		: t("main.reviewOpening", { n: group.picks.length });
	return {
		title: [opening, ...routing].join("\n"),
		kind: "practice" as const,
		graphContext: { propositions: group.picks.map(({ id, name, statement }) => ({ id, name, statement })) },
		...(group.language ? { language: group.language } : {}),
	};
}

export function reviewLessonBody(item: ReviewItem, t: T = englishT) {
	return {
		title: t("review.shortLessonPrompt", { name: item.name }),
		graphContext: { propositions: [{ id: item.id, name: item.name, statement: item.statement }] },
		...(item.language ? { language: item.language } : {}),
	};
}
