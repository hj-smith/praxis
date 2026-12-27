import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { loadBrainAnatomy } from "../src/core/graph-brain-anatomy.ts";
import {
	buildSpaceGeometry,
	buildSpaceSourcePalette,
	computeSpaceLabelSafeRect,
	isLabelBoxInSafeRect,
	SPACE_LABEL_SAFE_INSETS,
	type SpaceInput,
} from "../src/core/graph-space-kernel.ts";
import { GraphPaperSpace } from "../components/graph-paper-space.tsx";
import {
	clamp2DHierarchyLabelY,
	fitTransformWithInsets,
	HIERARCHY_LABEL_TOP_SAFE_PX,
} from "../components/graph-canvas.ts";

const createdAt = "2026-12-20T00:00:00.000Z";
const anatomy = await loadBrainAnatomy();

type Box3 = {
	minX: number; maxX: number;
	minY: number; maxY: number;
	minZ: number; maxZ: number;
	cx: number; cy: number; cz: number;
	count: number;
	indices: number[];
};

function computeDomainBoxes(positions: Float32Array, domains: Uint16Array, nodeCount: number): Map<number, Box3> {
	const map = new Map<number, Box3>();
	for (let i = 0; i < nodeCount; i++) {
		const d = domains[i]!;
		const x = positions[i * 3]!;
		const y = positions[i * 3 + 1]!;
		const z = positions[i * 3 + 2]!;
		let box = map.get(d);
		if (!box) {
			box = {
				minX: Infinity, maxX: -Infinity,
				minY: Infinity, maxY: -Infinity,
				minZ: Infinity, maxZ: -Infinity,
				cx: 0, cy: 0, cz: 0,
				count: 0,
				indices: [],
			};
			map.set(d, box);
		}
		box.minX = Math.min(box.minX, x); box.maxX = Math.max(box.maxX, x);
		box.minY = Math.min(box.minY, y); box.maxY = Math.max(box.maxY, y);
		box.minZ = Math.min(box.minZ, z); box.maxZ = Math.max(box.maxZ, z);
		box.cx += x; box.cy += y; box.cz += z;
		box.count++;
		box.indices.push(i);
	}
	for (const box of map.values()) {
		box.cx /= box.count;
		box.cy /= box.count;
		box.cz /= box.count;
	}
	return map;
}

function boxesOverlap3D(a: Box3, b: Box3): boolean {
	return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY && a.minZ < b.maxZ && a.maxZ > b.minZ;
}

function minInterDomainDistance(positions: Float32Array, a: Box3, b: Box3): number {
	let best = Infinity;
	for (const i of a.indices) {
		const ax = positions[i * 3]!, ay = positions[i * 3 + 1]!, az = positions[i * 3 + 2]!;
		for (const j of b.indices) {
			const d = Math.hypot(ax - positions[j * 3]!, ay - positions[j * 3 + 1]!, az - positions[j * 3 + 2]!);
			if (d < best) best = d;
		}
	}
	return best;
}

function hexSaturation(hex: string): number {
	const r = parseInt(hex.slice(1, 3), 16) / 255;
	const g = parseInt(hex.slice(3, 5), 16) / 255;
	const b = parseInt(hex.slice(5, 7), 16) / 255;
	const max = Math.max(r, g, b), min = Math.min(r, g, b);
	if (max === min) return 0;
	const l = (max + min) / 2;
	return (max - min) / (l > 0.5 ? 2 - max - min : max + min);
}

