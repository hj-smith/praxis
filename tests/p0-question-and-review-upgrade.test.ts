import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Value } from "typebox/value";
import { createEmptyCard, default_w, fsrs, generatorParameters } from "ts-fsrs";
import { ProbeDoneCard } from "../components/artifacts/probe-done-card.tsx";
import { I18nProvider } from "../lib/i18n/provider.tsx";
import { bareQuestionTools, composeInstructions } from "../src/agent/teacher-agent.ts";
import { probeQuizTool } from "../src/agent/tools.ts";
import { withArgumentHeal } from "../src/agent/tools/heal.ts";
import type { GraphChain, GraphNode } from "../src/core/contracts/graph.ts";
import { probeDoneInputSchema, probeDoneSchemaLock } from "../src/core/contracts/probe.ts";
import {
	EARLY_MIN_EVENTS,
	MAX_S0_SCALE,
	MIN_S0_SCALE,
	optimizeEarlyFsrs,
	optimizeFsrs,
	scaleInitialStability,
} from "../src/core/fsrs-optimize.ts";
import {
	buildLearnerProfile,
	defaultLearnerProfile,
	effectiveReviewWeights,
	learnerProfileSummary,
} from "../src/core/learner-profile.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	coerceCorrectAnswer,
	normalizeOptions,
	quizInputProblems,
	resolveCorrect,
	resolveCorrectIndices,
} from "../src/core/question-core.ts";
import {
	diagnoseBrokenPremiseChain,
	REVIEW_DEFAULTS,
	reviewSnapshot,
	reviewSnapshotFromEvents,
	type ReviewEvent,
	type ReviewGrade,
	type ReviewItem,
} from "../src/core/review.ts";
import { parseProbeDoneInput, parseQuizInput } from "../src/core/tool-parts.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 1, 9, 0, 0);

function makeNode(id: string, createdMs = T0, chatId = "chat_teach"): GraphNode {
	return {
		id,
		name: id,
		statement: `Proposition ${id}`,
		aliases: [],
		createdAt: new Date(createdMs).toISOString(),
		provenance: [{ chatId, messageId: "m1" }],
	};
}

let roundSeq = 0;
function makePracticeRound(
	target: string[],
	outcome: "solved" | "surrendered" | "movedOn",
	atMs: number,
	missClass: ReviewEvent["missClass"] = null,
): LhMessage[] {
	const p = `pose_${++roundSeq}`;
	const c = `conclude_${roundSeq}`;
	const stamps = {
		api: "test",
		provider: "test",
		model: "test",
		stopReason: "toolUse",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} as const;
	return [
		{
			id: `msg_${p}`,
			role: "assistant",
			timestamp: atMs - 1000,
			...stamps,
			content: [
				{
					type: "toolCall",
					id: p,
					name: "problem",
					arguments: { statement: "Solve", modelSolution: "Ans", target, mode: "recall" },
				},
			],
		},
		{
			id: `res_${p}`,
			role: "toolResult",
			timestamp: atMs - 900,
			toolCallId: p,
			toolName: "problem",
			content: [],
			isError: false,
		},
		{
			id: `msg_${c}`,
			role: "assistant",
			timestamp: atMs,
			...stamps,
			content: [
				{
					type: "toolCall",
					id: c,
					name: "conclude",
					arguments: { outcome, rung: null, missClass, verdict: "Done", retest: false },
				},
			],
		},
		{
			id: `res_${c}`,
			role: "toolResult",
			timestamp: atMs + 1,
			toolCallId: c,
			toolName: "conclude",
			content: [],
			isError: false,
		},
	] as unknown as LhMessage[];
}

function syntheticScaledHistory(scale: number, pairCount: number): ReviewEvent[] {
	const weights = scaleInitialStability(scale, default_w);
	const model = fsrs(generatorParameters({ w: weights, enable_fuzz: false, enable_short_term: false }));
	const events: ReviewEvent[] = [];
	const delay = 7;
	const grade: ReviewGrade = 3;
	for (let i = 0; i < pairCount; i++) {
		const nodeId = `scaled_${i}`;
		const at = T0 + i * 20 * DAY;
		const initialized = model.next(createEmptyCard(new Date(at)), new Date(at), grade).card;
		const p = model.get_retrievability(initialized, new Date(at + delay * DAY), false);
		const quantile = ((i % 16) + 0.5) / 16;
		const correct = quantile < p;
		events.push({
			nodeId,
			at,
			grade,
			chatId: "practice_scaled",
			concludeCallId: `init_${i}`,
			source: "practice",
		});
		events.push({
			nodeId,
			at: at + delay * DAY,
			grade: correct ? 3 : 1,
			correct,
			chatId: "practice_scaled",
			concludeCallId: `rep_${i}`,
			source: "practice",
		});
	}
	return events;
}

