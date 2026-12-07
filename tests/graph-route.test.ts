import assert from "node:assert/strict";
import test from "node:test";
import { computeConclusionMap, computeGraphNextSteps, computeGraphRoute } from "../src/core/graph-route.ts";
import type { NodeLearnState } from "../src/core/graph-terrain.ts";

const nodes = (...ids: string[]) => ids.map((id) => ({ id }));
const chain = (conclusion: string, ...premises: string[]) => ({ id: "arg_" + conclusion, premises, conclusion });
const lit: NodeLearnState = { stage: "lit", brightness: 1, dueRing: false, struggling: false, masteredGold: false, mastery: 1 };
const due = { ...lit, dueRing: true };

test("DFS finishes each branch, shorter first, keeping every joint and shared premise once", () => {
	const graph = nodes("root", "short", "long1", "long2", "joint", "goal");
	const chains = [chain("goal", "long2", "short", "joint"), chain("long2", "long1"), chain("long1", "root"), chain("short", "root")];
	const route = computeGraphRoute("goal", graph, chains, new Map());
	assert.deepEqual(route.full, ["joint", "root", "short", "long1", "long2", "goal"]);
	assert.equal(route.chains.at(-1), chains[0]);
	assert.deepEqual(route.stations, route.full);
});

test("cycles terminate and keep the target last", () => {
	const graph = nodes("a", "b", "c", "goal");
	const chains = [chain("goal", "c"), chain("c", "a"), chain("a", "b"), chain("b", "a")];
	assert.deepEqual(computeGraphRoute("goal", graph, chains, new Map()).full, ["b", "a", "c", "goal"]);
	assert.deepEqual(computeConclusionMap(graph, chains, new Map()).conclusions, [{ id: "goal", count: 4, lit: 0 }]);
	assert.deepEqual(computeGraphRoute("missing", graph, chains, new Map()).full, []);
});

test("verified stable and checked stations are immediately skipped and recoverable", () => {
	const graph = nodes("stable", "due", "struggling", "seen", "goal");
	const chains = [chain("goal", "stable", "due", "struggling", "seen")];
	const states = new Map([["stable", lit], ["due", due], ["struggling", { ...lit, struggling: true }], ["seen", { ...lit, stage: "seen" as const }]]);
	const initial = computeGraphRoute("goal", graph, chains, states);
	const pruned = computeGraphRoute("goal", graph, chains, states, new Set(["seen"]));
	assert.deepEqual(initial.stations, ["due", "struggling", "seen", "goal"]);
	assert.deepEqual(pruned.stations, ["due", "struggling", "goal"]);
	assert.equal(pruned.skippedCount, 2);
	assert.deepEqual(pruned.full, initial.full);
	assert.deepEqual(computeGraphRoute("goal", graph, chains, states).stations, initial.stations);
});

test("source maps rank leaves by unique stations, diversify highlights, and group isolated ideas", () => {
	const graph = nodes("a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "alone", "partial");
	const chains = [
		chain("d", "a", "b", "c"), chain("e", "a", "b", "c"), chain("g", "f"), chain("h", "f", "g", "i"),
		chain("j", "a", "b"), chain("partial", "missing", "a"),
	];
	const map = computeConclusionMap(graph, chains, new Map([["f", lit], ["a", due]]));
	assert.deepEqual(map.conclusions.map(({ id }) => id), ["d", "e", "h", "j"]);
	assert.deepEqual(map.conclusions[0], { id: "d", count: 4, lit: 1 });
	assert.deepEqual(map.featured, ["d", "h", "e", "j"]);
	assert.deepEqual(map.isolated, ["alone", "partial"]);
});

test("next steps follow route, due ancestor coverage, earliest due, source frontier and general frontier", () => {
	const graph = nodes("first", "d1", "d2", "d3", "base", "target", "route");
	const chains = [chain("d3", "d2"), chain("target", "base")];
	const states = new Map([["d1", due], ["d2", due], ["d3", due]]);
	const memories = new Map([["d1", { due: "2026-11-03" }], ["d2", { due: "2026-11-02" }], ["d3", { due: "2026-11-04" }]]);
	const input = { nodes: graph, chains, states, memories, recentSource: { name: "资料", ids: new Set(["base", "target"]) } };
	const steps = computeGraphNextSteps({ ...input, nextStation: "route" });
	assert.deepEqual(steps.slice(0, 6), [
		{ id: "route", reason: "route" },
		{ id: "d3", reason: "review", covered: 1 },
		{ id: "d2", reason: "review", covered: 0 },
		{ id: "d1", reason: "review", covered: 0 },
		{ id: "base", reason: "source", source: "资料" },
		{ id: "first", reason: "frontier" },
	]);
	assert.equal(computeGraphNextSteps(input)[0]?.id, "d3");
	assert.equal(computeGraphNextSteps({ ...input, states: new Map() })[0]?.id, "base");
	assert.equal(computeGraphNextSteps({ ...input, states: new Map(), recentSource: undefined })[0]?.id, "first");
	assert.equal(computeGraphNextSteps({ ...input, states: new Map(), known: new Set(["base"]) })[0]?.id, "target");
	assert.equal(steps.length, new Set(steps.map(({ id }) => id)).size);
});

test("5,000 ideas with long shared ancestry meet the 50 ms budget", () => {
	const graph = Array.from({ length: 5000 }, (_, i) => ({ id: String(i) }));
	const chains = graph.slice(1).map(({ id }, i) => chain(id, String(Math.min(i, 2499))));
	const states = new Map(graph.slice(2000, 2500).map(({ id }) => [id, due]));
	const recentSource = { name: "资料", ids: new Set(graph.map(({ id }) => id)) };
	const cases = {
		route: () => computeGraphRoute("4999", graph, chains, states).full.length,
		conclusionMap: () => computeConclusionMap(graph, chains, states).conclusions.length,
		nextSteps: () => computeGraphNextSteps({ nodes: graph, chains, states, recentSource }).length,
	};
	for (const [name, run] of Object.entries(cases)) {
		run();
		const start = performance.now();
		assert.ok(run() > 0);
		const elapsed = performance.now() - start;
		console.log(`5000 ${name}: ${elapsed.toFixed(2)} ms`);
		assert.ok(elapsed < 50, `${name}: ${elapsed.toFixed(2)} ms`);
	}
});
