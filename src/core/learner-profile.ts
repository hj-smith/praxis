import type { GraphNode } from "./contracts/graph.ts";
import {
	EARLY_MIN_EVENTS,
	MAX_S0_SCALE,
	MIN_EVENTS,
	MIN_S0_SCALE,
	optimizeEarlyFsrs,
	scaleInitialStability,
	type EarlyFsrsFitResult,
	type FsrsFitResult,
} from "./fsrs-optimize.ts";
import { cleanToolCallIds } from "./native-messages.ts";
import { normalizeQuizType, type QuestionAnswerData } from "./question-core.ts";
import { collectReviewEvents, reviewSnapshotFromEvents, REVIEW_DEFAULTS, type ReviewChatInput, type ReviewEvent } from "./review.ts";

export {
	EARLY_MIN_EVENTS,
	MAX_S0_SCALE,
	MIN_S0_SCALE,
	optimizeEarlyFsrs,
	scaleInitialStability,
	type EarlyFsrsFitResult,
};

export interface LearnerPerformance {
	attempts: number;
	independentCorrect: number;
	/** No observations are represented by null, never by a zero score. */
	rate: number | null;
}

export interface FsrsFitRecord extends FsrsFitResult {
	at: string;
}

export interface LearnerProfile {
	version: 1;
	manual: {
		preferenceOrder: "examples-first" | "principles-first" | null;
		sessionMinutes: number | null;
		commonErrorNotes: string | null;
		/** null lets the system adapt the limit. */
		dailyNewLimit: number | null;
		requestRetention: number;
	};
	automatic: {
		updatedAt: string | null;
		commonErrors: Array<{ missClass: NonNullable<ReviewEvent["missClass"]>; count: number }>;
		confusionPairs: Array<{ a: string; b: string; count: number }>;
		questionTypes: Array<LearnerPerformance & { type: string }>;
		calibration: {
			attempts: number;
			meanConfidence: number | null;
			accuracy: number | null;
			overconfidentErrors: number;
			underconfidentCorrect: number;
		};
		bestHours: Array<LearnerPerformance & { hour: number; sessionCount: number }>;
		adaptiveDailyNewLimit: number;
		recentReviewCount: number;
		onTimeReviews: number;
		scheduledReviews: number;
		backlog: number;
		weeklyCorrectness: Array<LearnerPerformance & { from: string; to: string }>;
		goals: Array<LearnerPerformance & { id: string; title: string; propositions: number; reviewed: number }>;
		languages: Array<LearnerPerformance & { target: string; propositions: number; reviewed: number }>;
	};
	fsrs: {
		weights: number[] | null;
		/** Optional early-stage 1-DOF initial-stability scale in [0.6, 1.6] when adopted on 30..199 eligible events. */
		s0Scale?: number;
		/** Optional smoothed weights (`s0Scale * default_w[0..3]`) active before the 200-event 4-parameter threshold. */
		earlyWeights?: number[];
		history: FsrsFitRecord[];
		/** Identifies the evidence used by the last fitting attempt. */
		lastEventKey: string | null;
	};
}

export function effectiveReviewWeights(profile: LearnerProfile): number[] | undefined {
	return profile.fsrs.weights ?? profile.fsrs.earlyWeights;
}

export type LearnerProfilePatch = Partial<LearnerProfile["manual"]>;

export function defaultLearnerProfile(): LearnerProfile {
	return {
		version: 1,
		manual: {
			preferenceOrder: null, sessionMinutes: null, commonErrorNotes: null,
			dailyNewLimit: null, requestRetention: 0.9,
		},
		automatic: {
			updatedAt: null,
			commonErrors: [],
			confusionPairs: [],
			questionTypes: [],
			calibration: { attempts: 0, meanConfidence: null, accuracy: null, overconfidentErrors: 0, underconfidentCorrect: 0 },
			bestHours: [],
			adaptiveDailyNewLimit: 20,
			recentReviewCount: 0,
			onTimeReviews: 0,
			scheduledReviews: 0,
			backlog: 0,
			weeklyCorrectness: [],
			goals: [],
			languages: [],
		},
		fsrs: { weights: null, history: [], lastEventKey: null },
	};
}

const DAY_MS = 86400000;

interface LearnerAttempt {
	at: number;
	chatId: string;
	concludeCallId: string;
	correct: boolean;
	questionType?: string;
	confidence?: number;
	rung?: string | null;
}