describe("P0.1: quiz / probe option label-to-value normalization", () => {
	const options = [
		{ label: "$6\\cos(2x)$", value: "opt_a" },
		{ label: "$2\\cos(2x)$", value: "opt_b" },
		{ label: "Constant phase", value: "opt_c" },
	];

	it("normalizes an unambiguous exact option label to its canonical option.value in heal.ts and question-core", () => {
		const quiz = bareQuestionTools().quiz!;
		const raw = {
			type: "check",
			nodeId: "chain-rule",
			question: "What is dy/dt?",
			options,
			explanation: "Multiply by inner derivative.",
			correctAnswer: "  $6\\cos(2x)$  ",
		};
		const healed = quiz.prepareArguments!(raw) as typeof raw;
		assert.equal(healed.correctAnswer, "opt_a");
		assert.equal(raw.correctAnswer, "  $6\\cos(2x)$  ", "caller object is not mutated in place");
		assert.equal(quiz.prepareArguments!(healed), healed, "canonical arguments pass through by reference");

		assert.deepEqual(quizInputProblems(raw), []);
		assert.ok(parseQuizInput(raw), "display seam also accepts raw label correctAnswer");
		const normalizedOpts = normalizeOptions(options);
		assert.deepEqual(resolveCorrect(raw.correctAnswer, normalizedOpts), { indices: [1] });
		assert.deepEqual(resolveCorrectIndices(raw.correctAnswer, normalizedOpts.toReversed()), { indices: [3] });
		assert.deepEqual(coerceCorrectAnswer(raw.correctAnswer, options), ["opt_a"]);
	});

	it("falls back to trimmed case-insensitive label match only when 0 exact label matches exist", () => {
		const healedProbe = withArgumentHeal(probeQuizTool);
		const raw = {
			question: "Which regime?",
			options,
			explanation: "Zero derivative.",
			correctAnswer: "  constant PHASE ",
		};
		const healed = healedProbe.prepareArguments!(raw) as typeof raw;
		assert.equal(healed.correctAnswer, "opt_c");
		assert.deepEqual(quizInputProblems(raw), []);
		assert.deepEqual(resolveCorrectIndices("constant PHASE", normalizeOptions(options)), { indices: [3] });

		// When two labels differ only by case, an exact match wins unambiguously,
		// while a third casing with 0 exact matches and 2 case-insensitive matches is rejected as ambiguous.
		const caseSensitiveOpts = [
			{ label: "Mitosis", value: "upper" },
			{ label: "mitosis", value: "lower" },
		];
		assert.equal(
			(healedProbe.prepareArguments!({ ...raw, options: caseSensitiveOpts, correctAnswer: "Mitosis" }) as typeof raw)
				.correctAnswer,
			"upper",
		);
		const ambiguousCasing = { ...raw, options: caseSensitiveOpts, correctAnswer: "MITOSIS" };
		assert.equal(healedProbe.prepareArguments!(ambiguousCasing), ambiguousCasing);
		const problems = quizInputProblems(ambiguousCasing);
		assert.equal(problems.length, 1);
		assert.match(problems[0]!, /ambiguous/i);
		const resolved = resolveCorrectIndices("MITOSIS", normalizeOptions(caseSensitiveOpts));
		assert.ok(resolved.error);
		assert.match(resolved.error, /ambiguous/i);
	});

	it("rejects duplicate identical labels honestly as ambiguous without rewriting", () => {
		const quiz = bareQuestionTools().quiz!;
		const dupLabelOptions = [
			{ label: "42 J", value: "kinetic" },
			{ label: "42 J", value: "potential" },
		];
		const raw = {
			type: "check",
			nodeId: "energy",
			question: "Which value?",
			options: dupLabelOptions,
			explanation: "Work-energy theorem.",
			correctAnswer: "42 J",
		};
		assert.equal(quiz.prepareArguments!(raw), raw, "ambiguous label is never guessed");
		const problems = quizInputProblems(raw);
		assert.equal(problems.length, 1);
		assert.match(problems[0]!, /ambiguous/i);
		assert.equal(parseQuizInput(raw), undefined);
		const resolved = resolveCorrect("42 J", normalizeOptions(dupLabelOptions));
		assert.ok(resolved.error);
		assert.match(resolved.error, /ambiguous/i);
	});

	it("prioritizes option.value matches over option.label matches and supports multi-select arrays", () => {
		const crossOpts = [
			{ label: "opt_b", value: "opt_a" },
			{ label: "Actual B", value: "opt_b" },
		];
		assert.deepEqual(coerceCorrectAnswer("opt_b", crossOpts), ["opt_b"]);
		assert.deepEqual(resolveCorrectIndices("opt_b", normalizeOptions(crossOpts)), { indices: [2] });

		const quiz = bareQuestionTools().quiz!;
		const multiRaw = {
			type: "check",
			nodeId: "chain-rule",
			question: "Select both valid terms",
			options,
			multiSelect: true,
			explanation: "Both apply.",
			correctAnswer: ["$6\\cos(2x)$", ":opt_b"],
		};
		const healed = quiz.prepareArguments!(multiRaw) as typeof multiRaw;
		assert.deepEqual(healed.correctAnswer, ["opt_a", "opt_b"]);
		assert.deepEqual(quizInputProblems(multiRaw), []);
		assert.deepEqual(resolveCorrectIndices(multiRaw.correctAnswer, normalizeOptions(options)), { indices: [1, 2] });
	});
});

