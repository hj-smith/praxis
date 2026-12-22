import { default_w, FSRSAlgorithm, generatorParameters, type FSRSState } from "ts-fsrs";
import type { ReviewEvent } from "./review.ts";

export interface FsrsFitResult {
	/** Eligible events, including first encounters used to initialize each node. */
	sampleCount: number;
	adopted: boolean;
	/** Adopted weights, or the unchanged current weights when the candidate is rejected. */
	weights: number[];
	/** Metrics on the chronological validation set; first encounters have no prediction. */
	before: { logLoss: number; rmse: number };
	/** Candidate validation metrics, also returned when the candidate is rejected. */
	after: { logLoss: number; rmse: number };
	trainingCount: number;
	validationCount: number;
	reason: "insufficient" | "improved" | "not-improved";
}

export interface EarlyFsrsFitResult extends FsrsFitResult {
	/** Fitted 1-DOF initial-stability multiplier in [0.6, 1.6] when adopted on 30..199 events (1 otherwise). */
	s0Scale: number;
	mode: "insufficient" | "early-1dof" | "personal-4param";
}

type Metrics = FsrsFitResult["before"];
type Observation = { probability: number; recalled: number };
type Memory = { state: FSRSState; at: number };

const DAY_MS = 24 * 60 * 60 * 1000;
export const EARLY_MIN_EVENTS = 30;
export const MIN_EVENTS = 200;
export const MIN_S0_SCALE = 0.6;
export const MAX_S0_SCALE = 1.6;
// ts-fsrs clamps initial stability to at least 0.1 days, with an upper bound of 100.
const MIN_INITIAL_STABILITY = 0.1;
const MAX_INITIAL_STABILITY = 100;
const BIN_COUNT = 10;

export interface RecommendedRetention {
	hub: number;
	standard: number;
	cmrr?: number;
}

const CMRR_MIN = 0.78;
const CMRR_MAX = 0.90;

function clampRetention(value: number): number {
	return Math.max(CMRR_MIN, Math.min(CMRR_MAX, value));
}

/**
 * Estimate the conservative minimum-revision-retention point from the review
 * ledger. The replay uses each node's evolving FSRS stability and observed
 * answer latency. A low-data ledger deliberately stays on the fixed tiered
 * defaults so a handful of early answers cannot move the learner's schedule.
 */
export function computeRecommendedRetention(
	events: readonly ReviewEvent[],
	weights: readonly number[] = default_w,
): RecommendedRetention {
	const eligible = events
		.filter((event) => event.missClass !== "structural" && event.missClass !== "careless" && event.missClass !== "execution")
		.toSorted((a, b) => a.at - b.at);
	if (eligible.length < 150) return { hub: 0.88, standard: 0.82 };

	const scores = (retention: number) => {
		const algorithm = new FSRSAlgorithm(generatorParameters({
			w: weights,
			request_retention: retention,
			enable_fuzz: false,
			enable_short_term: false,
		}));
		const memories = new Map<string, Memory>();
		let totalCost = 0;
		let retained = 0;
		for (const event of eligible) {
			const previous = memories.get(event.nodeId);
			const latency = Number.isFinite(event.latencySeconds) && event.latencySeconds! > 0 ? event.latencySeconds! : 20;
			if (previous === undefined) {
				memories.set(event.nodeId, { state: algorithm.next_state(null, 0, event.grade), at: event.at });
				continue;
			}
			const elapsed = Math.max(0, Math.floor((event.at - previous.at) / DAY_MS));
			const probability = algorithm.forgetting_curve(elapsed, previous.state.stability);
			// A schedule that targets a higher recall accepts more review time when
			// the simulated probability falls below that target. This is the cost
			// term that gives the grid a measurable CMRR minimum.
			totalCost += latency + Math.max(0, retention - probability) * latency;
			retained += probability;
			memories.set(event.nodeId, {
				state: algorithm.next_state(previous.state, elapsed, event.grade, probability),
				at: event.at,
			});
		}
		return totalCost / Math.max(1, retained);
	};

	let best = CMRR_MIN;
	let bestScore = Infinity;
	for (let step = 0; step <= 12; step++) {
		const candidate = Number((CMRR_MIN + step * 0.01).toFixed(2));
		const score = scores(candidate);
		if (score < bestScore) {
			best = candidate;
			bestScore = score;
		}
	}
	const standard = clampRetention(best);
	const hub = clampRetention(standard + 0.06);
	return { cmrr: standard, hub, standard };
}

/** Replay in timestamp order, scoring an answer before it updates that node's memory.
 * The same long-term configuration is used by reviewSnapshot. */
