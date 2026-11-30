import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { default_w } from "ts-fsrs";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { ReviewChatInput, ReviewMissClass } from "../src/core/review.ts";
import { collectReviewEvents } from "../src/core/review.ts";
import {
	adaptiveDailyNewLimit,
	buildLearnerProfile,
	defaultLearnerProfile,
	learnerProfileSummary,
} from "../src/core/learner-profile.ts";

const DAY = 86400000;
const NOW = Date.now();
let sequence = 0;

function node(id: string, chatId = "teach"): GraphNode {
	return {
		id, name: id, statement: `Proposition ${id}`, aliases: [],
		createdAt: new Date(NOW - 40 * DAY).toISOString(),
		provenance: [{ chatId, messageId: "explain" }],
	};
}

function round(
	target: string[],
	at: number,
	outcome = "solved",
	rung: string | null = null,
	missClass: ReviewMissClass | null = null,
	mode = "recall",
	confidence?: number,
): LhMessage[] {
	const p = `pose-${++sequence}`;
	const c = `conclude-${sequence}`;
	const stamps = {
		api: "test", provider: "test", model: "test", stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	} as const;
	return [
		{ id: p, role: "assistant", timestamp: at - 10, ...stamps,
			content: [{ type: "toolCall", id: p, name: "problem", arguments: {
				statement: "Example question", modelSolution: "Solution", target, mode,
				...(confidence === undefined ? {} : { confidence }),
			} }] },
		{ id: `${p}-result`, role: "toolResult", timestamp: at - 9, toolCallId: p,
			toolName: "problem", content: [], isError: false },
		{ id: c, role: "assistant", timestamp: at, ...stamps,
			content: [{ type: "toolCall", id: c, name: "conclude", arguments: {
				outcome, rung, missClass, verdict: "Observed answer", retest: false,
			} }] },
		{ id: `${c}-result`, role: "toolResult", timestamp: at + 1, toolCallId: c,
			toolName: "conclude", content: [], isError: false },
	];
}

function practice(messages: LhMessage[], language?: { target: string; native: string }): ReviewChatInput {
	return { id: "practice", kind: "practice", title: "Practice", createdAt: new Date(NOW - DAY).toISOString(), messages, language };
}

function gradedQuestion(
	at: number, correct: boolean, tool = "probe", type = "check", dismissed = false, isError = false,
): LhMessage[] {
	const id = `question-${++sequence}`;
	return [
		{ id, role: "assistant", timestamp: at - 10, api: "test", provider: "test", model: "test", stopReason: "toolUse",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "toolCall", id, name: tool, arguments: { question: "Question", type, answerType: "single" } }] },
		{ id: `${id}-result`, role: "toolResult", timestamp: at, toolCallId: id, toolName: tool,
			content: [], isError, details: { kind: "quiz", correct, confidence: 50, answerType: "single", dismissed,
				questionText: "Question", dontKnow: false, answers: [], answeredAt: new Date(at).toISOString() } },
	];
}

describe("adaptive daily new content", () => {
	it("starts at twenty and keeps the default with no review evidence", () => {
		assert.equal(defaultLearnerProfile().automatic.adaptiveDailyNewLimit, 20);
		assert.equal(adaptiveDailyNewLimit(20, 0, 0, 0, 0), 20);
	});

	it("increases slowly after good completion and punctuality", () => {
		assert.equal(adaptiveDailyNewLimit(20, 70, 68, 70, 0), 21);
		assert.equal(adaptiveDailyNewLimit(20, 70, 30, 70, 0), 19);
		assert.equal(adaptiveDailyNewLimit(20, 4, 4, 4, 0), 20);
	});

	it("reduces backlog pressure and stays within five to forty", () => {
		assert.equal(adaptiveDailyNewLimit(20, 14, 14, 14, 35), 15);
		assert.equal(adaptiveDailyNewLimit(5, 0, 0, 0, 100), 5);
		assert.equal(adaptiveDailyNewLimit(40, 70, 70, 70, 0), 40);
	});
});

