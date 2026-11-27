import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptyCard, default_w, fsrs, generatorParameters, type Card } from "ts-fsrs";
import { optimizeFsrs } from "../src/core/fsrs-optimize.ts";
import type { ReviewEvent, ReviewGrade } from "../src/core/review.ts";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2020, 0, 1);

function event(nodeId: string, at: number, grade: ReviewGrade, details: Partial<ReviewEvent> = {}): ReviewEvent {
	return { nodeId, at, grade, chatId: "fit-test", concludeCallId: `${nodeId}-${at}`, ...details };
}

function scheduler(weights: readonly number[]) {
	return fsrs(generatorParameters({ w: weights, enable_fuzz: false, enable_short_term: false }));
}

/** Independent cards isolate the four initial-stability parameters. Uniform quantiles
 * give reproducible Bernoulli outcomes without a random success/failure test result. */
function synthetic(weights: readonly number[]): ReviewEvent[] {
	const model = scheduler(weights);
	const events: ReviewEvent[] = [];
	let pair = 0;
	for (let repeat = 0; repeat < 100; repeat++) {
		for (const grade of [1, 2, 3, 4] as const) {
			for (const delay of [1, 3, 10, 30, 80]) {
				const nodeId = `synthetic-${pair}`;
				const at = START + pair++ * 120 * DAY;
				const initialized = model.next(createEmptyCard(new Date(at)), new Date(at), grade).card;
				const probability = model.get_retrievability(initialized, new Date(at + delay * DAY), false);
				const quantile = ((repeat * 73) % 100 + 0.5) / 100;
				const correct = quantile < probability;
				events.push(event(nodeId, at, grade));
				events.push(event(nodeId, at + delay * DAY, correct ? 3 : 1, { correct }));
			}
		}
	}
	return events;
}

function shiftedValidation(validationCorrect: boolean): ReviewEvent[] {
	return Array.from({ length: 125 }, (_, index) => {
		const at = START + index * 20 * DAY;
		const correct = index >= 100 && validationCorrect;
		return [
			event(`shift-${index}`, at, 3),
			event(`shift-${index}`, at + DAY, correct ? 3 : 1, { correct }),
		];
	}).flat();
}

/** Full scheduler oracle, including multiple interleaved node histories. */
function heldOutMetrics(events: readonly ReviewEvent[], weights: readonly number[]) {
	const model = scheduler(weights);
	const cards = new Map<string, Card>();
	const bins = Array.from({ length: 10 }, () => ({ count: 0, predicted: 0, observed: 0 }));
	const ordered = events.toSorted((a, b) => a.at - b.at);
	const split = Math.floor(ordered.length * 0.8);
	let count = 0;
	let loss = 0;
	for (const [index, review] of ordered.entries()) {
		const card = cards.get(review.nodeId);
		if (card !== undefined && index >= split) {
			const probability = model.get_retrievability(card, new Date(review.at), false);
			const recalled = Number(review.correct ?? review.grade > 1);
			const p = Math.max(1e-9, Math.min(1 - 1e-9, probability));
			loss -= recalled * Math.log(p) + (1 - recalled) * Math.log1p(-p);
			const bin = bins[Math.min(9, Math.floor(probability * 10))]!;
			bin.count++;
			bin.predicted += probability;
			bin.observed += recalled;
			count++;
		}
		cards.set(review.nodeId, model.next(card ?? createEmptyCard(new Date(review.at)), new Date(review.at), review.grade).card);
	}
	const sum = bins.reduce((total, bin) => bin.count === 0 ? total
		: total + (bin.predicted - bin.observed) ** 2 / bin.count, 0);
	return { logLoss: count === 0 ? 0 : loss / count, rmse: count === 0 ? 0 : Math.sqrt(sum / count) };
}

