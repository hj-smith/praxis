import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { BoxGeometry, PerspectiveCamera, Vector3 } from "three";
import { loadBrainAnatomy } from "../src/core/graph-brain-anatomy.ts";
import { buildSpaceGeometry, computeSpaceStageCounts, type SpaceInput } from "../src/core/graph-space-kernel.ts";
import {
	clampTerrainViewport,
	MAX_TERRAIN_BITMAP_DIM,
	terrainGridForView,
	terrainIntersects,
} from "../src/core/graph-terrain-kernel.ts";
import { projectTerrainPoint, TerrainLayer } from "../components/graph-terrain-layer.ts";
import type { TerrainReply, TerrainRequest } from "../components/graph-terrain.worker.ts";
import { CortexSurface, NO_HIT, SpaceOrbit } from "../components/graph-space-orbit.ts";
import { brainLabelLimits } from "../components/graph-space-renderer.ts";
import { pointFragment, pointVertex } from "../components/graph-space-shaders.ts";
import { GraphTerrainControls } from "../components/graph-terrain-controls.tsx";

const createdAt = "2026-12-01T00:00:00.000Z";
const anatomy = await loadBrainAnatomy();

describe("M74 — 3D brain continent isolation, orbit zoom stability, terrain bounds & count alignment", () => {
	test("brain layout isolates disciplines into disjoint cortex lobes without cross-continent mixing", () => {
		const chemNodes = Array.from({ length: 18 }, (_, i) => ({
			id: `chem_${i}`,
			name: i === 0 ? "MACE-POLAR-1-M" : i === 1 ? "20 phr 配方临界凝胶点" : `化学节点 ${i}`,
			createdAt,
			point: { x: i * 10, y: (i % 4) * 15 },
			plate: i < 9 ? "p_chem_1" : "p_chem_2",
		}));
		const lifeNodes = Array.from({ length: 6 }, (_, i) => ({
			id: `life_${i}`,
			name: i === 0 ? "决心是预言而非命令" : i === 1 ? "获得性格" : `一日一生 ${i}`,
			createdAt,
			point: { x: 15 + i * 8, y: 10 + i * 5 },
			plate: "p_life",
		}));
		const mathNodes = Array.from({ length: 5 }, (_, i) => ({
			id: `math_${i}`,
			name: `拓扑流形 ${i}`,
			createdAt,
			point: { x: 25 + i * 7, y: 20 + i * 5 },
			plate: "p_math",
		}));
		const orphanNode = {
			id: "orphan_1",
			name: "独立散点",
			createdAt,
			point: { x: 0, y: 0 },
		};

		const input: SpaceInput = {
			nodes: [...chemNodes, ...lifeNodes, ...mathNodes, orphanNode],
			chains: [
				{ id: "arg_c", premises: ["chem_0"], conclusion: "chem_1" },
				{ id: "arg_l", premises: ["life_0"], conclusion: "life_1" },
			],
			regions: [
				{ id: "c_chem", name: "高分子与计算化学", members: chemNodes.map((n) => n.id), kind: "continent" },
				{ id: "c_life", name: "一日一生", members: lifeNodes.map((n) => n.id), kind: "continent" },
				{ id: "c_math", name: "数学分析", members: mathNodes.map((n) => n.id), kind: "continent" },
				{ id: "p_chem_1", name: "力场", members: chemNodes.slice(0, 9).map((n) => n.id), kind: "plate" },
				{ id: "p_chem_2", name: "固化", members: chemNodes.slice(9).map((n) => n.id), kind: "plate" },
				{ id: "p_life", name: "意志与性格", members: lifeNodes.map((n) => n.id), kind: "plate" },
				{ id: "p_math", name: "流形", members: mathNodes.map((n) => n.id), kind: "plate" },
			],
			bridges: [],
		};

		const layout = buildSpaceGeometry(input, anatomy);
		const { brain, ids } = layout;
		assert.ok(brain.positions.every(Number.isFinite));

		const idx = (id: string) => ids.indexOf(id);
		const chemRightUs: number[] = [];
		const lifeUs: number[] = [];
		const lifeVs: number[] = [];
		const mathVs: number[] = [];

		for (const n of chemNodes) {
			const i = idx(n.id);
			assert.equal(brain.domains[i], 0);
			assert.equal(layout.domains[i], 0);
			if (brain.sides[i] === 1) chemRightUs.push(brain.chart[i * 2]!);
		}
		for (const n of lifeNodes) {
			const i = idx(n.id);
			assert.equal(brain.domains[i], 1);
			assert.equal(layout.domains[i], 1);
			assert.equal(brain.sides[i], 1);
			lifeUs.push(brain.chart[i * 2]!);
			lifeVs.push(brain.chart[i * 2 + 1]!);
		}
		for (const n of mathNodes) {
			const i = idx(n.id);
			assert.equal(brain.domains[i], 2);
			assert.equal(layout.domains[i], 2);
			assert.equal(brain.sides[i], 1);
			mathVs.push(brain.chart[i * 2 + 1]!);
		}
		// Ungrouped node must NOT silently mix into primary chemistry domain 0.
		assert.equal(brain.domains[idx("orphan_1")], 3);
		assert.equal(layout.domains[idx("orphan_1")], 3);

		// Chemistry right hemisphere and 《一日一生》 must occupy strictly disjoint cortex u-ranges.
		if (chemRightUs.length > 0) {
			assert.ok(
				Math.max(...chemRightUs) < Math.min(...lifeUs),
				`chemistry right max u (${Math.max(...chemRightUs)}) overlapped life min u (${Math.min(...lifeUs)})`,
			);
		}
		// Secondary continents 《一日一生》 and 数学分析 must be separated in cortex chart coordinates.
		const lifeCentroid = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
		const lifeVRange = [Math.min(...lifeVs), Math.max(...lifeVs)] as const;
		const mathVRange = [Math.min(...mathVs), Math.max(...mathVs)] as const;
		assert.ok(
			lifeVRange[1] < mathVRange[0] || mathVRange[1] < lifeVRange[0] || Math.abs(lifeCentroid(lifeVs) - lifeCentroid(mathVs)) > 0.05,
			`secondary lobes overlapped: lifeV=${lifeVRange}, mathV=${mathVRange}`,
		);
	});

	test("SpaceOrbit never locks up after 35+ continuous zoom-in notches and reverses immediately on zoom-out", () => {
		const box = new BoxGeometry(30, 30, 30);
		const surface = new CortexSurface(box.getAttribute("position").array as Float32Array, box.index!.array as Uint16Array);
		const camera = new PerspectiveCamera(46, 16 / 9, 0.8, 8500);
		const orbit = new SpaceOrbit(camera, () => true, (ray, max) => surface.intersect(ray, max));
		orbit.bounds.set(new Vector3(-120, -120, -120), new Vector3(120, 120, 120));

		const point = new Vector3(0, 0, 15);
		orbit.go(orbit.lookAt(new Vector3(0, 0, 140), point.clone()));

		// 35 consecutive wheel zoom-in notches with inertia ticks
		let now = 0;
		for (let i = 0; i < 35; i++) {
			orbit.scroll(point, -0.22, 10, 400);
			now += 16;
			orbit.update(now, 0.016);
		}
		assert.ok(Number.isFinite(camera.position.z));
		const closestZ = camera.position.z;
		assert.ok(closestZ >= 17.9, `camera penetrated surface boundary: z=${closestZ}`);

		// First reverse scroll notch must immediately move outward without fighting residual negative dolly
		orbit.scroll(point, 0.22, 10, 400);
		now += 16;
		orbit.update(now, 0.016);
		assert.ok(camera.position.z > closestZ + 0.05, `reverse scroll locked at boundary: before=${closestZ}, after=${camera.position.z}`);

		// Continue zooming out smoothly
		for (let i = 0; i < 12; i++) {
			orbit.scroll(point, 0.22, 10, 400);
			now += 16;
			orbit.update(now, 0.016);
		}
		assert.ok(camera.position.z > closestZ + 12, `camera failed to zoom back out smoothly: z=${camera.position.z}`);

		// Degenerate zero-distance anchor must still back out cleanly on zoom-out
		orbit.permitEntry = true;
		orbit.go(orbit.lookAt(new Vector3(0, 0, 0), new Vector3(0, 0, -10)));
		const recovered = orbit.zoom(new Vector3(0, 0, 0), 0.35, 10, 400);
		assert.equal(recovered, true);
		assert.ok(camera.position.length() >= 9.9, `camera stayed stuck at origin: ${camera.position.toArray()}`);

		// Non-finite inputs must never poison camera coordinates
		orbit.orbit(Number.NaN, Number.POSITIVE_INFINITY, 0, 0);
		orbit.pan(Number.NaN, 10, 0);
		orbit.zoom(new Vector3(Number.NaN, 0, 0), -0.5, 10, 400);
		assert.ok(Number.isFinite(camera.position.x) && Number.isFinite(camera.position.y) && Number.isFinite(camera.position.z));
	});

	test("terrain projection and grid viewport stay strictly bounded without NaN or blank worker deadlock", () => {
		// Extreme tilt/elevation/NaN projection inputs never yield NaN or inverted collapse
		const extreme = projectTerrainPoint(
			{ x: 120, y: -80, elevation: 99 },
			{ centerX: 0, centerY: 0, lift: 500, angle: Math.PI, yaw: 1.2 },
		);
		assert.ok(Number.isFinite(extreme.x) && Number.isFinite(extreme.y));
		const invalid = projectTerrainPoint(
			{ x: Number.NaN, y: Number.POSITIVE_INFINITY, elevation: Number.NaN },
			{ centerX: Number.NaN, centerY: Number.NaN, lift: Number.NaN, angle: Number.NaN, yaw: Number.NaN },
		);
		assert.ok(Number.isFinite(invalid.x) && Number.isFinite(invalid.y));

		// Extreme viewport zoom/dimensions clamp cleanly within MAX_TERRAIN_BITMAP_DIM
		for (const view of [
			{ x: 0, y: 0, k: 0.00001, width: 1920, height: 1080, dpr: 2 },
			{ x: 1e9, y: -1e9, k: 500, width: 99999, height: 99999, dpr: 4 },
			{ x: Number.NaN, y: Number.NaN, k: Number.NaN, width: 800, height: 600, dpr: 0 },
		]) {
			const clamped = clampTerrainViewport(view);
			assert.ok(Number.isFinite(clamped.k) && clamped.k > 0);
			const grid = terrainGridForView(view);
			const cols = Math.round((grid.maxX - grid.minX) / grid.step);
			const rows = Math.round((grid.maxY - grid.minY) / grid.step);
			assert.ok(cols > 0 && rows > 0, `invalid grid dims ${cols}x${rows}`);
			assert.ok(cols * grid.pixelsPerCell <= MAX_TERRAIN_BITMAP_DIM, `width exceeded cap: ${cols * grid.pixelsPerCell}`);
			assert.ok(rows * grid.pixelsPerCell <= MAX_TERRAIN_BITMAP_DIM, `height exceeded cap: ${rows * grid.pixelsPerCell}`);
			assert.equal(terrainIntersects(grid, clamped), true);
		}

		// TerrainLayer recovers from worker error instead of staying permanently pending/blank
		class FailingWorker {
			message?: TerrainRequest;
			terminated = false;
			onmessage?: (event: { data: TerrainReply }) => void;
			onerror?: () => void;
			postMessage(message: TerrainRequest) {
				this.message = message;
			}
			terminate() { this.terminated = true; }
		}
		const workers: FailingWorker[] = [];
		const layer = new TerrainLayer(() => {}, () => {
			const w = new FailingWorker();
			workers.push(w);
			return w as unknown as Worker;
		});
		const ctx = {} as CanvasRenderingContext2D;
		layer.reset(new Float64Array([0, 0, 0.5, 50, 50, 1]));
		assert.equal(layer.paint(ctx, { x: 0, y: 0, k: 1, width: 400, height: 300, dpr: 1 }), false);
		assert.equal(workers.length, 1);
		// Trigger worker crash; next paint must spawn a fresh worker with cloned backup points
		workers[0]!.onerror?.();
		assert.equal(workers[0]!.terminated, true);
		layer.paint(ctx, { x: 10, y: 10, k: 1, width: 400, height: 300, dpr: 1 });
		assert.equal(workers.length, 2);
		assert.ok(workers[1]!.message?.points && workers[1]!.message.points.length === 6);
		layer.reset();
	});

	test("5-category 3D stage counts strictly sum to total active nodes and align with /api/review due ids", () => {
		const active = new Set<string>();
		const states = new Map<string, { stage: "fog" | "frontier" | "seen" | "lit"; dueRing?: boolean }>();

		// Replicate the exact reported 1330-node distribution (33 lit incl. 16 dueRing, 271 seen, 694 frontier, 332 fog)
		for (let i = 0; i < 33; i++) {
			const id = `lit_${i}`;
			active.add(id);
			states.set(id, { stage: "lit", dueRing: i < 16 });
		}
		for (let i = 0; i < 271; i++) {
			const id = `seen_${i}`;
			active.add(id);
			states.set(id, { stage: "seen", dueRing: false });
		}
		for (let i = 0; i < 694; i++) {
			const id = `frontier_${i}`;
			active.add(id);
			states.set(id, { stage: "frontier", dueRing: false });
		}
		for (let i = 0; i < 332; i++) {
			const id = `fog_${i}`;
			active.add(id);
			states.set(id, { stage: "fog", dueRing: false });
		}
		assert.equal(active.size, 1330);

		// Live mode with /api/review reporting 13 due items (matching sidebar)
		const reviewDue = new Set(Array.from({ length: 13 }, (_, i) => `lit_${i}`));
		const liveCounts = computeSpaceStageCounts(active, states, reviewDue);
		assert.equal(liveCounts.due, 13);
		assert.equal(liveCounts.lit, 20);
		assert.equal(liveCounts.litTotal, 33);
		assert.equal(liveCounts.seen, 271);
		assert.equal(liveCounts.frontier, 694);
		assert.equal(liveCounts.fog, 332);
		assert.equal(
			liveCounts.lit + liveCounts.due + liveCounts.seen + liveCounts.frontier + liveCounts.fog,
			liveCounts.total,
		);
		assert.equal(liveCounts.total, 1330);

		// Historical mode (dueIds undefined -> falls back to state.dueRing) still sums to exact total
		const historyCounts = computeSpaceStageCounts(active, states);
		assert.equal(historyCounts.due, 16);
		assert.equal(historyCounts.lit, 17);
		assert.equal(
			historyCounts.lit + historyCounts.due + historyCounts.seen + historyCounts.frontier + historyCounts.fog,
			historyCounts.total,
		);
	});

	test("mobile brain label limits cap overlays to <= 6 non-overlapping pills and shaders cap close-up point blowup", () => {
		const mobile = brainLabelLimits(390);
		assert.ok(mobile.maxLabels <= 6 && mobile.maxLabels >= 5, `expected 5-6 mobile brain labels, got ${mobile.maxLabels}`);
		assert.ok(mobile.maxWidth <= 156, `mobile label width too wide: ${mobile.maxWidth}`);
		assert.ok(mobile.margin >= 8, `mobile label margin too tight: ${mobile.margin}`);

		const desktop = brainLabelLimits(1440);
		assert.ok(desktop.maxLabels > mobile.maxLabels);

		// Shader regression guard: never allow point size to blow up to 62% of viewport height
		assert.ok(!pointVertex.includes("viewport.y * 0.62"), "pointVertex still allows 62% viewport blowup");
		assert.ok(pointVertex.includes("closeDamp") && pointFragment.includes("closeDamp"), "shaders missing close-up glow damping");

		// Mobile tools dropdown renders visible text labels for Terrain & Relief view (not hidden below xl)
		const html = renderToStaticMarkup(createElement(GraphTerrainControls, {
			terrain: false,
			perspective: false,
			onTerrain: () => {},
			memoryWeakness: false,
			onMemoryWeakness: () => {},
			regions: false,
			onRegions: () => {},
			onPerspective: () => {},
			filters: { source: "", language: "", status: "" },
			onFilters: () => {},
			sources: [],
			languages: [],
			count: 42,
		}));
		assert.ok(html.includes('data-testid="terrain-mode"'));
		assert.ok(html.includes('data-testid="terrain-perspective"'));
		assert.ok(html.includes("inline md:hidden xl:inline"), "terrain/perspective buttons must display text on mobile (<768px)");
		assert.ok(html.includes("md:hidden"), "region overview toggle must display text on mobile (<768px)");
	});
});