describe("learner profile projection", () => {
	it("counts seven scored unanchored probes as attempts and keeps them out of FSRS", () => {
		const chat: ReviewChatInput = {
			id: "teach", title: "Unmapped goal", createdAt: new Date(NOW - 3 * 3600000).toISOString(),
			language: { target: "es", native: "zh-CN" },
			messages: Array.from({ length: 7 }, (_, index) => gradedQuestion(NOW - index * 1000, index !== 0)).flat(),
		};
		const built = buildLearnerProfile(defaultLearnerProfile(), [], [chat], NOW);
		assert.deepEqual(collectReviewEvents([], [chat]), []);
		assert.deepEqual(built.automatic.questionTypes, [{ type: "single", attempts: 7, independentCorrect: 6, rate: 6 / 7 }]);
		assert.equal(built.automatic.weeklyCorrectness.reduce((sum, week) => sum + week.attempts, 0), 7);
		assert.deepEqual(built.automatic.calibration, {
			attempts: 7, meanConfidence: 50, accuracy: 6 / 7, overconfidentErrors: 0, underconfidentCorrect: 0,
		});
		assert.equal(built.automatic.recentReviewCount, 0);
		assert.deepEqual(built.automatic.goals, [{ id: "teach", title: "Unmapped goal", propositions: 0,
			reviewed: 0, attempts: 7, independentCorrect: 6, rate: 6 / 7 }]);
		assert.deepEqual(built.automatic.languages, [{ target: "es", propositions: 0,
			reviewed: 0, attempts: 7, independentCorrect: 6, rate: 6 / 7 }]);
		assert.deepEqual(built.automatic.bestHours, [{ hour: new Date(chat.createdAt!).getHours(), sessionCount: 1,
			attempts: 7, independentCorrect: 6, rate: 6 / 7 }]);
	});

	it("omits prediction, dismissed, errored and ungraded questions", () => {
		const ungraded = gradedQuestion(NOW - 1000, true);
		const answer = ungraded[1]!;
		if (answer.role === "toolResult") delete (answer.details as { correct?: boolean }).correct;
		const chat: ReviewChatInput = { id: "teach", messages: [
			...gradedQuestion(NOW - 1000, true, "quiz", "check"),
			...gradedQuestion(NOW - 1000, false, "quiz", "predict"),
			...gradedQuestion(NOW - 1000, false, "probe", "check", true),
			...gradedQuestion(NOW - 1000, false, "probe", "check", false, true),
			...ungraded,
		] };
		const built = buildLearnerProfile(defaultLearnerProfile(), [], [chat], NOW);
		assert.deepEqual(built.automatic.questionTypes, [{ type: "single", attempts: 1, independentCorrect: 1, rate: 1 }]);
	});

	it("preserves every manual field and existing fit history while replacing automatic observations", () => {
		const profile = defaultLearnerProfile();
		profile.manual = {
			preferenceOrder: "examples-first", sessionMinutes: 25, commonErrorNotes: "I confuse inverse functions.",
			dailyNewLimit: 12, requestRetention: 0.93,
		};
		profile.automatic.commonErrors = [{ missClass: "structural", count: 99 }];
		profile.fsrs.weights = [...default_w];
		const built = buildLearnerProfile(profile, [node("a")], [practice(round(["a"], NOW - DAY))], NOW);
		assert.deepEqual(built.manual, profile.manual);
		assert.equal(built.fsrs, profile.fsrs);
		assert.deepEqual(built.automatic.commonErrors, []);
		assert.deepEqual(profile.automatic.commonErrors, [{ missClass: "structural", count: 99 }]);
	});

	it("counts a two-proposition confusion as one error and one question", () => {
		const built = buildLearnerProfile(defaultLearnerProfile(), [node("a"), node("b")], [
			practice(round(["a", "b"], NOW - DAY, "surrendered", null, "discrimination")),
		], NOW);
		assert.deepEqual(built.automatic.commonErrors, [{ missClass: "discrimination", count: 1 }]);
		assert.deepEqual(built.automatic.confusionPairs, [{ a: "a", b: "b", count: 1 }]);
		assert.deepEqual(built.automatic.questionTypes, [{ type: "recall", attempts: 1, independentCorrect: 0, rate: 0 }]);
		assert.equal(built.automatic.weeklyCorrectness.reduce((sum, week) => sum + week.attempts, 0), 1);
	});

	it("excludes hinted and completion work from independent attempts but includes independent errors and low confidence successes", () => {
		const built = buildLearnerProfile(defaultLearnerProfile(), [node("a")], [practice([
			...round(["a"], NOW - 4 * DAY, "solved", "R0"),
			...round(["a"], NOW - 3 * DAY, "solvedWithHints", "R2"),
			...round(["a"], NOW - 2 * DAY, "solved", "R0", null, "completion"),
			...round(["a"], NOW - DAY, "surrendered", "R0", "cue"),
			...round(["a"], NOW - 1000, "solved", "R0", null, "recall", 20),
		])], NOW);
		const attempts = built.automatic.weeklyCorrectness.reduce((sum, week) => sum + week.attempts, 0);
		const correct = built.automatic.weeklyCorrectness.reduce((sum, week) => sum + week.independentCorrect, 0);
		assert.equal(attempts, 3);
		assert.equal(correct, 2);
		assert.deepEqual(built.automatic.questionTypes.find((entry) => entry.type === "completion"), {
			type: "completion", attempts: 0, independentCorrect: 0, rate: null,
		});
	});

	it("limits the weekly series to thirty local calendar days and represents missing evidence as null", () => {
		const built = buildLearnerProfile(defaultLearnerProfile(), [node("a")], [practice([
			...round(["a"], NOW - 35 * DAY),
			...round(["a"], NOW - DAY),
		])], NOW);
		assert.equal(built.automatic.weeklyCorrectness.reduce((sum, week) => sum + week.attempts, 0), 1);
		assert.ok(built.automatic.weeklyCorrectness.some((week) => week.attempts === 0 && week.rate === null));
		assert.ok(built.automatic.weeklyCorrectness.every((week) => Date.parse(week.from) <= Date.parse(week.to)));
	});

	it("rebuilds goals from teaching provenance and breaks language progress down by target tag", () => {
		const chats: ReviewChatInput[] = [
			{ id: "teach", title: "Understand tense", createdAt: new Date(NOW - 10 * DAY).toISOString(),
				language: { target: "es", native: "zh-CN" }, messages: [] },
			practice(round(["a"], NOW - DAY), { target: "es", native: "zh-CN" }),
		];
		const built = buildLearnerProfile(defaultLearnerProfile(), [node("a"), node("b")], chats, NOW);
		assert.deepEqual(built.automatic.goals, [{
			id: "teach", title: "Understand tense", propositions: 2, reviewed: 1,
			attempts: 1, independentCorrect: 1, rate: 1,
		}]);
		assert.deepEqual(built.automatic.languages, [{ target: "es", propositions: 2, reviewed: 1,
			attempts: 1, independentCorrect: 1, rate: 1 }]);
	});

	it("does not lower the adaptive limit again when the same backlog is read twice that day", () => {
		const chats = [practice(round(["a"], NOW - 20 * DAY))];
		const first = buildLearnerProfile(defaultLearnerProfile(), [node("a")], chats, NOW);
		const second = buildLearnerProfile(first, [node("a")], chats, NOW + 1000);
		assert.equal(first.automatic.adaptiveDailyNewLimit, 19);
		assert.equal(second.automatic.adaptiveDailyNewLimit, 19);
	});

	it("summarizes manual preferences and observations in at most twelve lines", () => {
		const profile = buildLearnerProfile(defaultLearnerProfile(), [node("a"), node("b")], [
			practice(round(["a", "b"], NOW - 1000, "surrendered", "R0", "discrimination"),
				{ target: "es", native: "zh-CN" }),
		], NOW);
		profile.manual = { preferenceOrder: "principles-first", sessionMinutes: 35,
			commonErrorNotes: "Inverse functions\nneed another example", dailyNewLimit: 8, requestRetention: 0.95 };
		const summary = learnerProfileSummary(profile);
		assert.ok(summary.split("\n").length <= 12);
		assert.match(summary, /principles-first/);
		assert.match(summary, /35 minutes/);
		assert.match(summary, /8 \(learner-fixed\)/);
		assert.match(summary, /Inverse functions\\nneed another example/);
		assert.match(summary, /discrimination/);
		assert.match(summary, /population parameters/);
	});
});