describe("P0.2: Prober → Teacher misconceptions, assumptions, UI card, and prompt guardrails", () => {
	const fullAssessment = {
		strands: [
			{
				strand: "Bayesian update order",
				assessment: "Floor: knows Bayes' rule; ceiling: omits transition step before likelihood.",
			},
		],
		summary: "Start from two-step state prediction then observation update.",
		misconceptionsDetected: [
			"Treats prior-to-posterior update as single-step without latent transition T.",
		],
		assumptionsToVerify: [
			"Attached handout claims slip parameter S is time-invariant [unverified source].",
		],
	};

	it("validates misconceptionsDetected and assumptionsToVerify in probeDoneInputSchema and locks types", () => {
		const locked = probeDoneSchemaLock({ assessment: fullAssessment });
		assert.deepEqual(locked.assessment.misconceptionsDetected, fullAssessment.misconceptionsDetected);
		assert.deepEqual(locked.assessment.assumptionsToVerify, fullAssessment.assumptionsToVerify);

		const parsed = parseProbeDoneInput({ assessment: fullAssessment });
		assert.ok(parsed);
		assert.deepEqual(parsed.assessment.misconceptionsDetected, fullAssessment.misconceptionsDetected);
		assert.deepEqual(parsed.assessment.assumptionsToVerify, fullAssessment.assumptionsToVerify);

		// Malformed non-array or object entries are rejected by schema check and parse seam.
		assert.equal(
			Value.Check(probeDoneInputSchema, {
				assessment: { ...fullAssessment, misconceptionsDetected: "not-an-array" },
			}),
			false,
		);
		assert.equal(
			parseProbeDoneInput({
				assessment: { ...fullAssessment, assumptionsToVerify: [{ invalid: true }] },
			}),
			undefined,
		);
		assert.ok("misconceptionsDetected" in probeDoneInputSchema.properties.assessment.properties);
		assert.ok("assumptionsToVerify" in probeDoneInputSchema.properties.assessment.properties);
	});

	it("renders misconceptionsDetected and assumptionsToVerify cleanly in en and zh-CN with flat 1px rules", () => {
		const enHtml = renderToStaticMarkup(
			React.createElement(I18nProvider, {
				initialLocale: "en",
				children: React.createElement(ProbeDoneCard, {
					part: { state: "output-available", input: { assessment: fullAssessment }, output: { ok: true } },
				}),
			}),
		);
		assert.ok(enHtml.includes('data-testid="probe-done-misconceptions"'));
		assert.ok(enHtml.includes('data-testid="probe-done-assumptions"'));
		assert.match(enHtml, /Misconceptions detected/);
		assert.match(enHtml, /Assumptions to verify/);
		assert.match(enHtml, /without latent transition T/);
		assert.match(enHtml, /slip parameter S is time-invariant/);
		assert.doesNotMatch(enHtml, /border-l-[248]|border-r-[248]/, "no >1px side borders per DESIGN.md");

		const zhHtml = renderToStaticMarkup(
			React.createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: React.createElement(ProbeDoneCard, {
					part: { state: "output-available", input: { assessment: fullAssessment }, output: { ok: true } },
				}),
			}),
		);
		assert.match(zhHtml, /检测到的概念误区/);
		assert.match(zhHtml, /待核验的前提假设/);

		// Omitted or blank arrays render neither section.
		const minimalHtml = renderToStaticMarkup(
			React.createElement(I18nProvider, {
				initialLocale: "en",
				children: React.createElement(ProbeDoneCard, {
					part: {
						state: "output-available",
						input: {
							assessment: {
								strands: fullAssessment.strands,
								misconceptionsDetected: ["   "],
								assumptionsToVerify: [],
							},
						},
						output: { ok: true },
					},
				}),
			}),
		);
		assert.ok(!minimalHtml.includes("probe-done-misconceptions"));
		assert.ok(!minimalHtml.includes("probe-done-assumptions"));
	});

	it("strengthens Prober and Teacher system prompts with misconceptions, plan_init, and check guardrails", () => {
		const prober = composeInstructions("prober");
		assert.match(prober, /misconceptionsDetected/);
		assert.match(prober, /assumptionsToVerify/);

		const teacher = composeInstructions("teacher");
		assert.match(teacher, /misconceptionsDetected/);
		assert.match(teacher, /assumptionsToVerify/);
		assert.match(teacher, /plan_init/);
		assert.match(teacher, /quiz\(type="check"/);
	});
});