/** Unanchored graded checks/probes inform the learner profile, never FSRS. */
function learnerAttempts(chats: readonly ReviewChatInput[], events: readonly ReviewEvent[]): LearnerAttempt[] {
	const attempts: LearnerAttempt[] = events.filter((event) => event.source === "practice" || event.source === "xueban")
		.map((event) => ({ ...event, correct: event.correct ?? event.grade >= 3 }));
	for (const chat of chats) {
		if (chat.kind === "practice") continue;
		const clean = cleanToolCallIds(chat.messages);
		for (const message of chat.messages) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type !== "toolCall" || (block.name !== "quiz" && block.name !== "probe") || !clean.has(block.id)) continue;
				const input = block.arguments as { type?: string; answerType?: string };
				if (normalizeQuizType(input.type) === "predict") continue;
				const result = chat.messages.find((entry) => entry.role === "toolResult"
					&& entry.toolCallId === block.id && entry.toolName === block.name);
				if (result?.role !== "toolResult" || result.isError) continue;
				const answer = result.details as QuestionAnswerData | undefined;
				if (answer === undefined || answer.correct === undefined || answer.dismissed) continue;
				if (normalizeQuizType(answer.questionType) === "predict") continue;
				attempts.push({
					at: result.timestamp, chatId: chat.id, concludeCallId: block.id,
					correct: answer.correct && !answer.dontKnow,
					confidence: answer.confidence, questionType: answer.answerType ?? input.answerType ?? "single", rung: null,
				});
			}
		}
	}
	return encounters(attempts).sort((a, b) => a.at - b.at);
}

function independentAttempt(event: LearnerAttempt): boolean {
	return event.questionType !== "completion"
		&& (event.rung === undefined || event.rung === null || event.rung === "R0");
}

/** A question targeting two propositions remains one answer in accuracy statistics. */
function encounters<T extends { chatId: string; concludeCallId: string }>(events: readonly T[]): T[] {
	const byCall = new Map<string, T>();
	for (const event of events) byCall.set(JSON.stringify([event.chatId, event.concludeCallId]), event);
	return [...byCall.values()];
}

function performance(events: readonly LearnerAttempt[]): LearnerPerformance {
	const answers = encounters(events).filter(independentAttempt);
	const correct = answers.filter((event) => event.correct).length;
	return {
		attempts: answers.length,
		independentCorrect: correct,
		rate: answers.length === 0 ? null : correct / answers.length,
	};
}

/** At most one small adjustment per local calendar day; reading the page is not learning evidence. */
export function adaptiveDailyNewLimit(
	previous: number,
	completed: number,
	onTime: number,
	scheduled: number,
	backlog: number,
): number {
	if (scheduled === 0 && backlog === 0) return previous;
	const onTimeRate = scheduled === 0 ? 0 : onTime / scheduled;
	const completionRate = completed / (scheduled + backlog);
	if (backlog > completed / 7 || (scheduled > 0 && onTimeRate < 0.7)) {
		return Math.max(5, previous - Math.max(1, Math.min(5, Math.ceil(backlog / 7))));
	}
	if (completed >= 7 && completionRate >= 0.9 && onTimeRate >= 0.9) return Math.min(40, previous + 1);
	return previous;
}

function sameLocalDay(a: number, b: number): boolean {
	return new Date(a).toDateString() === new Date(b).toDateString();
}

