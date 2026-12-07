import assert from "node:assert/strict";
import { test } from "node:test";
import { showGraphOverview, summarizeGraphRegions } from "../components/graph-canvas.ts";
import { memoryWeaknessSampler, tintMemoryWeakness } from "../components/graph-terrain.worker.ts";
import { GraphWebGL } from "../components/graph-webgl.ts";
import { computeElevations, createTerrainSampler, paintTerrainGrid, sampleTerrainGrid } from "../src/core/graph-terrain.ts";

test("overview groups visible propositions once and preserves mastery, due count, and bounds", () => {
	const nodes = [
		{ id: "a", label: "", x: -4, y: 2, source: { id: "book", label: "Book" } },
		{ id: "b", label: "", x: 7, y: -5, source: { id: "book", label: "Book" } },
		{ id: "c", label: "", x: 0, y: 0 },
		{ id: "hidden", label: "", x: 30, y: 30 },
		{ id: "arg_joint", label: "", x: 4, y: 4 },
	];
	const lit = { stage: "lit", brightness: 0.9, dueRing: true, masteredGold: false, struggling: false, mastery: 0.9 } as const;
	const states = new Map([["a", lit], ["b", { ...lit, brightness: 0.5, dueRing: false, mastery: 0.5 }]]);
	const regions = summarizeGraphRegions(nodes, [{ id: "topic", label: "Topic", members: ["a", "c", "hidden"] }],
		states, new Set(["a", "b", "c", "arg_joint"]), "Other");
	assert.deepEqual(regions, [
		{ id: "source:book", label: "Book", count: 2, due: 1, mastery: 0.7, bounds: { minX: -4, minY: -5, maxX: 7, maxY: 2 } },
		{ id: "topic:topic", label: "Topic", count: 1, due: 0, mastery: 0, bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 } },
	]);
});

test("semantic zoom observes viewport density, hysteresis, and explicit overrides", () => {
	assert.equal(showGraphOverview("auto", 525, 1440, 900, 1, false), true);
	assert.equal(showGraphOverview("auto", 525, 2400, 1400, 1, false), false);
	assert.equal(showGraphOverview("auto", 525, 390, 844, 1.99, false), false);
	assert.equal(showGraphOverview("auto", 525, 390, 844, 1.99, true), true);
	assert.equal(showGraphOverview("auto", 525, 390, 844, 2.2, true), false);
	assert.equal(showGraphOverview("regions", 1, 390, 844, 4, false), true);
	assert.equal(showGraphOverview("nodes", 50_000, 390, 844, 1, true), false);
});

test("memory tint follows recall, overdue state and struggle while keeping elevation contours", () => {
	const height = createTerrainSampler(new Float64Array([0, 0, 0, 10, 10, 1]));
	const weakness = memoryWeaknessSampler(new Float64Array([0, 0, 1, 0, 0, 10, 10, 0, 1, 1, 4, 4, 1, 1, 0]));
	assert.equal(weakness.sample(0, 0), 0);
	assert.equal(weakness.sample(4, 4), 0.30);
	assert.equal(weakness.sample(10, 10), 1);
	const grid = { minX: 0, minY: 0, maxX: 10, maxY: 10, step: 2, pixelsPerCell: 4 };
	const patch = paintTerrainGrid(sampleTerrainGrid(height, grid), grid, height.bounds, false);
	const original = patch.pixels.slice();
	const contours = patch.contourLines.slice();
	assert.ok(contours.length);
	tintMemoryWeakness(patch, sampleTerrainGrid(weakness, grid), false);
	assert.deepEqual(patch.contourLines, contours);
	assert.equal(patch.pixels.at(-1), original.at(-1));
	assert.ok(patch.pixels.at(-3)! < original.at(-3)!);
});

test("50,000-link inference depth and memory samples finish without recursive chain walks", () => {
	const nodes = Array.from({ length: 50_001 }, (_, i) => ({ id: String(i) }));
	const chains = nodes.slice(1).map(({ id }, i) => ({ premises: [String(i)], conclusion: id }));
	const heights = computeElevations(nodes, chains);
	assert.equal(heights.get("50000")?.level, 50_000);
	const field = new Float64Array(nodes.length * 5);
	for (let i = 0; i < nodes.length; i++) field.set([i, 0, 1 - i / 50_000, 0, 0], i * 5);
	const weakness = memoryWeaknessSampler(field);
	assert.equal(weakness.sample(50_000, 0), 0.55);
	assert.equal(weakness.sample(0, 0), 0);
});

test("WebGL unavailability and context events invalidate the same Canvas fallback", () => {
	class Canvas extends EventTarget {
		getContext() { return null; }
	}
	const canvas = new Canvas();
	let redraws = 0;
	const webgl = new GraphWebGL(canvas as unknown as HTMLCanvasElement, () => redraws++);
	assert.equal(webgl.available, false);
	const lost = new Event("webglcontextlost", { cancelable: true });
	canvas.dispatchEvent(lost);
	assert.equal(lost.defaultPrevented, true);
	assert.equal(webgl.available, false);
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	assert.equal(redraws, 2);
	webgl.destroy();
	canvas.dispatchEvent(new Event("webglcontextrestored"));
	assert.equal(redraws, 2);
});
