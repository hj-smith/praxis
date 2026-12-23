import type { ChatSummary } from "./contracts/chat.ts";
import type { ReviewSnapshot } from "./review.ts";

export type TodayBudgetMinutes = 5 | 15 | 30;
export type TodayActionKind =
	| "resume"
	| "light-review"
	| "source-skim"
	| "micro-lesson"
	| "deep-practice";

export interface TodayAction {
	id: string;
	kind: TodayActionKind;
	title: string;
	reason: string;
	estimatedMinutes: number;
	href: string;
	chatId?: string;
	sourceId?: string;
	pacing?: "fast" | "standard" | "deep";
	budgetMinutes?: number;
	cardCount?: number;
}

export interface TodayActionsResponse {
	budgetMinutes: TodayBudgetMinutes;
	primary: TodayAction | null;
	alternatives: TodayAction[];
	dueCount: number;
	reviewEstimatedMinutes: number;
}

export interface TodayActionPlanningInput {
	budgetMinutes: TodayBudgetMinutes;
	review?: Pick<ReviewSnapshot, "dueReviews" | "dueNew" | "scheduled">;
	pendingSessions?: readonly (Pick<ChatSummary, "id" | "title" | "updatedAt" | "pendingQuestion" | "pendingProblem" | "completed"> & Partial<Pick<ChatSummary, "kind">>)[];
	sourceActions?: readonly TodayAction[];
	microLessons?: readonly TodayAction[];
	deepPractices?: readonly TodayAction[];
}

function dueItems(input: TodayActionPlanningInput) {
	return [...(input.review?.dueReviews ?? []), ...(input.review?.dueNew ?? [])];
}

function reviewMinutes(input: TodayActionPlanningInput): number {
	const due = dueItems(input);
	const seconds = due.reduce((sum, item) => sum + (item.expectedSeconds ?? 20), 0);
	return Math.ceil(seconds / 60);
}

function resumeAction(session: NonNullable<TodayActionPlanningInput["pendingSessions"]>[number]): TodayAction {
	const problem = session.pendingProblem;
	return {
		id: `resume:${session.id}`,
		kind: "resume",
		title: session.title || "接着刚才的学习",
		reason: problem ? "这道题还等着你的回答，接上就能继续。" : "这段学习还在等你的回答，接上最省时间。",
		estimatedMinutes: 5,
		href: `/chat/${encodeURIComponent(session.id)}`,
		chatId: session.id,
		pacing: "standard",
	};
}

function defaultAction(budget: TodayBudgetMinutes, input: TodayActionPlanningInput): TodayAction {
	const dueCount = dueItems(input).length;
	if (budget === 5) {
		return {
			id: "light-review:today",
			kind: "light-review",
			title: "5 分钟轻复习",
			reason: dueCount ? `用几张短卡把今天到期的 ${dueCount} 个知识点过一遍。` : "用几张短卡保持手感，随时可以停在一个完整的小回合。",
			estimatedMinutes: 5,
			href: "/review?budget=5",
			budgetMinutes: 5,
			cardCount: Math.min(dueCount, 15),
			pacing: "fast",
		};
	}
	if (budget === 15) {
		return input.microLessons?.[0] ?? {
			id: "micro-lesson:today",
			kind: "micro-lesson",
			title: "15 分钟标准微课",
			reason: dueCount ? "先收束一个薄弱结论，再用一道应用题确认真的会用。" : "用一小节完整微课学透一个结论，并留下独立检验。",
			estimatedMinutes: 15,
			href: "/chat/new?budget=15&pacing=standard",
			budgetMinutes: 15,
			pacing: "standard",
		};
	}
	return input.deepPractices?.[0] ?? {
		id: "deep-practice:today",
		kind: "deep-practice",
		title: "30 分钟专项深练",
		reason: "留出一段连续时间，把一个难点练到能迁移到新情境。",
		estimatedMinutes: 30,
		href: "/chat/new?budget=30&pacing=deep",
		budgetMinutes: 30,
		pacing: "deep",
	};
}

function fallbackAlternatives(budget: TodayBudgetMinutes, input: TodayActionPlanningInput): TodayAction[] {
	const dueCount = dueItems(input).length;
	const light: TodayAction = {
		id: `light-review:${budget}`,
		kind: "light-review",
		title: "零等待轻复习",
		reason: dueCount ? "如果只想先热身，短卡可以马上开始。" : "短卡回合很短，适合先把手感找回来。",
		estimatedMinutes: Math.min(5, budget),
		href: `/review?budget=${Math.min(5, budget)}`,
		budgetMinutes: Math.min(5, budget),
		cardCount: Math.min(dueCount, 15),
		pacing: "fast",
	};
	const source = input.sourceActions?.[0] ?? {
		id: `source-skim:${budget}`,
		kind: "source-skim" as const,
		title: "2 分钟资料快筛",
		reason: "先抓住一份资料的核心结论，再决定要不要深入。",
		estimatedMinutes: 2,
		href: "/sources",
	};
	return [light, source].slice(0, 2);
}

function isLegacySpacedReviewSession(session: { title?: string; kind?: string }): boolean {
	const title = (session.title ?? "").trim();
	if (/^(间隔复习|Spaced review)/i.test(title)) return true;
	return session.kind === "practice" && title.includes("间隔复习");
}

/** Route one small time budget to one finishable action and at most two alternatives. */
export function planTodayActions(input: TodayActionPlanningInput): TodayActionsResponse {
	const budgetMinutes: TodayBudgetMinutes = input.budgetMinutes === 15 || input.budgetMinutes === 30 ? input.budgetMinutes : 5;
	const routedInput = { ...input, budgetMinutes };
	const dueCount = dueItems(routedInput).length;
	const pending = [...(input.pendingSessions ?? [])]
		.filter((session) => !session.completed && (session.pendingQuestion || session.pendingProblem))
		.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	const deferLegacyReview = budgetMinutes === 5 && dueCount > 0;
	const primaryCandidate = pending.find((session) => !deferLegacyReview || !isLegacySpacedReviewSession(session));
	const demotedLegacy = primaryCandidate
		? []
		: pending.filter((session) => deferLegacyReview && isLegacySpacedReviewSession(session));
	const primary = primaryCandidate ? resumeAction(primaryCandidate) : defaultAction(budgetMinutes, routedInput);
	const alternatives = [
		...demotedLegacy.map(resumeAction),
		...fallbackAlternatives(budgetMinutes, routedInput),
		...(input.microLessons ?? []),
		...(input.deepPractices ?? []),
	].filter((action, index, all) =>
		action.id !== primary.id
		&& !(primary.kind === "light-review" && action.kind === "light-review")
		&& all.findIndex((candidate) => candidate.id === action.id) === index)
		.slice(0, 2);
	return {
		budgetMinutes,
		primary,
		alternatives,
		dueCount,
		reviewEstimatedMinutes: reviewMinutes(input),
	};
}