export function buildLearnerProfile(
	profile: LearnerProfile,
	nodes: readonly GraphNode[],
	chats: readonly ReviewChatInput[],
	nowMs: number,
	options: { additionalEvents?: readonly ReviewEvent[]; fit?: boolean } = {},
): LearnerProfile {
	const events = [...collectReviewEvents(nodes, chats), ...(options.additionalEvents ?? [])]
		.filter((event) => event.at <= nowMs).sort((a, b) => a.at - b.at);
	const eligibleCount = events.filter((event) => event.missClass !== "structural"
		&& event.missClass !== "careless" && event.missClass !== "execution").length;
	let nextFsrs = profile.fsrs;
	if (options.fit === false) {
		// Companion reads use saved parameters; fitting stays off their request path.
	} else if (profile.fsrs.weights === null && eligibleCount >= EARLY_MIN_EVENTS && eligibleCount < MIN_EVENTS) {
		const early = optimizeEarlyFsrs(events);
		if (early.adopted) {
			nextFsrs = { ...profile.fsrs, s0Scale: early.s0Scale, earlyWeights: early.weights };
		} else if (profile.fsrs.s0Scale !== undefined || profile.fsrs.earlyWeights !== undefined) {
			const { s0Scale: _s, earlyWeights: _w, ...rest } = profile.fsrs;
			nextFsrs = rest;
		}
	} else if (profile.fsrs.s0Scale !== undefined || profile.fsrs.earlyWeights !== undefined) {
		const { s0Scale: _s, earlyWeights: _w, ...rest } = profile.fsrs;
		nextFsrs = rest;
	}
	const activeWeights = nextFsrs.weights ?? nextFsrs.earlyWeights;
	const settings = {
		...REVIEW_DEFAULTS,
		requestRetention: profile.manual.requestRetention,
		newPerDay: profile.manual.dailyNewLimit ?? profile.automatic.adaptiveDailyNewLimit,
		...(activeWeights === undefined ? {} : { weights: activeWeights }),
	};
	const teachStarts = new Map(chats.filter((chat) => chat.kind !== "practice" && chat.createdAt !== undefined)
		.map((chat) => [chat.id, Date.parse(chat.createdAt!)]));
	const snapshot = reviewSnapshotFromEvents(nodes, chats, events, nowMs, settings, teachStarts);
	const graphAnswers = encounters(events);
	const attempts = learnerAttempts(chats, events).filter((attempt) => attempt.at <= nowMs);
	const recent = attempts.filter((attempt) => attempt.at >= nowMs - 30 * DAY_MS);
	const commonErrors = new Map<NonNullable<ReviewEvent["missClass"]>, number>();
	for (const event of graphAnswers) {
		if (event.missClass !== undefined && event.missClass !== null) {
			commonErrors.set(event.missClass, (commonErrors.get(event.missClass) ?? 0) + 1);
		}
	}
	const questionTypes = [...new Set(attempts.map((event) => event.questionType))]
		.filter((type): type is string => type !== undefined)
		.map((type) => ({ type, ...performance(attempts.filter((event) => event.questionType === type)) }));
	const confident = attempts.filter((attempt) => attempt.confidence !== undefined);
	const calibration = {
		attempts: confident.length,
		meanConfidence: confident.length === 0 ? null
			: confident.reduce((sum, attempt) => sum + attempt.confidence!, 0) / confident.length,
		accuracy: confident.length === 0 ? null : confident.filter((attempt) => attempt.correct).length / confident.length,
		overconfidentErrors: confident.filter((attempt) => !attempt.correct && attempt.confidence! >= 70).length,
		underconfidentCorrect: confident.filter((attempt) => attempt.correct && attempt.confidence! <= 30).length,
	};
	const bestHours = Array.from({ length: 24 }, (_, hour) => {
		const sessionIds = new Set(chats.filter((chat) => chat.createdAt !== undefined
			&& Date.parse(chat.createdAt) <= nowMs && new Date(chat.createdAt).getHours() === hour).map((chat) => chat.id));
		return {
			hour,
			sessionCount: sessionIds.size,
			...performance(attempts.filter((attempt) => sessionIds.has(attempt.chatId))),
		};
	}).filter((entry) => entry.sessionCount > 0 && entry.attempts > 0)
		.sort((a, b) => b.rate! - a.rate! || b.attempts - a.attempts || a.hour - b.hour).slice(0, 3);
	const weeks: Array<{ from: number; to: number }> = [];
	const firstDay = new Date(nowMs);
	firstDay.setHours(0, 0, 0, 0);
	firstDay.setDate(firstDay.getDate() - 29);
	let from = firstDay.getTime();
	while (from <= nowMs) {
		const end = new Date(from);
		const daysToMonday = (8 - end.getDay()) % 7 || 7;
		end.setDate(end.getDate() + daysToMonday);
		weeks.push({ from, to: Math.min(end.getTime(), nowMs + 1) });
		from = end.getTime();
	}
	const weeklyCorrectness = weeks.map((week) => ({
		from: new Date(week.from).toISOString(),
		to: new Date(week.to).toISOString(),
		...performance(recent.filter((event) => event.at >= week.from && event.at < week.to)),
	}));
	const latestByNode = new Map(events.map((event) => [event.nodeId, event]));
	const goals = chats.filter((chat) => chat.kind !== "practice").map((chat) => {
		const ids = new Set(nodes.filter((node) => node.provenance.some((p) => p.chatId === chat.id)).map((node) => node.id));
		const calls = new Set(events.filter((event) => ids.has(event.nodeId))
			.map((event) => JSON.stringify([event.chatId, event.concludeCallId])));
		return {
			id: chat.id,
			title: chat.title ?? chat.id,
			propositions: ids.size,
			reviewed: [...ids].filter((id) => latestByNode.has(id)).length,
			...performance(attempts.filter((attempt) => attempt.chatId === chat.id
				|| calls.has(JSON.stringify([attempt.chatId, attempt.concludeCallId])))),
		};
	}).filter((goal) => goal.propositions > 0 || goal.attempts > 0);
	const languages = [...new Set(chats.flatMap((chat) => chat.language === undefined ? [] : [chat.language.target]))]
		.map((target) => {
			const chatIds = new Set(chats.filter((chat) => chat.language?.target === target).map((chat) => chat.id));
			const ids = new Set(nodes.filter((node) => node.provenance.some((p) => chatIds.has(p.chatId)))
				.map((node) => node.id));
			const languageEvents = events.filter((event) => chatIds.has(event.chatId) || ids.has(event.nodeId));
			for (const event of languageEvents) ids.add(event.nodeId);
			const calls = new Set(languageEvents.map((event) => JSON.stringify([event.chatId, event.concludeCallId])));
			return {
				target,
				propositions: ids.size,
				reviewed: [...ids].filter((id) => latestByNode.has(id)).length,
				...performance(attempts.filter((attempt) => chatIds.has(attempt.chatId)
					|| calls.has(JSON.stringify([attempt.chatId, attempt.concludeCallId])))),
			};
		});
	const { scheduledReviews, onTimeReviews } = snapshot.stats;
	const backlog = snapshot.dueReviews.length;
	const previousUpdate = profile.automatic.updatedAt;
	const limit = previousUpdate !== null && sameLocalDay(Date.parse(previousUpdate), nowMs)
		? profile.automatic.adaptiveDailyNewLimit
		: adaptiveDailyNewLimit(profile.automatic.adaptiveDailyNewLimit, scheduledReviews, onTimeReviews, scheduledReviews, backlog);
	return {
		...profile,
		fsrs: nextFsrs,
		automatic: {
			updatedAt: new Date(nowMs).toISOString(),
			commonErrors: [...commonErrors].map(([missClass, count]) => ({ missClass, count }))
				.sort((a, b) => b.count - a.count),
			confusionPairs: snapshot.confusionPairs,
			questionTypes,
			calibration,
			bestHours,
			adaptiveDailyNewLimit: limit,
			recentReviewCount: scheduledReviews,
			onTimeReviews,
			scheduledReviews,
			backlog,
			weeklyCorrectness,
			goals,
			languages,
		},
	};
}