// Each test process gets its own profile within the runner's temporary data root.
process.env.LH_DATA_DIR = path.join(process.env.LH_DATA_DIR!, "learner-profile-tests");
const { PATHS } = await import("../config.ts");
const { readLearnerProfile, writeLearnerProfile } = await import("../src/store/learner-profile.ts");

describe("learner profile persistence", () => {
	it("starts with defaults, stores both sections in profile.json and surfaces corrupt JSON", () => {
		assert.deepEqual(readLearnerProfile(), defaultLearnerProfile());
		const profile = defaultLearnerProfile();
		profile.manual.commonErrorNotes = "I tend to miss units.";
		profile.manual.dailyNewLimit = 9;
		profile.automatic.commonErrors = [{ missClass: "execution", count: 3 }];
		writeLearnerProfile(profile);
		assert.deepEqual(readLearnerProfile(), profile);
		const file = path.join(PATHS.data, "profile.json");
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), profile);
		fs.writeFileSync(file, "{broken", "utf8");
		assert.throws(readLearnerProfile, SyntaxError);
		writeLearnerProfile(profile);
	});
});

describe("learner profile server", () => {
	it("updates manual fields without overwriting other choices and records an explicit insufficient refit", async () => {
		const { updateLearnerProfile, learnerProfileView, refitLearnerProfile, learnerProfilePromptSummary } =
			await import("../src/server/learner-profile.ts");
		writeLearnerProfile(defaultLearnerProfile());
		const first = updateLearnerProfile({ dailyNewLimit: 11, commonErrorNotes: "Check signs." });
		assert.equal(first.manual.dailyNewLimit, 11);
		const second = updateLearnerProfile({ preferenceOrder: "examples-first" });
		assert.equal(second.manual.dailyNewLimit, 11);
		assert.equal(second.manual.commonErrorNotes, "Check signs.");
		assert.equal(second.fsrs.history.length, 0);
		const fitted = refitLearnerProfile(NOW);
		assert.equal(fitted.fsrs.weights, null);
		assert.equal(fitted.fsrs.history[0]!.reason, "insufficient");
		assert.equal(fitted.fsrs.history[0]!.sampleCount, 0);
		const reread = learnerProfileView(NOW + 1000);
		assert.equal(reread.fsrs.history.length, 1);
		assert.ok(learnerProfilePromptSummary().split("\n").length <= 12);
	});

	it("fits at 200 eligible events, waits for fifty new ones and disables personalization below the threshold", async () => {
		const { learnerProfileView, refitLearnerProfile } = await import("../src/server/learner-profile.ts");
		const { stores } = await import("../src/server/stores.ts");
		writeLearnerProfile(defaultLearnerProfile());
		stores.graphStore.appendNode(node("a"));
		const chat = stores.chatStore.createChat("Personalization sample", "practice");
		const messages = Array.from({ length: 200 }, (_, index) =>
			round(["a"], NOW - 12 * DAY + index * 3600000)).flat();
		stores.chatStore.saveMessages(chat.id, messages);
		const initial = learnerProfileView(NOW);
		assert.equal(initial.fsrs.history.length, 1);
		assert.equal(initial.fsrs.history[0]!.sampleCount, 200);
		assert.equal(learnerProfileView(NOW + 1).fsrs.history.length, 1);

		messages.push(...round(["a"], NOW - 12 * DAY + 200 * 3600000));
		stores.chatStore.saveMessages(chat.id, messages);
		assert.equal(learnerProfileView(NOW + 2).fsrs.history.length, 1);

		messages.push(...Array.from({ length: 49 }, (_, index) =>
			round(["a"], NOW - 12 * DAY + (201 + index) * 3600000)).flat());
		stores.chatStore.saveMessages(chat.id, messages);
		const refitted = learnerProfileView(NOW + 3);
		assert.equal(refitted.fsrs.history.length, 2);
		assert.equal(refitted.fsrs.history[1]!.sampleCount, 250);

		const reduced = Array.from({ length: 199 }, (_, index) =>
			round(["a"], NOW - 12 * DAY + index * 3600000)).flat();
		reduced.push(...Array.from({ length: 200 }, (_, index) =>
			round(["a"], NOW - 3 * DAY + index * 1000, "surrendered", null, "careless")).flat());
		stores.chatStore.saveMessages(chat.id, reduced);
		const insufficient = learnerProfileView(NOW + 4);
		assert.equal(insufficient.fsrs.history.length, 2);
		assert.equal(insufficient.fsrs.weights, null);
		const explicit = refitLearnerProfile(NOW + 5);
		assert.equal(explicit.fsrs.history.at(-1)!.reason, "insufficient");
		assert.equal(explicit.fsrs.history.at(-1)!.sampleCount, 199);
		reduced.push(...round(["a"], NOW - 1000));
		stores.chatStore.saveMessages(chat.id, reduced);
		const threshold = learnerProfileView(NOW + 6);
		assert.equal(threshold.fsrs.history.length, 4);
		assert.equal(threshold.fsrs.history.at(-1)!.sampleCount, 200);
		assert.notEqual(threshold.fsrs.history.at(-1)!.reason, "insufficient");
	});
});

