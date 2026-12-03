import assert from "node:assert/strict";
import { it } from "node:test";
import { GRAPH_LABEL_BUDGET, placeGraphLabels } from "../src/core/graph-labels.ts";
import { graphBoxIndex, graphPointIndex, graphSegmentBox } from "../src/core/graph-spatial.ts";
import { incrementalLayout } from "../src/core/layout.ts";

it("keeps every saved coordinate fixed and places new points beside their neighbors", () => {
	const nodes = ["saved", "near", "far", "orphan", "origin"].map((id) => ({ id }));
	const known = new Map([["saved", { x: 600, y: 900 }], ["far", { x: 8000, y: 7000 }], ["origin", { x: 0, y: 0 }]]);
	const edges = [{ from: "saved", to: "near" }];
	const options = { placeMissingOnly: true };
	const next = incrementalLayout(nodes, edges, known, options);
	assert.deepEqual([...known], [...known.keys()].map((key) => [key, next.get(key)]));
	const point = next.get("near")!;
	assert.ok(Math.hypot(point.x - 600, point.y - 900) < 80);
	assert.equal(next.size, nodes.length);
	assert.deepEqual(next, incrementalLayout(nodes, edges, known, options));
});

it("places all vertices of an unsaved long chain and isolated components without a global simulation", () => {
	const nodes = Array.from({ length: 2_001 }, (_, i) => ({ id: String(i) }));
	const edges = nodes.slice(1, -1).map(({ id }, i) => ({ from: String(i), to: id }));
	const result = incrementalLayout(nodes, edges, new Map(), { placeMissingOnly: true });
	assert.equal(result.size, nodes.length);
	assert.ok([...result.values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)));
	assert.notDeepEqual(result.get("0"), result.get("2000"));
});

it("queries a small world box without losing coincident or boundary points", () => {
	const points = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), x: i % 100, y: Math.floor(i / 100) }));
	points.push({ id: "coincident", x: 1, y: 1 });
	const query = graphPointIndex(points);
	const box = { minX: 1, maxX: 2, minY: 0, maxY: 1 };
	const found: string[] = [];
	query(box, (point) => found.push(point.id));
	assert.deepEqual(found.sort(), ["1", "101", "102", "2", "coincident"]);
});

it("queries all visible segments, including a chain crossing from outside both sides", () => {
	const segment = (id: number, x: number, y: number, endX: number, endY: number) =>
		({ id, ...graphSegmentBox({ x, y }, { x: endX, y: endY }) });
	const edges = Array.from({ length: 2000 }, (_, i) => segment(i, 300 + i, 40, 300 + i, 300));
	edges.push(segment(-1, -30, 5, 30, 5), segment(-2, 2, 3, 2, 9));
	const found: number[] = [];
	graphBoxIndex(edges)({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, (edge) => found.push(edge.id));
	assert.deepEqual(found.sort(), [-1, -2]);
});

it("gives selected, search and reasoning-chain labels their space before the ordinary budget", () => {
	const label = (value: string, priority: number, x: number, y = 4) =>
		({ value, priority, box: { minX: x, minY: y, maxX: x + 35, maxY: y + 24 } });
	const combined = [label("selected", 3, 0), label("search-overlap", 2, 34), label("search", 2, 43),
		label("chain-overlap", 1, 75), label("chain", 1, 86), label("ordinary-overlap", 0, 120)];
	for (let i = 0; i < 100; i++) combined.push(label(`o${i}`, 0, i * 45, 40));
	for (const budget of Object.values(GRAPH_LABEL_BUDGET)) {
		const placed = placeGraphLabels(combined, budget);
		assert.deepEqual(placed.slice(0, 3), ["selected", "search", "chain"]);
		assert.equal(placed.length, 3 + budget);
		assert.ok(!placed.includes("ordinary-overlap"));
	}
});