describe("P2.7a: diagnoseBrokenPremiseChain and ReviewItem.diagnosticPremises", () => {
	const chains: Array<Pick<GraphChain, "id" | "premises" | "conclusion">> = [
		{ id: "arg_1", premises: ["p1"], conclusion: "p2" },
		{ id: "arg_2", premises: ["p2"], conclusion: "p3" },
		{ id: "arg_3", premises: ["p3"], conclusion: "p4" },
		{ id: "arg_4", premises: ["p4"], conclusion: "goal" },
	];

	function itemStub(id: string, overrides: Partial<ReviewItem> = {}): ReviewItem {
		return {
			id,
			name: id,
			statement: id,
			state: "review",
			due: new Date(T0).toISOString(),
			reps: 3,
			lapses: 0,
			stability: 12,
			retrievability: 0.95,
			...overrides,
		};
	}

	it("selects binary-midpoint depth Math.max(1, Math.floor(maxDepth / 2)) first when upstream chain is untested", () => {
		// Upstream depths from "goal": p4=1, p3=2, p2=3, p1=4 → maxDepth=4, midpoint=2 → p3 first.
		const order = diagnoseBrokenPremiseChain("goal", chains, new Map());
		assert.equal(order[0], "p3");
		assert.deepEqual(new Set(order), new Set(["p1", "p2", "p3", "p4"]));
	});

	it("skips healthy >= 0.85 ancestors and prioritizes lapsed / < 0.85 / untested ancestors near midpoint", () => {
		const scheduled = new Map<string, ReviewItem>([
			["p4", itemStub("p4", { retrievability: 0.94 })],
			["p3", itemStub("p3", { retrievability: 0.92 })], // midpoint is already solid → skipped
			["p2", itemStub("p2", { retrievability: 0.72 })], // depth 3 (|3 - 2| = 1), < 0.85
			["p1", itemStub("p1", { reps: 0, state: "new", retrievability: undefined })], // depth 4 (|4 - 2| = 2), untested
		]);
		assert.deepEqual(diagnoseBrokenPremiseChain("goal", chains, scheduled), ["p2", "p1"]);

		// When every upstream premise is tested, unlapsed, and >= 0.85, returns [].
		const allSolid = new Map<string, ReviewItem>([
			["p4", itemStub("p4", { retrievability: 0.91 })],
			["p3", itemStub("p3", { retrievability: 0.90 })],
			["p2", itemStub("p2", { retrievability: 0.88 })],
			["p1", itemStub("p1", { retrievability: 0.86 })],
		]);
		assert.deepEqual(diagnoseBrokenPremiseChain("goal", chains, allSolid), []);
	});

	it("traverses cyclic premise graphs safely without infinite loops or returning nodeId itself", () => {
		const cyclic: Array<Pick<GraphChain, "id" | "premises" | "conclusion">> = [
			{ id: "c1", premises: ["a"], conclusion: "goal" },
			{ id: "c2", premises: ["b"], conclusion: "a" },
			{ id: "c3", premises: ["goal", "a"], conclusion: "b" },
			{ id: "c4", premises: ["goal"], conclusion: "goal" },
		];
		const diagnosed = diagnoseBrokenPremiseChain("goal", cyclic, new Map());
		assert.ok(!diagnosed.includes("goal"));
		assert.deepEqual(new Set(diagnosed), new Set(["a", "b"]));
	});

	it("populates ReviewItem.diagnosticPremises in reviewSnapshot / reviewSnapshotFromEvents when chains are passed", () => {
		const nodes = ["p1", "p2", "p3", "p4", "goal"].map((id) => makeNode(id));
		const chats = [
			{
				id: "chat_practice",
				kind: "practice",
				messages: [
					...makePracticeRound(["p4"], "solved", T0 + DAY + 1000),
					...makePracticeRound(["goal"], "surrendered", T0 + DAY + 2000, "structural"),
				],
			},
		];
		const withoutChains = reviewSnapshot(nodes, chats, T0 + 2 * DAY, REVIEW_DEFAULTS, new Map());
		assert.equal(withoutChains.scheduled.find((i) => i.id === "goal")?.diagnosticPremises, undefined);

		const withChains = reviewSnapshot(nodes, chats, T0 + 2 * DAY, REVIEW_DEFAULTS, new Map(), chains);
		const goalItem = withChains.scheduled.find((i) => i.id === "goal")!;
		const p4Item = withChains.scheduled.find((i) => i.id === "p4")!;
		assert.ok(Array.isArray(goalItem.diagnosticPremises));
		assert.equal(goalItem.diagnosticPremises[0], "p3", "midpoint p3 is diagnosed first on broken goal");
		assert.ok(!goalItem.diagnosticPremises.includes("p4"), "healthy p4 (>= 0.85) is omitted");
		assert.equal(p4Item.diagnosticPremises, undefined, "healthy p4 itself needs no broken-chain diagnosis");

		const replayed = reviewSnapshotFromEvents(
			nodes,
			chats,
			withChains.events,
			T0 + 2 * DAY,
			REVIEW_DEFAULTS,
			new Map(),
			chains,
		);
		assert.deepEqual(
			replayed.scheduled.find((i) => i.id === "goal")?.diagnosticPremises,
			goalItem.diagnosticPremises,
		);
	});
});

