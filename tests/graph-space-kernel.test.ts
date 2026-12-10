import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSpaceGeometry, buildSpaceTerrain, sampleSpaceTerrain, terrainExtent, type SpaceInput } from "../src/core/graph-space-kernel.ts";

const createdAt = "2026-12-01T00:00:00.000Z";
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
	],
	bridges: [{ id: "bridge_b_e", from: "b", to: "e" }],
};

test("one positioned proposition retains its ID, depth and distinct downstream influence in every shape", () => {
	const graph = buildSpaceGeometry(input);
	assert.deepEqual([...graph.levels.subarray(0, 5)], [0, 0, 1, 2, 3]);
	assert.deepEqual([...graph.importance], [3, 3, 2, 1, 0]);
	const index = graph.ids.indexOf("arg_abc");
	assert.deepEqual(graph.edges.filter(({ id }) => id === "arg_abc").map(({ from, to }) => [from, to]), [[0, index], [1, index], [index, 2]]);
	assert.equal(graph.positions[index * 3], 0);
	assert.equal(graph.edges.filter(({ kind }) => kind === "bridge").length, 1);
	assert.equal(graph.labels.filter(({ kind }) => kind === "node").length, 5);
});

test("a historical ridge rises only once the recorded predecessors and conclusion are present", () => {
	const geometry = buildSpaceGeometry(input);
	const count = input.nodes.length;
	const learning = new Float32Array(count), weakness = new Float32Array(count), fog = new Float32Array(count);
	const before = buildSpaceTerrain({ geometry, active: ["a", "b", "c"], chains: [], learning, weakness, fog });
	const after = buildSpaceTerrain({ geometry, active: ["a", "b", "c"], chains: input.chains.slice(0, 1), learning, weakness, fog });
	const x = geometry.positions[6]!, z = geometry.positions[8]!;
	const width = terrainExtent(geometry.width), depth = terrainExtent(geometry.depth);
	assert.equal(sampleSpaceTerrain(before, width, depth, x, z), 0);
	assert.ok(sampleSpaceTerrain(after, width, depth, x, z) > 0);
	assert.equal(geometry.ridges.length / (169 * 6), 38);
});