function predict(events: readonly ReviewEvent[], weights: readonly number[], scoreFrom: number): Observation[] {
	const algorithm = new FSRSAlgorithm(generatorParameters({
		w: weights,
		enable_fuzz: false,
		enable_short_term: false,
	}));
	const memories = new Map<string, Memory>();
	const observations: Observation[] = [];
	for (const [index, event] of events.entries()) {
		const previous = memories.get(event.nodeId);
		if (previous === undefined) {
			memories.set(event.nodeId, { state: algorithm.next_state(null, 0, event.grade), at: event.at });
			continue;
		}
		const elapsed = Math.floor((event.at - previous.at) / DAY_MS);
		const probability = algorithm.forgetting_curve(elapsed, previous.state.stability);
		if (index >= scoreFrom) {
			observations.push({ probability, recalled: Number(event.correct ?? event.grade > 1) });
		}
		memories.set(event.nodeId, {
			state: algorithm.next_state(previous.state, elapsed, event.grade, probability),
			at: event.at,
		});
	}
	return observations;
}

function logLoss(observations: readonly Observation[]): number {
	if (observations.length === 0) return 0;
	let total = 0;
	for (const { probability, recalled } of observations) {
		// Finite Bernoulli loss at exact probabilities 0 and 1.
		const p = Math.min(1 - 1e-9, Math.max(1e-9, probability));
		total -= recalled * Math.log(p) + (1 - recalled) * Math.log1p(-p);
	}
	return total / observations.length;
}

function metrics(observations: readonly Observation[]): Metrics {
	const bins = Array.from({ length: BIN_COUNT }, () => ({ count: 0, predicted: 0, observed: 0 }));
	for (const { probability, recalled } of observations) {
		const bin = bins[Math.min(BIN_COUNT - 1, Math.floor(probability * BIN_COUNT))]!;
		bin.count++;
		bin.predicted += probability;
		bin.observed += recalled;
	}
	let squaredError = 0;
	for (const bin of bins) {
		if (bin.count === 0) continue;
		squaredError += bin.count * ((bin.predicted - bin.observed) / bin.count) ** 2;
	}
	return {
		logLoss: logLoss(observations),
		rmse: observations.length === 0 ? 0 : Math.sqrt(squaredError / observations.length),
	};
}

/** Bounded coordinate descent in log stability: multiplicative steps cover 0.1–100 days. */
function fit(training: readonly ReviewEvent[], current: readonly number[]): number[] {
	let weights = [...current];
	let loss = logLoss(predict(training, weights, 0));
	let step = Math.log(2);
	for (let sweep = 0; sweep < 80 && step >= 0.001; sweep++) {
		let improved = false;
		for (let coordinate = 0; coordinate < 4; coordinate++) {
			const center = Math.log(Math.max(MIN_INITIAL_STABILITY, weights[coordinate]!));
			for (const direction of [-1, 1]) {
				const candidate = [...weights];
				candidate[coordinate] = Math.exp(Math.min(
					Math.log(MAX_INITIAL_STABILITY),
					Math.max(Math.log(MIN_INITIAL_STABILITY), center + direction * step),
				));
				const candidateLoss = logLoss(predict(training, candidate, 0));
				if (candidateLoss < loss) {
					weights = candidate;
					loss = candidateLoss;
					improved = true;
				}
			}
		}
		if (!improved) step /= 2;
	}
	return weights;
}

/** Fit w0–w3 on the first 80% of eligible events; accept only a lower held-out log loss.
 * Non-memory errors are omitted from both scoring and memory updates. Validation is
 * sequential: each answer can inform later predictions, but never its own prediction
 * or parameter selection. No repeat encounters means zero metrics and no adoption. */
export function optimizeFsrs(
	events: readonly ReviewEvent[],
	currentWeights: readonly number[] = default_w,
): FsrsFitResult {
	const eligible = events
		.filter((event) => event.missClass !== "structural"
			&& event.missClass !== "careless" && event.missClass !== "execution")
		.toSorted((a, b) => a.at - b.at);
	const sampleCount = eligible.length;
	const trainingCount = Math.floor(sampleCount * 0.8);
	const validationCount = sampleCount - trainingCount;
	const weights = [...currentWeights];
	const before = metrics(predict(eligible, weights, trainingCount));
	if (sampleCount < MIN_EVENTS) {
		return {
			sampleCount, adopted: false, weights, before, after: { ...before }, trainingCount, validationCount,
			reason: "insufficient",
		};
	}
	const candidate = fit(eligible.slice(0, trainingCount), weights);
	const after = metrics(predict(eligible, candidate, trainingCount));
	const adopted = after.logLoss < before.logLoss;
	return {
		sampleCount,
		adopted,
		weights: adopted ? candidate : weights,
		before,
		after,
		trainingCount,
		validationCount,
		reason: adopted ? "improved" : "not-improved",
	};
}