describe("P2.7b: early 1-DOF FSRS initial-stability smoothing (30..199 events)", () => {
	it("rejects fewer than 30 eligible events as insufficient", () => {
		const events = syntheticScaledHistory(0.65, 14); // 28 events < 30
		assert.equal(events.length, 28);
		const fit = optimizeEarlyFsrs(events);
		assert.equal(fit.sampleCount, 28);
		assert.equal(fit.adopted, false);
		assert.equal(fit.reason, "insufficient");
		assert.equal(fit.mode, "insufficient");
		assert.equal(fit.s0Scale, 1);
		assert.deepEqual(fit.weights, default_w);
	});

	it("fits s0Scale in [0.6, 1.6] on 30..199 events when 20% chronological holdout log-loss improves", () => {
		for (const truthScale of [0.65, 1.5]) {
			const events = syntheticScaledHistory(truthScale, 80); // 160 eligible events in [30, 199]
			assert.ok(events.length >= EARLY_MIN_EVENTS && events.length < 200);
			const fit = optimizeEarlyFsrs(events);
			assert.equal(fit.mode, "early-1dof");
			assert.equal(fit.sampleCount, 160);
			assert.equal(fit.trainingCount, 128);
			assert.equal(fit.validationCount, 32);
			assert.equal(fit.adopted, true);
			assert.equal(fit.reason, "improved");
			assert.ok(fit.s0Scale >= MIN_S0_SCALE && fit.s0Scale <= MAX_S0_SCALE);
			assert.ok(fit.after.logLoss < fit.before.logLoss, "20% chronological holdout loss strictly improved");
			if (truthScale < 1) assert.ok(fit.s0Scale < 1);
			else assert.ok(fit.s0Scale > 1);
			assert.deepEqual(fit.weights.slice(4), default_w.slice(4), "only w[0..3] are scaled");
		}
	});

	it("rejects early 1-DOF smoothing when 20% chronological holdout loss does not improve over defaults", () => {
		// First 80% (64 events = 32 pairs) always fail at 2 days (pushes s0Scale -> 0.6),
		// while held-out 20% (16 events = 8 pairs) always succeed at 10 days (penalizes 0.6 vs 1.0).
		const adversarial: ReviewEvent[] = [];
		for (let i = 0; i < 40; i++) {
			const nodeId = `adv_${i}`;
			const at = T0 + i * 20 * DAY;
			const inHoldout = i >= 32;
			const delay = inHoldout ? 10 : 2;
			const correct = inHoldout;
			adversarial.push({ nodeId, at, grade: 3, chatId: "adv", concludeCallId: `i_${i}`, source: "practice" });
			adversarial.push({
				nodeId,
				at: at + delay * DAY,
				grade: correct ? 3 : 1,
				correct,
				chatId: "adv",
				concludeCallId: `r_${i}`,
				source: "practice",
			});
		}
		const fit = optimizeEarlyFsrs(adversarial);
		assert.equal(fit.sampleCount, 80);
		assert.equal(fit.mode, "early-1dof");
		assert.equal(fit.adopted, false);
		assert.equal(fit.reason, "not-improved");
		assert.equal(fit.s0Scale, 1);
		assert.ok(fit.after.logLoss >= fit.before.logLoss);
		assert.deepEqual(fit.weights, default_w);
	});

	it("integrates early smoothing into buildLearnerProfile (30..199) while keeping >= 200 4-param fitting intact", () => {
		const pairCount = 30; // 60 practice review events
		const nodes = Array.from({ length: pairCount }, (_, i) => makeNode(`lp_${i}`, T0 - 5 * DAY));
		const messages: LhMessage[] = [];
		for (let i = 0; i < pairCount; i++) {
			const at = T0 + i * 10 * DAY;
			// Rapid forgetting after 2 days → s0Scale < 1 improves held-out log-loss over default_w
			messages.push(...makePracticeRound([`lp_${i}`], "solved", at));
			messages.push(...makePracticeRound([`lp_${i}`], "surrendered", at + 2 * DAY, "cue"));
		}
		const nowMs = T0 + pairCount * 10 * DAY + 5 * DAY;
		const built = buildLearnerProfile(
			defaultLearnerProfile(),
			nodes,
			[{ id: "practice_early", kind: "practice", createdAt: new Date(T0).toISOString(), messages }],
			nowMs,
		);
		assert.equal(built.fsrs.weights, null, "4-param weights remain null below 200 events");
		assert.ok(built.fsrs.s0Scale !== undefined && built.fsrs.s0Scale >= MIN_S0_SCALE && built.fsrs.s0Scale < 1);
		assert.ok(Array.isArray(built.fsrs.earlyWeights));
		assert.deepEqual(effectiveReviewWeights(built), built.fsrs.earlyWeights);
		assert.match(learnerProfileSummary(built), /early-smoothed parameters/);

		// >= 200 events: optimizeEarlyFsrs delegates to full 4-parameter optimizeFsrs.
		const truth4 = [...default_w];
		truth4.splice(0, 4, 0.5, 2.8, 6.5, 19);
		const model4 = fsrs(generatorParameters({ w: truth4, enable_fuzz: false, enable_short_term: false }));
		const fullEvents: ReviewEvent[] = [];
		let idx = 0;
		for (let rep = 0; rep < 30; rep++) {
			for (const grade of [1, 2, 3, 4] as const) {
				const nodeId = `full_${idx}`;
				const delay = ([1, 3, 10, 25] as const)[idx % 4]!;
				const at = T0 + idx++ * 40 * DAY;
				const card = model4.next(createEmptyCard(new Date(at)), new Date(at), grade).card;
				const p = model4.get_retrievability(card, new Date(at + delay * DAY), false);
				const correct = (((rep * 41) % 100) + 0.5) / 100 < p;
				fullEvents.push({ nodeId, at, grade, chatId: "full", concludeCallId: `a_${idx}` });
				fullEvents.push({
					nodeId,
					at: at + delay * DAY,
					grade: correct ? 3 : 1,
					correct,
					chatId: "full",
					concludeCallId: `b_${idx}`,
				});
			}
		}
		assert.equal(fullEvents.length, 240);
		const direct4 = optimizeFsrs(fullEvents);
		const delegated4 = optimizeEarlyFsrs(fullEvents);
		assert.equal(delegated4.mode, "personal-4param");
		assert.deepEqual(delegated4.weights, direct4.weights);
	});
});