describe("learner profile HTTP transport", () => {
	it("accepts optional manual limits and clamps retention while ignoring unknown fields", async () => {
		const { GET, PATCH } = await import("../app/api/profile/route.ts");
		const getResponse = await GET();
		assert.equal(getResponse.status, 200);
		const got = await getResponse.json();
		assert.equal(got.version, 1);
		assert.equal(got.manual.preferenceOrder, null);
		const patchProfile = (fields: Record<string, unknown>) => PATCH(new Request("http://localhost/api/profile", {
			method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields),
		}));
		const pause = await patchProfile({ commonErrorNotes: "Track signs.", dailyNewLimit: 0, requestRetention: 0.6, foo: 1 });
		assert.equal(pause.status, 200);
		assert.deepEqual((await pause.json()).manual, {
			preferenceOrder: null, sessionMinutes: null, commonErrorNotes: "Track signs.", dailyNewLimit: 0, requestRetention: 0.7,
		});
		assert.equal(readLearnerProfile().manual.dailyNewLimit, 0);
		const { GET: getReview } = await import("../app/api/review/route.ts");
		const { stores } = await import("../src/server/stores.ts");
		stores.graphStore.appendNode(node("unreviewed"));
		const pausedReview = await (await getReview()).json();
		assert.equal(pausedReview.stats.dailyNewLimit, 0);
		assert.deepEqual(pausedReview.dueNew, []);

		const raise = await patchProfile({ dailyNewLimit: 80, requestRetention: 0.99 });
		assert.equal(raise.status, 200);
		assert.equal((await raise.json()).manual.dailyNewLimit, 80);
		assert.equal(readLearnerProfile().manual.requestRetention, 0.99);
		const resumedReview = await (await getReview()).json();
		assert.equal(resumedReview.stats.dailyNewLimit, 80);
		assert.ok(resumedReview.dueNew.some((item: { id: string }) => item.id === "unreviewed"));

		const absent = await patchProfile({ requestRetention: 1.1 });
		assert.equal(absent.status, 200);
		assert.equal((await absent.json()).manual.dailyNewLimit, 80);
		assert.equal(readLearnerProfile().manual.requestRetention, 0.99);

		const clear = await patchProfile({ dailyNewLimit: null });
		assert.equal(clear.status, 200);
		const cleared = await clear.json();
		assert.equal(cleared.manual.dailyNewLimit, null);
		assert.equal((await (await getReview()).json()).stats.dailyNewLimit, cleared.automatic.adaptiveDailyNewLimit);
		for (const dailyNewLimit of [-1, 2.5]) {
			const response = await patchProfile({ dailyNewLimit });
			assert.equal(response.status, 400);
		}
		const { POST } = await import("../app/api/profile/refit/route.ts");
		const refitResponse = await POST();
		assert.equal(refitResponse.status, 200);
		const refitted = await refitResponse.json();
		assert.equal(refitted.fsrs.history.at(-1).sampleCount, 200);
		assert.equal(refitted.manual.commonErrorNotes, "Track signs.");
	});
});
