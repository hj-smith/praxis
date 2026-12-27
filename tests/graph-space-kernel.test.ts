import assert from "node:assert/strict";
import { test } from "node:test";
import { loadBrainAnatomy } from "../src/core/graph-brain-anatomy.ts";
import { BRAIN_FIBER_STEPS, brainWave, buildBrainCoverage } from "../src/core/graph-brain-kernel.ts";
import { countReachable, buildSpaceGeometry, buildSpaceTerrain, computeGraphSpaceLineage, sampleSpaceTerrain, terrainExtent, type SpaceInput } from "../src/core/graph-space-kernel.ts";

const createdAt = "2026-12-01T00:00:00.000Z";
const anatomy = await loadBrainAnatomy();
test("brain motion mesh uses original vertices and covers both hemispheres and the stem", () => {
	const { previewIndexes, indexes, parts, positions } = anatomy.mesh;
	assert.ok(previewIndexes.length > 0 && previewIndexes.length < indexes.length / 8);
	assert.equal(previewIndexes.length % 3, 0);
	const seen = new Set<number>();
	for (const i of previewIndexes) {
		assert.ok(i < positions.length / 3);
		seen.add(parts[i]!);
	}
	assert.deepEqual(seen, new Set([-1, 1, 2]));
});
const input: SpaceInput = {
	nodes: [
		{ id: "a", name: "甲", createdAt, point: { x: -2, y: 0 }, plate: "p1" },
		{ id: "b", name: "乙", createdAt, point: { x: 0, y: -2 }, plate: "p1" },
		{ id: "c", name: "丙", createdAt, point: { x: 2, y: 0 }, plate: "p2" },
		{ id: "d", name: "丁", createdAt, point: { x: 3, y: 1 }, plate: "p2" },
		{ id: "e", name: "戊", createdAt, point: { x: 1, y: 2 }, plate: "p2" },
	],
	chains: [
		{ id: "arg_abc", premises: ["a", "b"], conclusion: "c", point: { x: 0.5, y: -1 } },
		{ id: "arg_cd", premises: ["c"], conclusion: "d" },
		{ id: "arg_ce", premises: ["c"], conclusion: "e" },
		{ id: "arg_de", premises: ["d"], conclusion: "e" },
	],
	regions: [
		{ id: "p1", name: "北", members: ["a", "b"], kind: "plate" },
		{ id: "p2", name: "南", members: ["c", "d", "e"], kind: "plate" },
		{ id: "c_main", name: "物理化学", members: ["a", "b", "c"], kind: "continent" },
		{ id: "c_sub", name: "材料力学", members: ["d", "e"], kind: "continent" },
	],
	bridges: [{ id: "bridge_b_e", from: "b", to: "e" }],
};

test("one positioned proposition retains its ID, depth and distinct downstream influence in every shape", () => {
	const graph = buildSpaceGeometry(input, anatomy);
	assert.deepEqual([...graph.levels.subarray(0, 5)], [0, 0, 1, 2, 3]);
	assert.deepEqual([...graph.importance], [3, 3, 2, 1, 0]);
	const index = graph.ids.indexOf("arg_abc");
	assert.deepEqual(graph.edges.filter(({ id }) => id === "arg_abc").map(({ from, to }) => [from, to]), [[0, index], [1, index], [index, 2]]);
	assert.equal(graph.positions[index * 3], 0);
	assert.equal(graph.edges.filter(({ kind }) => kind === "bridge").length, 1);
	assert.equal(graph.labels.filter(({ kind }) => kind === "node").length, 5);
});

test("a historical ridge rises only once the recorded predecessors and conclusion are present", () => {
	const geometry = buildSpaceGeometry(input, anatomy);
	const count = input.nodes.length;
	const learning = new Float32Array(count), due = new Float32Array(count);
	const before = buildSpaceTerrain({ geometry, active: ["a", "b", "c"], chains: [], learning, due });
	const after = buildSpaceTerrain({ geometry, active: ["a", "b", "c"], chains: input.chains.slice(0, 1), learning, due });
	const x = geometry.positions[6]!, z = geometry.positions[8]!;
	const width = terrainExtent(geometry.width), depth = terrainExtent(geometry.depth);
	assert.equal(sampleSpaceTerrain(before, width, depth, x, z), 0);
	assert.ok(sampleSpaceTerrain(after, width, depth, x, z) > 0);
	assert.equal(geometry.ridges.length / (169 * 6), 38);
});