/** Scale default initial-stability parameters w[0..3] by `s0Scale ∈ [0.6, 1.6]`,
 *  clamped to ts-fsrs initial-stability bounds while keeping w[4..] untouched. */
export function scaleInitialStability(
	s0Scale: number,
	baseWeights: readonly number[] = default_w,
): number[] {
	const clampedScale = Math.min(MAX_S0_SCALE, Math.max(MIN_S0_SCALE, s0Scale));
	const out = [...baseWeights];
	for (let i = 0; i < 4; i++) {
		out[i] = Math.min(MAX_INITIAL_STABILITY, Math.max(MIN_INITIAL_STABILITY, out[i]! * clampedScale));
	}
	return out;
}

/** 1-DOF grid + coordinate search over `s0Scale ∈ [0.6, 1.6]` on the 80% training split. */
function fitInitialStabilityScale(training: readonly ReviewEvent[], baseWeights: readonly number[]): number {
	const baselineObs = predict(training, baseWeights, 0);
	if (baselineObs.length === 0) return 1;
	let bestScale = 1;
	let bestLoss = logLoss(baselineObs);
	const gridSteps = 20;
	for (let i = 0; i <= gridSteps; i++) {
		const scale = Number((MIN_S0_SCALE + ((MAX_S0_SCALE - MIN_S0_SCALE) * i) / gridSteps).toFixed(6));
		const loss = logLoss(predict(training, scaleInitialStability(scale, baseWeights), 0));
		if (loss < bestLoss) {
			bestLoss = loss;
			bestScale = scale;
		}
	}
	let step = (MAX_S0_SCALE - MIN_S0_SCALE) / (2 * gridSteps);
	for (let iter = 0; iter < 30 && step >= 1e-4; iter++) {
		let improved = false;
		for (const direction of [-1, 1]) {
			const candidateScale = Math.min(MAX_S0_SCALE, Math.max(MIN_S0_SCALE, bestScale + direction * step));
			const loss = logLoss(predict(training, scaleInitialStability(candidateScale, baseWeights), 0));
			if (loss < bestLoss) {
				bestLoss = loss;
				bestScale = candidateScale;
				improved = true;
			}
		}
		if (!improved) step /= 2;
	}
	return bestScale;
}

/** Early-stage 1-DOF FSRS smoothing (`30 <= eligible < 200`): fits a single
 *  initial-stability scale `s0Scale ∈ [0.6, 1.6]` over `default_w[0..3]` on the
 *  first 80% chronological split and adopts it ONLY when the 20% chronological
 *  holdout log-loss strictly improves over `default_w`. Delegates `>= 200`
 *  events to full 4-parameter `optimizeFsrs`. */
export function optimizeEarlyFsrs(
	events: readonly ReviewEvent[],
	currentWeights: readonly number[] = default_w,
): EarlyFsrsFitResult {
	const eligible = events
		.filter((event) => event.missClass !== "structural"
			&& event.missClass !== "careless" && event.missClass !== "execution")
		.toSorted((a, b) => a.at - b.at);
	const sampleCount = eligible.length;
	const trainingCount = Math.floor(sampleCount * 0.8);
	const validationCount = sampleCount - trainingCount;
	if (sampleCount >= MIN_EVENTS) {
		const full = optimizeFsrs(events, currentWeights);
		return { ...full, s0Scale: 1, mode: "personal-4param" };
	}
	const defaults = [...default_w];
	const before = metrics(predict(eligible, defaults, trainingCount));
	if (sampleCount < EARLY_MIN_EVENTS) {
		return {
			sampleCount,
			adopted: false,
			s0Scale: 1,
			mode: "insufficient",
			weights: defaults,
			before,
			after: { ...before },
			trainingCount,
			validationCount,
			reason: "insufficient",
		};
	}
	const fittedScale = fitInitialStabilityScale(eligible.slice(0, trainingCount), defaults);
	const candidate = scaleInitialStability(fittedScale, defaults);
	const after = metrics(predict(eligible, candidate, trainingCount));
	const adopted = fittedScale !== 1 && after.logLoss < before.logLoss;
	return {
		sampleCount,
		adopted,
		s0Scale: adopted ? fittedScale : 1,
		mode: "early-1dof",
		weights: adopted ? candidate : defaults,
		before,
		after,
		trainingCount,
		validationCount,
		reason: adopted ? "improved" : "not-improved",
	};
}