describe("optimizeFsrs", () => {
	it("recovers known initial stabilities from synthetic review history", (t) => {
		const truth = [...default_w];
		truth.splice(0, 4, 0.6, 2.4, 7, 18);
		const events = synthetic(truth);
		const original = structuredClone(events);
		const current = [...default_w];
		const result = optimizeFsrs(events, current);
		t.diagnostic(JSON.stringify({ truth: truth.slice(0, 4), fitted: result.weights.slice(0, 4), ...result }));
		assert.equal(result.reason, "improved");
		assert.equal(result.adopted, true);
		assert.equal(result.sampleCount, 4000);
		assert.equal(result.trainingCount, 3200);
		assert.equal(result.validationCount, 800);
		assert.ok(result.after.logLoss < result.before.logLoss);
		assert.ok(result.after.rmse < result.before.rmse);
		for (let index = 0; index < 4; index++) {
			assert.ok(Math.abs(result.weights[index]! / truth[index]! - 1) < 0.2,
				`w${index}: expected ${truth[index]}, fitted ${result.weights[index]}`);
		}
		assert.deepEqual(result.weights.slice(4), default_w.slice(4));
		assert.deepEqual(current, default_w);
		assert.deepEqual(events, original);
	});

	it("does not fit fewer than 200 eligible events and returns current weights", () => {
		const events = shiftedValidation(false).slice(0, 199);
		const current = [...default_w];
		current[0] = 0.9;
		const result = optimizeFsrs(events, current);
		assert.equal(result.sampleCount, 199);
		assert.equal(result.trainingCount, 159);
		assert.equal(result.validationCount, 40);
		assert.equal(result.reason, "insufficient");
		assert.equal(result.adopted, false);
		assert.deepEqual(result.weights, current);
		assert.notEqual(result.weights, current);
		assert.deepEqual(result.before, result.after);
	});

	it("starts fitting at exactly 200 events", () => {
		const result = optimizeFsrs(shiftedValidation(false).slice(0, 200));
		assert.equal(result.sampleCount, 200);
		assert.equal(result.trainingCount, 160);
		assert.equal(result.validationCount, 40);
		assert.equal(result.reason, "improved");
		assert.ok(result.weights[2]! >= 0.1 && result.weights[2]! <= 100);
	});

	it("rejects a candidate when later validation outcomes get worse", (t) => {
		const result = optimizeFsrs(shiftedValidation(true));
		t.diagnostic(JSON.stringify(result));
		assert.equal(result.reason, "not-improved");
		assert.equal(result.adopted, false);
		assert.ok(result.after.logLoss > result.before.logLoss);
		assert.deepEqual(result.weights, default_w);
	});

	it("never uses validation outcomes to choose candidate parameters", () => {
		const accepted = optimizeFsrs(shiftedValidation(false));
		assert.equal(accepted.adopted, true);
		const rejectedEvents = shiftedValidation(true);
		const rejected = optimizeFsrs(rejectedEvents);
		const expected = heldOutMetrics(rejectedEvents, accepted.weights);
		assert.ok(Math.abs(rejected.after.logLoss - expected.logLoss) < 1e-10);
		assert.ok(Math.abs(rejected.after.rmse - expected.rmse) < 1e-10);
	});

	it("excludes structural, careless and execution events before counting, splitting and replaying", () => {
		const included = shiftedValidation(false).slice(0, 199);
		const excluded = included.flatMap((review) => (["structural", "careless", "execution"] as const).map((missClass) =>
			event(review.nodeId, review.at + 1, 1, { missClass })));
		const actual = optimizeFsrs([...included, ...excluded]);
		assert.deepEqual(actual, optimizeFsrs(included));
		assert.equal(actual.reason, "insufficient");
	});

	it("keeps cue, discrimination and unclassified encounters eligible", () => {
		const events = shiftedValidation(false).slice(0, 200).map((review, index) => ({
			...review,
			missClass: (["cue", "discrimination", null] as const)[index % 3],
		}));
		assert.equal(optimizeFsrs(events).sampleCount, 200);
	});

	it("uses explicit correctness even when confidence or hint calibration changed the grade", () => {
		const first = event("calibration", START, 3);
		const at = START + DAY;
		const correct = optimizeFsrs([first, event("calibration", at, 1, { correct: true, confidence: 20 })]);
		const incorrect = optimizeFsrs([first, event("calibration", at, 3, { correct: false, confidence: 95 })]);
		const model = scheduler(default_w);
		const card = model.next(createEmptyCard(new Date(START)), new Date(START), 3).card;
		const probability = model.get_retrievability(card, new Date(at), false);
		assert.ok(Math.abs(correct.before.logLoss + Math.log(probability)) < 1e-10);
		assert.ok(Math.abs(incorrect.before.logLoss + Math.log1p(-probability)) < 1e-10);
		assert.ok(Math.abs(correct.before.rmse - (1 - probability)) < 1e-10);
	});

	it("defaults outcomes to grade > 1 when correctness was not recorded", () => {
		const events = [event("legacy", START, 3), event("legacy", START + DAY, 2)];
		assert.deepEqual(optimizeFsrs(events), optimizeFsrs(events.map((review) => ({
			...review, correct: review.grade > 1,
		}))));
	});

	it("matches scheduler predictions across interleaved histories and sorts without mutating input", () => {
		const events = Array.from({ length: 12 }, (_, index) => event(
			`node-${index % 3}`, START + index * DAY,
			([1, 2, 3, 4] as const)[index % 4]!,
			{ correct: index % 4 !== 0 },
		)).reverse();
		const original = [...events];
		const actual = optimizeFsrs(events);
		const expected = heldOutMetrics(events, default_w);
		assert.ok(Math.abs(actual.before.logLoss - expected.logLoss) < 1e-10);
		assert.ok(Math.abs(actual.before.rmse - expected.rmse) < 1e-10);
		assert.deepEqual(events, original);
	});

	it("replays pre-holdout node states into validation without fitting on held-out answers", () => {
		const events = Array.from({ length: 250 }, (_, index) => event(
			`continuous-${index % 7}`,
			START + index * DAY,
			([1, 2, 3, 4] as const)[index % 4]!,
			{ correct: index % 4 !== 0 },
		));
		const fitted = optimizeFsrs(events);
		const expected = heldOutMetrics(events, default_w);
		assert.equal(fitted.trainingCount, 200);
		assert.equal(fitted.validationCount, 50);
		assert.ok(Math.abs(fitted.before.logLoss - expected.logLoss) < 1e-10);
		assert.ok(Math.abs(fitted.before.rmse - expected.rmse) < 1e-10);
		// Validation answers change, but the trained candidate must stay identical.
		const changed = events.map((review, index) => index < 200 ? review : { ...review, correct: !review.correct });
		const changedFit = optimizeFsrs(changed);
		const candidate = fitted.adopted ? fitted.weights : changedFit.weights;
		assert.ok(fitted.adopted || changedFit.adopted, "one validation series accepts the trained candidate");
		for (const [series, result] of [[events, fitted], [changed, changedFit]] as const) {
			const candidateMetrics = heldOutMetrics(series, candidate);
			assert.ok(Math.abs(result.after.logLoss - candidateMetrics.logLoss) < 1e-10);
			assert.ok(Math.abs(result.after.rmse - candidateMetrics.rmse) < 1e-10);
		}
	});

	it("derives initial stability evidence only from a node's second-event prediction", () => {
		const events = Array.from({ length: 200 }, (_, index) => event(`first-${index}`, START + index, 2));
		events.push(event("first-0", START + 5 * DAY, 1, { correct: true }));
		const result = optimizeFsrs(events);
		const model = scheduler(default_w);
		const initialized = model.next(createEmptyCard(new Date(START)), new Date(START), 2).card;
		const probability = model.get_retrievability(initialized, new Date(START + 5 * DAY), false);
		assert.ok(Math.abs(result.before.logLoss + Math.log(probability)) < 1e-10);
		assert.ok(Math.abs(result.before.rmse - (1 - probability)) < 1e-10);
		assert.equal(result.adopted, false);
		assert.deepEqual(result.weights, default_w);
	});

	it("uses binned calibration error rather than per-answer squared error", () => {
		const events = [
			event("a", START, 3), event("b", START, 3),
			event("a", START + DAY, 3), event("b", START + DAY, 1),
		];
		// With six events the final two are held out in the 80/20 split.
		events.splice(2, 0, event("initializer", START, 2), event("initializer-2", START, 2));
		const result = optimizeFsrs(events);
		const model = scheduler(default_w);
		const card = model.next(createEmptyCard(new Date(START)), new Date(START), 3).card;
		const probability = model.get_retrievability(card, new Date(START + DAY), false);
		assert.equal(result.validationCount, 2);
		assert.ok(Math.abs(result.before.rmse - Math.abs(probability - 0.5)) < 1e-10);
	});

	it("returns no fit and zero metrics when nodes have no prior memory evidence", () => {
		assert.deepEqual(optimizeFsrs([]).before, { logLoss: 0, rmse: 0 });
		const result = optimizeFsrs(Array.from({ length: 200 }, (_, index) => event(`new-${index}`, START + index, 3)));
		assert.equal(result.adopted, false);
		assert.equal(result.reason, "not-improved");
		assert.deepEqual(result.before, { logLoss: 0, rmse: 0 });
		assert.deepEqual(result.after, result.before);
	});
});
