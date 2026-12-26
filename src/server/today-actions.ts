import { planTodayActions, type TodayBudgetMinutes } from "../core/time-budget-router.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";
import { hiddenReviewId } from "./review-preparation.ts";
import { listChatsWithRecords } from "../store/chats.ts";

function budgetOf(value: string | null): TodayBudgetMinutes {
	return value === "15" ? 15 : value === "30" ? 30 : 5;
}

export function todayActionsResponse(request: Request, now = Date.now()) {
	const params = new URL(request.url).searchParams;
	const budgetMinutes = budgetOf(params.get("budget"));
	const evidence = reviewEvidence(params.get("locale"));
	const review = scheduledEvidence(evidence, now);
	const hidden = hiddenReviewId();
	const { summaries } = listChatsWithRecords();
	const result = planTodayActions({
		budgetMinutes,
		review,
		pendingSessions: summaries.filter((summary) => !summary.completed && !summary.practiceCompleted && summary.id !== hidden),
	});
	return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