describe("M75 — 3D brain lobe isolation, source palette/legend, label safe-area clipping & 2D continent top clearance", () => {
	test("7-continent interdisciplinary brain graph isolates every continent into disjoint 3D lobes with physical sulcal separation", () => {
		const nodes: SpaceInput["nodes"] = [];
		const regions: SpaceInput["regions"] = [];

		const specs = [
			{
				cid: "cont_chem", cname: "化学动力学", sourceId: "src_chem_main", count: 120,
				plates: ["p_chem_a", "p_chem_b", "p_chem_c"],
				named: ["三芳基甲烷桥的失氢与断键", "季铵盐背面取代", "比尔-朗伯定律"],
			},
			{
				cid: "cont_will", cname: "意志与自省", sourceId: "src_f287b1f4c856", count: 48,
				plates: ["p_will_char", "p_will_act", "p_will_self", "p_will_fate"],
				named: ["指向具体冲突的信号", "决心是预言而非命令", "获得性格"],
			},
			{
				cid: "cont_fin", cname: "货币金融", sourceId: "src_fin", count: 22,
				plates: ["p_fin_1", "p_fin_2"],
				named: ["流动性偏好", "信用创造乘数"],
			},
			{
				cid: "cont_cat", cname: "催化反应动力学", sourceId: "src_cat", count: 20,
				plates: ["p_cat_1"],
				named: ["Langmuir-Hinshelwood机理"],
			},
			{
				cid: "cont_qc", cname: "量子化学", sourceId: "src_qc", count: 18,
				plates: ["p_qc_1"],
				named: ["Kohn-Sham轨道"],
			},
			{
				cid: "cont_poly", cname: "聚合定量分析", sourceId: "src_poly", count: 16,
				plates: ["p_poly_1"],
				named: ["凝胶点临界转化率"],
			},
			{
				cid: "cont_nmr", cname: "核磁共振", sourceId: "src_nmr", count: 14,
				plates: ["p_nmr_1"],
				named: ["化学位移屏蔽常数"],
			},
		];

		for (const spec of specs) {
			const contMembers: string[] = [];
			const plateMembers = new Map<string, string[]>(spec.plates.map((p) => [p, []]));
			for (let i = 0; i < spec.count; i++) {
				const id = `${spec.cid}_n${i}`;
				const plate = spec.plates[i % spec.plates.length]!;
				nodes.push({
					id,
					name: spec.named[i] ?? `${spec.cname}命题 ${i}`,
					createdAt,
					point: { x: (i % 10) * 12, y: Math.floor(i / 10) * 14 },
					plate,
					sourceId: spec.sourceId,
				});
				contMembers.push(id);
				plateMembers.get(plate)!.push(id);
			}
			regions.push({ id: spec.cid, name: spec.cname, members: contMembers, kind: "continent" });
			for (const [pid, members] of plateMembers) {
				regions.push({ id: pid, name: pid, members, kind: "plate" });
			}
		}

		// Add a node from 《一日一生》 missing direct continent membership — must inherit via sourceId (never fall back to origin or domain 0)
		nodes.push({
			id: "will_missing_cont",
			name: "一日一生未归类节点",
			createdAt,
			point: { x: 0, y: 0 },
			sourceId: "src_f287b1f4c856",
		});

		// Add a truly orphan node — must get its own isolated lobe, never origin (0,0,0) and never domain 0
		nodes.push({
			id: "orphan_solo",
			name: "孤立散点",
			createdAt,
			point: { x: 0, y: 0 },
		});

		const geom = buildSpaceGeometry({ nodes, chains: [], regions, bridges: [] }, anatomy);
		const { brain, ids, labels } = geom;
		assert.ok(brain.positions.every(Number.isFinite));

		const idxOf = (id: string) => ids.indexOf(id);

		// Verify sourceId fallback put will_missing_cont into 意志与自省's exact domain (domain 1), NOT domain 0 or origin
		const signalIdx = idxOf("cont_will_n0");
		const missingIdx = idxOf("will_missing_cont");
		const orphanIdx = idxOf("orphan_solo");
		assert.equal(brain.domains[missingIdx], brain.domains[signalIdx], "node lacking continentId must inherit its sourceId's continent");
		assert.notEqual(brain.domains[orphanIdx], 0, "orphan node must not mix into primary continent 0");
		assert.ok(
			Math.hypot(brain.positions[missingIdx * 3]!, brain.positions[missingIdx * 3 + 1]!, brain.positions[missingIdx * 3 + 2]!) > 40,
			"source-inherited node must sit on cortex, never at origin (0,0,0)",
		);
		assert.ok(
			Math.hypot(brain.positions[orphanIdx * 3]!, brain.positions[orphanIdx * 3 + 1]!, brain.positions[orphanIdx * 3 + 2]!) > 40,
			"orphan node must sit on cortex, never at origin (0,0,0)",
		);

		// Verify ALL pairs of domains have strictly disjoint 3D AABBs, >= 16 units minimum node distance, and separated centroids
		const boxes = computeDomainBoxes(brain.positions, brain.domains, nodes.length);
		assert.equal(boxes.size, 8, "expected 7 continents + 1 isolated orphan domain");
		const domKeys = [...boxes.keys()].sort((a, b) => a - b);
		for (let i = 0; i < domKeys.length; i++) {
			for (let j = i + 1; j < domKeys.length; j++) {
				const a = boxes.get(domKeys[i]!)!;
				const b = boxes.get(domKeys[j]!)!;
				assert.equal(
					boxesOverlap3D(a, b),
					false,
					`3D AABBs overlapped between domain ${domKeys[i]} and domain ${domKeys[j]}`,
				);
				const minDist = minInterDomainDistance(brain.positions, a, b);
				assert.ok(
					minDist >= 16,
					`domain ${domKeys[i]} and domain ${domKeys[j]} too close in 3D: minDist=${minDist.toFixed(2)}`,
				);
				const centroidDist = Math.hypot(a.cx - b.cx, a.cy - b.cy, a.cz - b.cz);
				assert.ok(
					centroidDist >= 45,
					`domain ${domKeys[i]} and domain ${domKeys[j]} centroids too close: ${centroidDist.toFixed(1)}`,
				);
			}
		}

		// Explicitly check 指向具体冲突的信号 vs chemistry nodes (never co-located even under 35x deep zoom)
		for (const chemId of ["cont_chem_n0", "cont_chem_n1", "cont_chem_n2"]) {
			const ci = idxOf(chemId);
			const dist = Math.hypot(
				brain.positions[signalIdx * 3]! - brain.positions[ci * 3]!,
				brain.positions[signalIdx * 3 + 1]! - brain.positions[ci * 3 + 1]!,
				brain.positions[signalIdx * 3 + 2]! - brain.positions[ci * 3 + 2]!,
			);
			assert.ok(dist >= 40, `指向具体冲突的信号 too close to ${chemId}: dist=${dist.toFixed(1)}`);
			assert.notEqual(brain.sides[signalIdx], brain.sides[ci], "意志与自省 and primary 化学动力学 must be on opposite hemispheres");
		}

		// Every plate label anchor must remain strictly inside its own continent's 3D bounding box
		for (const label of labels) {
			if (label.kind !== "plate" || !label.members?.length) continue;
			const expectedDomain = brain.domains[label.members[0]!]!;
			const box = boxes.get(expectedDomain)!;
			const lx = brain.positions[label.point * 3]!;
			const ly = brain.positions[label.point * 3 + 1]!;
			const lz = brain.positions[label.point * 3 + 2]!;
			assert.ok(
				lx >= box.minX - 0.1 && lx <= box.maxX + 0.1 &&
				ly >= box.minY - 0.1 && ly <= box.maxY + 0.1 &&
				lz >= box.minZ - 0.1 && lz <= box.maxZ + 0.1,
				`plate label ${label.id} escaped its continent 3D lobe`,
			);
		}
	});

	test("read-only live graph data check keeps 《一日一生》 strictly separated from chemistry in 3D brain", () => {
		const nodesPath = path.resolve(process.cwd(), "data/graph/nodes.jsonl");
		const regionsPath = path.resolve(process.cwd(), "data/graph/regions.json");
		if (!fs.existsSync(nodesPath) || !fs.existsSync(regionsPath)) return;

		const rawNodes = fs.readFileSync(nodesPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as {
			id: string; name?: string; createdAt?: string; deleted?: boolean; provenance?: { chatId?: string }[];
		});
		const latest = new Map<string, (typeof rawNodes)[number]>();
		for (const n of rawNodes) latest.set(n.id, n);
		const activeNodes = [...latest.values()].filter((n) => !n.deleted && !n.id.startsWith("arg_"));

		const regionsJson = JSON.parse(fs.readFileSync(regionsPath, "utf8")) as {
			continents?: Record<string, { label: string; members: string[] }>;
			plates?: Record<string, { label: string; members: string[] }>;
		};
		const regions: SpaceInput["regions"] = [];
		const plateOf = new Map<string, string>();
		for (const [id, c] of Object.entries(regionsJson.continents ?? {})) {
			const members = c.members.filter((m) => latest.has(m));
			if (members.length) regions.push({ id, name: c.label, members, kind: "continent" });
		}
		for (const [id, p] of Object.entries(regionsJson.plates ?? {})) {
			const members = p.members.filter((m) => latest.has(m));
			if (members.length) {
				regions.push({ id, name: p.label, members, kind: "plate" });
				for (const m of members) plateOf.set(m, id);
			}
		}

		const spaceNodes: SpaceInput["nodes"] = activeNodes.map((n, i) => ({
			id: n.id,
			name: n.name ?? n.id,
			createdAt: n.createdAt ?? createdAt,
			point: { x: (i % 40) * 10, y: Math.floor(i / 40) * 10 },
			plate: plateOf.get(n.id),
			sourceId: n.provenance?.[0]?.chatId,
		}));

		const geom = buildSpaceGeometry({ nodes: spaceNodes, chains: [], regions, bridges: [] }, anatomy);
		const boxes = computeDomainBoxes(geom.brain.positions, geom.brain.domains, spaceNodes.length);
		const doms = [...boxes.keys()].sort((a, b) => a - b);
		for (let i = 0; i < doms.length; i++) {
			for (let j = i + 1; j < doms.length; j++) {
				assert.equal(
					boxesOverlap3D(boxes.get(doms[i]!)!, boxes.get(doms[j]!)!),
					false,
					`live data 3D AABB overlap between domain ${doms[i]} and domain ${doms[j]}`,
				);
			}
		}
	});

	test("source coloring palette returns high-contrast saturated swatches and renders bottom source legend + frosted hint backing", () => {
		const active = new Set<string>();
		const sources = new Map<string, string>();
		const sourceLabels = new Map<string, string>();
		const counts = [140, 88, 64, 42, 31, 25, 19, 14, 7, 5];
		for (let s = 0; s < counts.length; s++) {
			const sid = `src_${s}`;
			sourceLabels.set(sid, s === 1 ? "一日一生（4.0版）" : `学科来源 ${s + 1}`);
			for (let i = 0; i < counts[s]!; i++) {
				const nid = `n_${s}_${i}`;
				active.add(nid);
				sources.set(nid, sid);
			}
		}

		for (const dark of [false, true]) {
			const pal = buildSpaceSourcePalette(active, sources, sourceLabels, dark, 8);
			assert.equal(pal.legend.length, 8, "legend should display top 8 sources");
			assert.equal(pal.otherCount, 12, "remaining sources should aggregate into otherCount");
			assert.equal(pal.legend[0]!.id, "src_0");
			assert.equal(pal.legend[1]!.label, "一日一生（4.0版）");

			const uniqueColors = new Set(pal.legend.map((e) => e.color));
			assert.equal(uniqueColors.size, 8, "all top 8 sources must receive distinct colors");
			for (const entry of pal.legend) {
				assert.ok(hexSaturation(entry.color) >= 0.65, `source color ${entry.color} saturation too muted`);
			}
		}

		// SSR check: GraphPaperSpace renders bottom source legend in source ink mode + frosted backing on bottom-right hints
		const html = renderToStaticMarkup(createElement(GraphPaperSpace, {
			input: { nodes: [], chains: [], regions: [], bridges: [] },
			worker: null,
			paint: {
				selected: null,
				visible: active,
				highlighted: new Set<string>(),
				active,
				states: new Map(),
				memory: new Map(),
				weakPremises: new Set<string>(),
				activity: {},
				births: new Map<string, number>(),
				sources,
				sourceLabels,
				chains: [],
				at: Date.now(),
				beat: null,
				ink: "source",
				analogies: false,
				dark: false,
			},
			shape: "brain",
			onShape: () => {},
			onInk: () => {},
			onSelect: () => {},
			onContext: () => {},
			onUnavailable: () => {},
			onArea: () => {},
			focus: null,
			camera: { current: undefined },
			viewingHistory: false,
			due: [],
			withJourney: (_n, href) => href,
		}));

		assert.ok(html.includes('data-testid="graph-space-source-legend"'), "source legend bar must render in source ink mode");
		assert.ok(html.includes("一日一生（4.0版）"), "source legend must display readable source title");
		assert.ok(html.includes("其他 12"), "source legend must summarize overflow sources");
		assert.ok(html.includes('data-testid="graph-space-hint"'), "3D operation hint must render");
		assert.ok(
			html.includes("bg-background/85") && html.includes("backdrop-blur-sm"),
			"bottom-right operation hint and node count must have frosted backing to prevent ghosting",
		);
	});

	test("3D label safe-area rect strictly clips out-of-bounds labels outside top/bottom/side margins", () => {
		const safe = computeSpaceLabelSafeRect(1440, 900);
		assert.deepEqual(safe, {
			left: SPACE_LABEL_SAFE_INSETS.horizontal,
			top: SPACE_LABEL_SAFE_INSETS.top,
			right: 1440 - SPACE_LABEL_SAFE_INSETS.horizontal,
			bottom: 900 - SPACE_LABEL_SAFE_INSETS.bottom,
		});

		// Inside safe rect -> allowed
		assert.equal(isLabelBoxInSafeRect({ x: 120, y: 200, w: 140, h: 20 }, safe), true);
		assert.equal(isLabelBoxInSafeRect({ x: 16, y: 112, w: 120, h: 20 }, safe), true);
		assert.equal(isLabelBoxInSafeRect({ x: 1424 - 100, y: 790 - 20, w: 100, h: 20 }, safe), true);

		// Violates top search bar / mode toolbar (< 112px) -> rejected/hidden
		assert.equal(isLabelBoxInSafeRect({ x: 300, y: 60, w: 120, h: 20 }, safe), false);
		assert.equal(isLabelBoxInSafeRect({ x: 300, y: 111, w: 120, h: 20 }, safe), false);

		// Violates bottom legend / hint bar (> height - 110px) -> rejected/hidden
		assert.equal(isLabelBoxInSafeRect({ x: 1000, y: 775, w: 180, h: 20 }, safe), false);
		assert.equal(isLabelBoxInSafeRect({ x: 1000, y: 820, w: 180, h: 20 }, safe), false);

		// Violates left/right 16px safe margins -> rejected/hidden
		assert.equal(isLabelBoxInSafeRect({ x: 8, y: 300, w: 100, h: 20 }, safe), false);
		assert.equal(isLabelBoxInSafeRect({ x: 1350, y: 300, w: 100, h: 20 }, safe), false);
	});

	test("2D view initial fit and continent label top clamping keep top continent pills clear of the search/toolbar", () => {
		// Initial fit reserves generous top inset so top-most continent sits well below top bar
		const bbox = { minX: -400, maxX: 400, minY: -300, maxY: 300 };
		const fitted = fitTransformWithInsets(bbox, 1280, 720, { top: 124, bottom: 56, left: 40, right: 40 });
		const topNodeScreenY = bbox.minY * fitted.k + fitted.y;
		assert.ok(topNodeScreenY >= 123.9, `top-most fitted node too high: ${topNodeScreenY}`);

		// Continent pill drifting under desktop top bar (< 88px) clamps safely below toolbar
		const boxH = 44;
		const clampedDesktop = clamp2DHierarchyLabelY(18, boxH, 420, 720, HIERARCHY_LABEL_TOP_SAFE_PX.desktop);
		assert.ok(
			clampedDesktop - boxH / 2 >= HIERARCHY_LABEL_TOP_SAFE_PX.desktop,
			`desktop top continent pill top (${clampedDesktop - boxH / 2}) invaded toolbar safe zone`,
		);

		// Mobile top clearance
		const clampedMobile = clamp2DHierarchyLabelY(10, boxH, 360, 844, HIERARCHY_LABEL_TOP_SAFE_PX.mobile);
		assert.ok(
			clampedMobile - boxH / 2 >= HIERARCHY_LABEL_TOP_SAFE_PX.mobile,
			`mobile top continent pill top (${clampedMobile - boxH / 2}) invaded mobile toolbar safe zone`,
		);

		// Continent already scrolled off the top of viewport should NOT pin a ghost pill at the top
		const scrolledOff = clamp2DHierarchyLabelY(-120, boxH, 40, 720, HIERARCHY_LABEL_TOP_SAFE_PX.desktop);
		assert.equal(scrolledOff, -120, "off-screen continent must not pin a ghost label");
	});
});