test("ridge color follows active learning, due evidence and secondary continent membership", () => {
	const geometry = buildSpaceGeometry(input, anatomy);
	const learning = Float32Array.of(0, 0, 0.7, 0, 0), due = Float32Array.of(0, 0, 1, 0, 0);
	const active = ["a", "b", "c", "d", "e"];
	const field = buildSpaceTerrain({ geometry, active, chains: input.chains, learning, due });
	let green = 0, amber = 0, secondary = 0;
	for (let i = 0; i < field.length; i += 4) {
		green = Math.max(green, field[i + 1]!);
		amber = Math.max(amber, field[i + 2]!);
		secondary = Math.max(secondary, field[i + 3]!);
	}
	assert.ok(green > 0.65 && amber > 0.95 && secondary > 0.50);
	const early = buildSpaceTerrain({ geometry, active: ["a", "b"], chains: [], learning, due });
	assert.ok(early.every((value) => value === 0));
});


test("cortex keeps the shared IDs, reserves an independent right lobe by continent size and joins halves through the center", () => {
	const layout = buildSpaceGeometry(input, anatomy);
	const { brain, edges, ids } = layout;
	assert.deepEqual(ids.slice(0, 5), input.nodes.map(({ id }) => id));
	assert.equal(brain.sides.slice(0, 5).filter((side) => side === 1).length, 3);
	assert.deepEqual([...brain.sides.slice(3, 5)], [1, 1]);
	assert.deepEqual([...brain.domains], [0, 0, 0, 1, 1]);
	assert.deepEqual([...layout.domains], [0, 0, 0, 1, 1]);
	assert.ok(brain.positions.every(Number.isFinite));
	const edge = edges.findIndex(({ kind }) => kind === "bridge");
	const { from, to } = edges[edge]!;
	const start = edge * (BRAIN_FIBER_STEPS + 1) * 3, end = start + BRAIN_FIBER_STEPS * 3;
	assert.deepEqual(brain.fibers.slice(start, start + 3), brain.positions.slice(from * 3, from * 3 + 3));
	assert.deepEqual(brain.fibers.slice(end, end + 3), brain.positions.slice(to * 3, to * 3 + 3));
	assert.ok(Math.abs(brain.fibers[start + Math.floor(BRAIN_FIBER_STEPS / 2) * 3]!) < 11);
});

test("computeGraphSpaceLineage includes upstream, downstream and co-premises on arg_ junctions", () => {
	const cone = computeGraphSpaceLineage("a", [
		{ from: "a", to: "arg_abc" },
		{ from: "b", to: "arg_abc" },
		{ from: "arg_abc", to: "c" },
		{ from: "c", to: "d" },
	]);
	assert.deepEqual([...cone].sort(), ["a", "arg_abc", "b", "c", "d"]);
});

test("only graded cortex coverage thickens and recorded review waves follow real premises", () => {
	const { brain, edges } = buildSpaceGeometry(input, anatomy);
	const before = buildBrainCoverage(brain, Uint8Array.of(1, 0, 0, 0, 0));
	const after = buildBrainCoverage(brain, Uint8Array.of(1, 1, 1, 1, 1));
	assert.ok(before.some((value) => value > 0));
	assert.ok(after.every((value, i) => value >= before[i]!));
	assert.ok(after.filter(Boolean).length > before.filter(Boolean).length);
	const available = new Set(input.chains.map(({ id }) => id));
	const review = brainWave(edges, new Set([2]), available, true, 8);
	assert.deepEqual([...review.values()].sort(), [0, 1, 1]);
	assert.ok([...review.keys()].every((i) => edges[i]!.id === "arg_abc"));
	assert.equal(brainWave(edges, new Set(), available, false, 8).size, 0);
});

test("reachability counts distinct descendants across cycles and bitset blocks", () => {
	const edges = Array.from({ length: 2050 }, (_, i) => new Set(i < 2049 ? [i + 1] : []));
	edges[0]!.add(0).add(1024);
	edges[1024]!.add(1023).add(2049);
	const counts = countReachable(edges);
	assert.equal(counts[0], 2049);
	assert.equal(counts[1023], 1026);
	assert.equal(counts[1024], 1026);
	assert.equal(counts[2049], 0);
});