/** User-authored strings are serialized as data; the summary is bounded to twelve lines. */
export function learnerProfileSummary(profile: LearnerProfile): string {
	const { manual, automatic, fsrs } = profile;
	const lines = ["Learner profile (observations, not mastery claims):"];
	if (manual.preferenceOrder !== null) lines.push(`Presentation preference: ${manual.preferenceOrder}.`);
	if (manual.sessionMinutes !== null) lines.push(`Preferred session length: ${manual.sessionMinutes} minutes.`);
	if (manual.commonErrorNotes !== null) lines.push(`Learner's own error notes: ${JSON.stringify(manual.commonErrorNotes)}.`);
	lines.push(`New propositions/day: ${manual.dailyNewLimit ?? automatic.adaptiveDailyNewLimit}`
		+ ` (${manual.dailyNewLimit === null ? "adaptive" : "learner-fixed"}); target retention: ${manual.requestRetention}.`);
	if (automatic.commonErrors.length > 0) {
		lines.push(`Common errors: ${automatic.commonErrors.slice(0, 3).map((entry) => `${entry.missClass} (${entry.count})`).join(", ")}.`);
	}
	if (automatic.confusionPairs.length > 0) {
		lines.push(`Confusable proposition IDs: ${JSON.stringify(automatic.confusionPairs.slice(0, 3))}.`);
	}
	if (automatic.questionTypes.length > 0) {
		lines.push(`Independent answers by type: ${JSON.stringify(automatic.questionTypes.slice(0, 5))}.`);
	}
	if (automatic.bestHours.length > 0) {
		lines.push(`Observed local study hours (not causal): ${automatic.bestHours.map((entry) => entry.hour).join(", ")}.`);
	}
	lines.push(`Last 7 days: ${automatic.recentReviewCount} memory reviews, ${automatic.onTimeReviews}`
		+ ` on time of ${automatic.scheduledReviews}; overdue now: ${automatic.backlog}.`
		+ (automatic.calibration.attempts === 0 ? ""
			: ` Confidence: ${automatic.calibration.meanConfidence!.toFixed(0)}% on ${automatic.calibration.attempts} answers;`
				+ ` observed accuracy ${(automatic.calibration.accuracy! * 100).toFixed(0)}%.`));
	if (automatic.languages.length > 0) lines.push(`Language progress: ${JSON.stringify(automatic.languages.slice(0, 3))}.`);
	const fsrsLabel = fsrs.weights !== null
		? "personalized parameters"
		: fsrs.earlyWeights !== undefined && fsrs.s0Scale !== undefined
			? `early-smoothed parameters (s0×${fsrs.s0Scale.toFixed(2)})`
			: "population parameters";
	lines.push(`FSRS: ${fsrsLabel}.`);
	return lines.slice(0, 12).join("\n");
}
