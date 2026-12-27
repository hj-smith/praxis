"use client";

/**
 * The graph camera, draw loop, and Canvas 2D renderer (decided 2026-09-13 after
 * the research pass — docs/research/graph-rendering.md, Option B).
 *
 * Replaces sigma.js. Why: sigma gave us WebGL node/edge rendering,
 * picking, and a camera, but our cluster regions had to live on foreign
 * canvases injected next to its private DOM stack, drawn from a separate
 * event loop — so hulls lagged behind nodes during pan, raced sigma's
 * canvas sizing on renderer rebuilds, and every camera event re-rasterized
 * the full hull canvas (GPU spikes + audible coil whine). At our scale
 * (338 → low thousands of nodes) one Canvas 2D is comfortably inside
 * 60fps territory, and a single loop makes the desync class of bugs
 * structurally impossible.
 *
 * Architecture (the canonical pattern — browser.engineering, MDN
 * "Optimizing canvas", web.dev canvas performance):
 *   - The renderer is a DUMB DRAW FUNCTION over plain data: nodes with
 *     world-space positions, edges, clusters, colors, settings. Layout
 *     (forceAtlas2) and filtering happen OUTSIDE, in the React component;
 *     this module never computes a position.
 *   - ONE requestAnimationFrame loop with a dirty flag for all surfaces. Input
 *     and DOM events only mutate state and mark dirty; the loop draws at
 *     most once per frame with every layer under the same camera —
 *     hull fills → hull strokes → edges → nodes → region labels → node
 *     labels → hover. Nothing can ever lag anything else.
 *   - Camera: d3-zoom supplies the verified pan / zoom-to-cursor / pinch
 *     math (screen = world·k + [x,y]). The camera lives in the renderer
 *     instance, so data refetches and settings changes never move it.
 *   - Picking uses the local world-space quadtree and a CSS-pixel halo.
 *   - Labels keep the persisted zoom gate. Screen-space rectangles prioritize
 *     the selection, search results and active reasoning chain. A gesture
 *     reuses the current placement until the camera settles.
 *
 * The hover glow is unchanged in look: a soft halo in the node's own
 * color at a constant radius, opacity cross-faded over ~180ms, with the
 * name brightening on the SAME factor. Only opacity animates; the only
 * per-frame work when idle is a dirty-flag check (no rAF is scheduled at
 * all until something changes).
 *
 * Unit tests cover the pure helpers (tests/graph-canvas.test.ts); the
 * class itself is DOM-bound and exercised live. Module scope stays
 * DOM-free so the file imports cleanly under Node.
 */

import { select } from "d3-selection";
import { zoom, zoomIdentity, type ZoomBehavior, type ZoomTransform } from "d3-zoom";
import type { Simulation, SimulationLinkDatum } from "d3-force";
import { clusterHue, type Pt } from "./cluster-geometry.ts";
import type { RenderedMode } from "@/src/core";
import {
	CHARGE_STRENGTH,
	CLUSTER_PULL_STRENGTH,
	createGraphSimulation,
	liveGraphOptions,
	SIM_SETTLE_ALPHA,
	graphBoxIndex,
	graphBoxesOverlap,
	graphPointIndex,
	graphSegmentBox,
	GRAPH_LABEL_BUDGET,
	placeGraphLabels,
	type GraphAnalogyBridge,
	type GraphBox,
	type GraphContinent,
	type GraphPlate,
	type GraphRegionMode,
	type GraphSourceRegion,
	DEFAULT_PHYSICS_TUNING,
	DEFAULT_REGION_TUNING,
	sanitizePhysicsTuning,
	sanitizeRegionTuning,
	type PhysicsTuning,
	type RegionTuning,
	INCREMENTAL_GRAVITY,
	LINK_DISTANCE,
	type DepthAnchorMode,
	type GraphRenderSettings,
	type LayoutNode,
	type NodeLearnState,
	type Position,
} from "@/src/core";

export type { GraphRenderSettings };

import { GraphWebGL } from "./graph-webgl.ts";
// eslint-disable-next-line import/no-restricted-paths
import { GRAPH_STAGE, graphStarFlags, graphStarRadiusFactor } from "../src/core/graph-star-kernel.ts";
import { buildTerrainBitmap, projectTerrainPoint, TerrainLayer, type TerrainBitmap, type TerrainProjection } from "./graph-terrain-layer";

export interface NodeTerrainState {
	level: number;
	elevation: number;
	learn?: NodeLearnState;
	powered?: boolean;
	retrievability?: number;
}

// ─── Public data contract ──────────────────────────────────────────────────

/** One node to draw: world-space position + the short glanceable label. */
export interface CanvasNode {
	id: string;
	x: number;
	y: number;
	label: string;
}

/** One directed edge of the DERIVED view (chains-primary, 2026-09-30):
 *  premise → implication node → conclusion, UNTYPED, all PLAIN
 *  single-shaft arrows — there is no double-shaft glyph anywhere
 *  (the 2026-09-14 ruling died with typed edges). An argument renders
 *  as its geometry: co-premise lines converge HEADLESS onto the
 *  implication point, one arrowed line leaves it; a single-premise
 *  argument is one ordinary arrow (see deriveView). */
export interface CanvasEdge {
	from: string;
	to: string;
}

/** Implication-node ids (the mint law: newGraphChainId in core/graph.ts).
 *  On the canvas an imp node is PURE GEOMETRY (owner, rendering arc
 *  2026-09-30): invisible — no disc, no label — and UNPICKABLE,
 *  excluded from every hit-test path. Exported for the test pin. */
export const isImpNodeId = (id: string): boolean => id.startsWith("arg_");

/** One cluster region: member node ids + the LLM-coined label (or null). */
export interface CanvasCluster {
	id: string;
	label: string | null;
	members: string[];
}

/** Cluster region + label lightness (HSL %), per rendered mode — the
 *  hues come from clusterHue, only the lightness follows the page. */
export interface ClusterLightness {
	ring: number;
	label: number;
}

/** Dark keeps the original 60% regions / 78% labels; light darkens both so
 *  the pastel regions and their labels read on the paper background. */
export const CLUSTER_LIGHTNESS: Record<RenderedMode, ClusterLightness> = {
	dark: { ring: 60, label: 78 },
	light: { ring: 42, label: 30 },
};

/** Theme colors, resolved to #rrggbb by the caller (canvas wants hex,
 *  and the renderer must not read CSS itself). */
export interface CanvasColors {
	node: string;
	edge: string;
	label: string;
	hoverText: string;
	clusterLightness: ClusterLightness;
	/** Palette contrast for the terrain and chronological overlays. */
	dark?: boolean;
	warning?: string;
	error?: string;
}

export interface CanvasData {
	nodes: CanvasNode[];
	edges: CanvasEdge[];
	/** The LOGICAL arrows (proposition→conclusion, imp contracted) the
	 *  depth force consumes — absent = the sim derives depth from the
	 *  drawn edges (legacy). Optional so non-graph callers of the
	 *  renderer stay simple. */
	logicalEdges?: CanvasEdge[];
	/** The imp chain linkage — the depth pass anchors each junction at
	 *  the premises/conclusion midpoint (owner, 2026-09-30). */
	impLinks?: ReadonlyArray<{ id: string; premises: ReadonlyArray<string>; conclusion: string }>;
	clusters: CanvasCluster[];
	continents?: GraphContinent[];
	plates?: GraphPlate[];
	sourceRegions?: GraphSourceRegion[];
	analogyBridges?: GraphAnalogyBridge[];
	colors: CanvasColors;
	/** Body font family (labels must match the app typography). */
	fontFamily: string;
}

type RegionEnvelope = TerrainBitmap & { layer: "continent" | "plate" | "source" };

/** Andrew's monotone chain, as used for region hulls on mobile. */
function regionHull(points: Pt[]): Pt[] {
	points.sort((a, b) => a.x - b.x || a.y - b.y);
	const first = points[0]!;
	const last = points[points.length - 1]!;
	if (first.x === last.x && first.y === last.y) return [first];
	const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
	const half = (ordered: Pt[]) => {
		const hull: Pt[] = [];
		for (const point of ordered) {
			while (hull.length >= 2 && cross(hull[hull.length - 2]!, hull[hull.length - 1]!, point) <= 0) {
				hull.pop();
			}
			hull.push(point);
		}
		hull.pop();
		return hull;
	};
	return [...half(points), ...half(points.reverse())];
}

export interface GraphRegion {
	id: string;
	label: string;
	bounds: GraphBox;
	count: number;
	due: number;
	mastery: number;
}

export function summarizeGraphRegions(
	nodes: readonly (CanvasNode & { source?: { id: string; label: string } })[],
	clusters: readonly CanvasCluster[],
	states: ReadonlyMap<string, NodeLearnState>,
	visible: ReadonlySet<string>,
	otherLabel: string,
): GraphRegion[] {
	const topics = new Map<string, CanvasCluster>();
	for (const cluster of clusters) {
		if (cluster.label) for (const id of cluster.members) if (!topics.has(id)) topics.set(id, cluster);
	}
	const groups = new Map<string, GraphRegion>();
	for (const node of nodes) {
		if (isImpNodeId(node.id) || !visible.has(node.id)) continue;
		const topic = topics.get(node.id);
		const id = node.source ? `source:${node.source.id}` : topic ? `topic:${topic.id}` : "other";
		let region = groups.get(id);
		if (!region) {
			region = {
				id, label: node.source?.label ?? topic?.label ?? otherLabel,
				bounds: { minX: node.x, maxX: node.x, minY: node.y, maxY: node.y },
				count: 0, due: 0, mastery: 0,
			};
			groups.set(id, region);
		}
		const state = states.get(node.id);
		const box = region.bounds;
		box.minX = Math.min(box.minX, node.x); box.maxX = Math.max(box.maxX, node.x);
		box.minY = Math.min(box.minY, node.y); box.maxY = Math.max(box.maxY, node.y);
		region.count++;
		if (state?.dueRing) region.due++;
		region.mastery += state?.mastery ?? 0;
	}
	for (const region of groups.values()) region.mastery /= region.count;
	return [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export type GraphOverviewMode = "auto" | "regions" | "nodes";

function overviewZoom(count: number, width: number, height: number): number {
	// At the fit scale, a large overview has roughly 3,000 CSS pixels per point.
	return Math.sqrt(count / Math.max(140, width * height / 3000));
}

export function showGraphOverview(mode: GraphOverviewMode, count: number, width: number, height: number, ratio: number, shown: boolean): boolean {
	if (mode === "nodes" || count === 0) return false;
	if (mode === "regions") return true;
	const threshold = overviewZoom(count, width, height);
	return threshold >= 1 && ratio < threshold * (shown ? 1.1 : 1);
}

export interface RendererCallbacks {
	onOverview?: (shown: boolean) => void;
	selectionViewport?: () => { width: number; height: number } | undefined;
	/** A node was clicked (screen position included for card anchoring). */
	onSelect: (nodeId: string, screenPos: Pt) => void;
	/** Right-click: the picked node (canvas-relative screen position) or
	 *  null when the pointer hit empty stage — the caller opens/closes
	 *  its context menu accordingly. (node interlude, wave 7) */
	onContext: (nodeId: string | null, screenPos: Pt) => void;
	/** The empty stage was clicked. */
	onStageClick: () => void;
	/** Any camera move (pan/zoom) — the caller dismisses anchored UI and
	 *  persists the camera (view state). */
	onCameraMove: (transform: { k: number; x: number; y: number }) => void;
	/** The live sim settled after a drag: commit the new rest state
	 *  (the caller PUTs it to the positions ledger). */
	onCommit: (positions: Record<string, Position>) => void;
	onHover?: (nodeId: string | null, screenPos: Pt) => void;
	onSelectAnalogy?: (bridge: GraphAnalogyBridge, screenPos: Pt) => void;
}

// ─── Constants (ported verbatim from the sigma view) ────────────────────────

const LABEL_SIZE = 12; // the reference label size the wrap-width ratio is taken against
const LABEL_WEIGHT = "500";

/** Region (cluster) labels — wave 7's session names made the labels
 *  LONG: imported-file paths and renamed chat titles. They wrap at a
 *  screen-fixed width (the labels are viewer-relative — this px value
 *  is exact on screen at any zoom), capped at a line count with an
 *  ellipsis on the last line (owner, 2026-09-23: wrap, cap 2–3 lines,
 *  ellipsize — a bounded footprint that keeps most of the path
 *  visible). */
const REGION_LABEL_MAX_WIDTH = 220; // screen px
const REGION_LABEL_MAX_LINES = 3;
const REGION_LABEL_LINE_HEIGHT = 1.3;

/** Wrap one region label: word-wise first (session names), then
 *  char-wise for words alone wider than the max (long file paths — the
 *  node-label discipline), capped at maxLines. Overflow folds into the
 *  last line, ellipsized to fit. measure is the canvas measureText (or a
 *  fake in tests) — pure otherwise. */
export function wrapRegionLabel(
	text: string,
	maxWidth: number,
	maxLines: number,
	measure: (s: string) => number,
): string[] {
	if (maxLines < 1) return [text];
	if (measure(text) <= maxWidth) return [text];
	const lines: string[] = [];
	const pending: string[] = text.split(/\s+/).filter(Boolean);
	// Fill up to maxLines-1 lines; the remainder becomes the last line.
	while (pending.length > 0 && lines.length < maxLines - 1) {
		let line = "";
		while (pending.length > 0) {
			let word = pending[0]!;
			const candidate = line ? `${line} ${word}` : word;
			if (measure(candidate) <= maxWidth) {
				line = candidate;
				pending.shift();
				continue;
			}
			if (!line) {
				// The word alone overflows: char-split it, the remainder stays
				// pending for the next line (paths have no spaces to help).
				const chars = graphemes(word);
				let chunk = "";
				let used = 0;
				while (used < chars.length && measure(chunk + chars[used]) <= maxWidth) chunk += chars[used++];
				word = chars.slice(used).join("");
				if (chunk) {
					lines.push(chunk);
					pending[0] = word;
				} else {
					// Degenerate: one char exceeds the width — keep it whole so
					// the label can never vanish entirely.
					lines.push(word);
					pending.shift();
				}
				line = "";
			}
			break;
		}
		if (line) lines.push(line);
		if (!line && lines.length > 0 && pending.length > 0) continue;
		if (!line && lines.length === 0) break;
	}
	// The remainder rides as the last line: plain if it fits, ellipsized
	// down to the width if not.
	let rest = pending.join(" ");
	if (!rest) return lines;
	if (measure(rest) <= maxWidth) {
		lines.push(rest);
		return lines;
	}
	const tail = graphemes(rest);
	while (tail.length > 1 && measure(`${tail.join("")}…`) > maxWidth) tail.pop();
	lines.push(`${tail.join("")}…`);
	return lines;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** The user-perceived characters of `s` (emoji, flags and accented letters
 *  stay whole) — the only safe units to split a label between. */
function graphemes(s: string): string[] {
	return Array.from(graphemeSegmenter.segment(s), (g) => g.segment);
}

/** Label-only cluster patch (rename-shuffle fix, 2026-09-23): apply a set
 *  of live label updates to the data-side cluster records AND the built
 *  region meta (re-wrapping the changed entries with the provided
 *  measure — the same wrap a geometry build would produce). The
 *  hull-silence guard travels here: a cluster whose CURRENT label is
 *  null is a gone record — no rename can reach it. Pure, in-place on the
 *  provided arrays; returns whether anything changed (the caller only
 *  redraws when it did). Exported for tests. */
export function applyClusterLabels(
	clusters: { id: string; label: string | null }[],
	regionMeta: { id: string; label: string | null; lines: string[] | null }[],
	labels: ReadonlyMap<string, string | null>,
	maxWidth: number,
	maxLines: number,
	measure: (s: string) => number,
): boolean {
	let changed = false;
	for (const cluster of clusters) {
		if (!labels.has(cluster.id)) continue;
		if (cluster.label == null) continue; // hull silence: gone records stay silent
		const label = labels.get(cluster.id) ?? null;
		if (label === cluster.label) continue;
		cluster.label = label;
		changed = true;
	}
	if (!changed) return false;
	for (const rm of regionMeta) {
		if (!labels.has(rm.id)) continue;
		if (rm.label == null) continue;
		const label = labels.get(rm.id) ?? null;
		rm.label = label;
		rm.lines = label
			? wrapRegionLabel(label, maxWidth, maxLines, measure)
			: null;
	}
	return true;
}
const LABEL_MAX_WIDTH = 170; // wrap width at the reference label size, world units
const LABEL_GAP = 2.9; // world units between node edge and first label line (the 2px-at-fit reference ÷ 0.69)
const LABEL_LINE_HEIGHT = 1.3;
/** The node→cluster label cross-fade spans gate × this (camera-ratio
 *  units) — PROPORTIONAL since 2026-09-17. The old absolute span (0.5
 *  ratio) read as a 100% relative change at the old 0.5 gate but a bare
 *  12% sliver at the tuned 8x gate (ratio 4): "lower zoom levels naturally
 *  produce a longer transitionary period while higher ones are more
 *  abrupt" — the user's exact observation. Proportional keeps ONE
 *  transitionary feel at any gate; at the 8x default the handoff fades
 *  across a full stop (8x → 12x). */
export const LABELS_FADE_RATIO = 0.5;

const GLOW_SCALE = 1.7; // halo outer radius = node radius x this (proportional, like blurring a copy of the disc)
const GLOW_ALPHA = 0.3; // halo opacity at the disc edge, fading outward
const HOVER_FADE_MS = 180; // hover halo opacity fade length
const ZOOM_EASE_MS = 45; // wheel-zoom glide: exponential-ease time constant (~250ms per notch)

/** Extra pickable radius (px) beyond the disc — the whole halo is
 *  hit-testable (the old flicker fix, minus the picking shader). */
const PICKING_PAD = 10;

/** Click vs drag threshold: pointer travel under this many px is a click. */
const CLICK_SLOP = 4;
/** Live-sim tuning — see the class doc comment. */
const VIEWPORT_PAD = 80;
const LABEL_SETTLE_MS = 140;
const COMMIT_DEBOUNCE_MS = 250; // settle → ledger PUT delay (new drags cancel)

/** Cluster region styling — a low-res world-space SPLAT bitmap (the
 *  density-field technique, Canvas-2D edition): every member node paints
 *  a soft radial-gradient disc and every intra-cluster edge a round-cap
 *  stroke; upscaling the bitmap with bilinear smoothing IS the blur.
 *  Replaces the convex-hull fills + borders: concave cluster shapes are
 *  finally correct (the hull bridged every gap with straight lines —
 *  the jagged close-up look), there is no border to lag behind, and a
 *  live-physics frame pays one tiny blit instead of 32 clusters × 4
 *  offset polygons re-rasterized at DPR 2 (the old GPU coil-whine). */
const REGION_EVERY = 3; // live-sim frames: rebuild every Nth, blit the rest



/** One horizontal+vertical box-blur round over PREMULTIPLIED RGBA
 *  (Float32, stride 4, length w*h*4). Premultiplying first is what keeps
 *  the blur halo-free: blurring non-premultiplied RGB over varying alpha
 *  bleeds solid color into transparent space. Pure: DOM-free, tested. */
export function boxBlurRound(
	src: Float32Array,
	tmp: Float32Array,
	dst: Float32Array,
	w: number,
	h: number,
	radius: number,
): void {
	if (radius <= 0) {
		dst.set(src);
		return;
	}
	const div = radius * 2 + 1;
	// Horizontal: src → tmp (clamped window, running sum).
	for (let y = 0; y < h; y++) {
		const row = y * w * 4;
		let sum0 = 0, sum1 = 0, sum2 = 0, sum3 = 0;
		for (let x = -radius; x <= radius; x++) {
			const i = row + Math.min(Math.max(x, 0), w - 1) * 4;
			sum0 += src[i]!;
			sum1 += src[i + 1]!;
			sum2 += src[i + 2]!;
			sum3 += src[i + 3]!;
		}
		for (let x = 0; x < w; x++) {
			const o = row + x * 4;
			tmp[o] = sum0 / div;
			tmp[o + 1] = sum1 / div;
			tmp[o + 2] = sum2 / div;
			tmp[o + 3] = sum3 / div;
			const addI = row + Math.min(x + radius + 1, w - 1) * 4;
			const subI = row + Math.max(x - radius, 0) * 4;
			sum0 += src[addI]! - src[subI]!;
			sum1 += src[addI + 1]! - src[subI + 1]!;
			sum2 += src[addI + 2]! - src[subI + 2]!;
			sum3 += src[addI + 3]! - src[subI + 3]!;
		}
	}
	// Vertical: tmp → dst.
	for (let x = 0; x < w; x++) {
		const col = x * 4;
		let sum0 = 0, sum1 = 0, sum2 = 0, sum3 = 0;
		for (let y = -radius; y <= radius; y++) {
			const i = col + Math.min(Math.max(y, 0), h - 1) * w * 4;
			sum0 += tmp[i]!;
			sum1 += tmp[i + 1]!;
			sum2 += tmp[i + 2]!;
			sum3 += tmp[i + 3]!;
		}
		for (let y = 0; y < h; y++) {
			const o = col + y * w * 4;
			dst[o] = sum0 / div;
			dst[o + 1] = sum1 / div;
			dst[o + 2] = sum2 / div;
			dst[o + 3] = sum3 / div;
			const addI = col + Math.min(y + radius + 1, h - 1) * w * 4;
			const subI = col + Math.max(y - radius, 0) * w * 4;
			sum0 += tmp[addI]! - tmp[subI]!;
			sum1 += tmp[addI + 1]! - tmp[subI + 1]!;
			sum2 += tmp[addI + 2]! - tmp[subI + 2]!;
			sum3 += tmp[addI + 3]! - tmp[subI + 3]!;
		}
	}
}

/** Geometry constants are WORLD UNITS (the 2026-09-15 pivot): node/
 *  label/arrowhead sizes come from the settings directly — the same law
 *  as linkDistance — so the world scale is canonical and never depends on
 *  the graph's extent or the viewport. Camera zoom scales them with the
 *  graph (Obsidian-style); edge widths and hull borders stay
 *  viewer-relative hairlines (÷ k); cluster labels stay screen-fixed
 *  (px at any zoom). kFit survives ONLY as the label-gate's "1×"
 *  reference (zoomRatioOf) — a pure LOD threshold, no geometry reads it. */

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);

// ─── Pure helpers (unit-tested) ─────────────────────────────────────────────

/**
 * The sigma-compatible "camera ratio": 1 at fit zoom, SMALLER when zoomed
 * in (ratio = kFit / k). The persisted labelZoom setting is denominated in
 * these units, so the gate semantics survive the renderer swap unchanged.
 */
export function zoomRatioOf(kFit: number, k: number): number {
	return kFit / k;
}

/**
 * Node-label opacity at a given camera ratio: 1 at/below the labelZoom
 * threshold, fading to 0 across a span of labelZoom x LABELS_FADE_RATIO
 * (see there). Cluster labels use `1 - this` over the same span — the
 * two cross-fade and never coexist at full opacity.
 */
export function labelAlpha(
	ratio: number,
	labelZoom: number,
	span = labelZoom * LABELS_FADE_RATIO,
): number {
	return clamp01(1 - (ratio - labelZoom) / span);
}

export const HIERARCHY_LABEL_TOP_SAFE_PX = { desktop: 88, mobile: 76 } as const;

/**
 * Clamp a 2D hierarchy pill label's screen center Y so top continent pills never collide with the
 * floating search bar / toolbar while still scrolling naturally off-screen once the region leaves view.
 */
export function clamp2DHierarchyLabelY(
	rawScreenCenterY: number,
	boxHeightPx: number,
	regionBottomScreenY: number,
	viewportHeight: number,
	topSafePx: number,
	bottomSafePx = 24,
): number {
	const halfH = boxHeightPx / 2;
	const minCenter = topSafePx + halfH;
	if (rawScreenCenterY < minCenter && regionBottomScreenY > topSafePx + boxHeightPx) {
		return Math.min(minCenter, regionBottomScreenY - halfH);
	}
	const maxCenter = Math.max(minCenter, viewportHeight - bottomSafePx - halfH);
	if (rawScreenCenterY > maxCenter && rawScreenCenterY - boxHeightPx < viewportHeight) {
		return maxCenter;
	}
	return rawScreenCenterY;
}

/** Frame `bbox` inside a viewport with asymmetric safe insets (reserves space for top search/toolbars & continent pills). */
export function fitTransformWithInsets(
	bbox: { minX: number; maxX: number; minY: number; maxY: number },
	w: number,
	h: number,
	insets: { top: number; bottom: number; left: number; right: number },
): { x: number; y: number; k: number } {
	const bw = Math.max(bbox.maxX - bbox.minX, 1e-6);
	const bh = Math.max(bbox.maxY - bbox.minY, 1e-6);
	const availW = Math.max(1, w - insets.left - insets.right);
	const availH = Math.max(1, h - insets.top - insets.bottom);
	const k = Math.min(availW / bw, availH / bh);
	const cx = (bbox.minX + bbox.maxX) / 2;
	const cy = (bbox.minY + bbox.maxY) / 2;
	return {
		x: insets.left + availW / 2 - cx * k,
		y: insets.top + availH / 2 - cy * k,
		k,
	};
}

/** The camera transform that frames `bbox` in a w×h viewport with padding. */
export function fitTransform(
	bbox: { minX: number; maxX: number; minY: number; maxY: number },
	w: number,
	h: number,
	padding: number,
): { x: number; y: number; k: number } {
	return fitTransformWithInsets(bbox, w, h, { top: padding, bottom: padding, left: padding, right: padding });
}

/** The arrowhead geometry for a directed edge a→b: shaft endpoints
 *  (clear of both node discs) and the head triangle (tip on the target
 *  disc edge, wideness = 0.8 × head length — the sigma arrow shape). */
/** One complete arrow glyph: shaft + head triangle. */
export interface ArrowGeom {
	shaftFrom: Pt;
	shaftTo: Pt;
	tip: Pt;
	left: Pt;
	right: Pt;
}

export function arrowGeometry(
	a: Pt,
	b: Pt,
	fromRadius: number,
	toRadius: number,
	headLength: number,
): ArrowGeom | null {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const len = Math.hypot(dx, dy);
	if (len < 1e-6) return null; // degenerate (coincident) — skip
	const ux = dx / len;
	const uy = dy / len;
	const tip = { x: b.x - ux * toRadius, y: b.y - uy * toRadius };
	const base = { x: tip.x - ux * headLength, y: tip.y - uy * headLength };
	const halfW = 0.4 * headLength;
	return {
		shaftFrom: { x: a.x + ux * fromRadius, y: a.y + uy * fromRadius },
		shaftTo: base,
		tip,
		left: { x: base.x - uy * halfW, y: base.y + ux * halfW },
		right: { x: base.x + uy * halfW, y: base.y - ux * halfW },
	};
}


// ─── Canvas text helpers (ported verbatim) ─────────────────────────────────

/** "#rrggbb" + alpha → "rgba(...)". */
function rgbaFromHex(hex: string, alpha: number): string {
	const r = Number.parseInt(hex.slice(1, 3), 16);
	const g = Number.parseInt(hex.slice(3, 5), 16);
	const b = Number.parseInt(hex.slice(5, 7), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Word-wrap for canvas text. Never truncates: overlong single words are
 *  hard-broken by character so no line ever exceeds maxWidth. */
function wrapLabel(context: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
	const lines: string[] = [];
	for (const word of text.split(/\s+/).filter(Boolean)) {
		const last = lines.length > 0 ? lines[lines.length - 1]! : null;
		if (last !== null) {
			const joined = `${last} ${word}`;
			if (context.measureText(joined).width <= maxWidth) {
				lines[lines.length - 1] = joined;
				continue;
			}
		}
		let chunk = "";
		for (const char of graphemes(word)) {
			if (chunk && context.measureText(`${chunk}${char}`).width > maxWidth) {
				lines.push(chunk);
				chunk = char;
			} else {
				chunk += char;
			}
		}
		if (chunk) lines.push(chunk);
	}
	return lines;
}

/** World-unit sizes for the label pass, derived once per geometry build. */
interface WorldSizes {
	nodeR: number; // node disc radius, world units
	glowOuter: number; // hover halo outer radius, world units
	labelSize: number; // node label font, world units
	labelGap: number; // node edge → first label line, world units
}

/** One drawing surface and one camera for every graph layer. */

// ─── The renderer ───────────────────────────────────────────────────────────

interface IndexedNode extends Pt { node: CanvasNode; order: number }
interface IndexedEdge extends GraphBox { edge: CanvasEdge }
export interface CanvasRoute {
	nodes: ReadonlySet<string>;
	edges: ReadonlyMap<string, ReadonlySet<string>>;
	current: string | null;
	target: string;
}

const ROUTE_BACKGROUND_ALPHA = 0.15;

interface NodeBatch {
	dimmed: boolean;
	path: Path2D;
	ring: Path2D;
	mark: Path2D;
	learn?: NodeLearnState;
	highlighted: boolean;
}

interface EdgePaths { shafts: Path2D; heads: Path2D }
const edgePaths = (): EdgePaths => ({ shafts: new Path2D(), heads: new Path2D() });
interface LabelPlacement { node: CanvasNode; priority: number }

export class GraphCanvasRenderer {
	private canvas: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private callbacks: RendererCallbacks;
	private zoomBehavior: ZoomBehavior<HTMLCanvasElement, unknown>;
	private transform: ZoomTransform = zoomIdentity;
	private focusFrame = 0;
	private learningPulse?: { id: string; start: number };
	/** Set once the first fit happens; the camera then survives setData. */
	private hasFit = false;
	/** Last-synced CSS size — the resize anchor computes the world point
	 *  under the PRE-resize viewport center from these (ResizeObserver
	 *  callbacks already see the NEW size in clientWidth/Height). */
	private viewW = 0;
	private viewH = 0;
	/** The k that frames the whole graph — the label-gate's "1×". */
	private kFit = 1;
	/** World-space bounds of the current nodes — fit() and the resize-time
	 *  kFit refresh share it (computed once per setData, not per resize). */
	private worldBBox: { minX: number; maxX: number; minY: number; maxY: number } | null = null;

	private data: CanvasData | null = null;
	/** id -> node for the current data (avoids O(n^2) scans). */
	private nodeById = new Map<string, CanvasNode>();
	private settings: GraphRenderSettings | null = null;
	private visible: ReadonlySet<string> | null = null;

	// Explicit tuning changes use the whole-graph simulation. Node drags move
	// directly and settle only the adjacent nodes before committing.
	private sim: Simulation<LayoutNode, SimulationLinkDatum<LayoutNode>> | null = null;
	private simActive = false;
	private physicsInitialized = false;
	private dragId: string | null = null;
	private dragOrigin: Pt | null = null;
	private dragged = false;
	private incident = new Map<string, CanvasEdge[]>();
	private simMoved = false; // any real movement since the last commit
	private commitTimer: ReturnType<typeof setTimeout> | null = null;

	private frameId: number | null = null;
	/** True while tick() runs: markDirty inside the loop (d3's zoom event
	 *  fires from advanceZoom) must NOT schedule — the loop schedules
	 *  itself below. Un-guarded, each glide frame leaked an extra queued
	 *  tick and draws multiplied per displayed frame (20fps zoom bug). */
	private inTick = false;

	// Hover transition: fade 0 = resting, 1 = fully hovered; the animating
	// flag keeps the loop scheduled until the fade settles (then rAF stops).
	private hoverId: string | null = null;
	/** The node the glow is drawn on. OUTLIVES hoverId on hover-out so the
	 *  fade has something to draw (hoverId nulls instantly; without this
	 *  the glow popped off in one frame instead of fading). Cleared when
	 *  the outgoing fade completes. */
	private hoverNode: CanvasNode | null = null;
	private hoverFade = 0;
	private hoverFrom = 0;
	private hoverTarget = 0;
	private hoverStart = 0;
	// Smooth wheel zoom: wheel events accumulate a target scale (cursor-
	// anchored); each tick eases the camera toward it instead of jumping.
	private zoomTarget: { k: number; x: number; y: number } | null = null;
	/** Clock for frame-rate-independent easing (updated every tick). */
	private lastTickAt = 0;
	private animating = false;

	private resizeObserver: ResizeObserver;
	private downPos: Pt | null = null;

	// ── Cached world geometry ─────────────────────────────────────────────
	// Everything above is drawn per frame; everything below is derived from
	// data+visibility+settings+kFit and rebuilt ONLY when one of those
	// changes (geoVersion). Camera moves just re-rasterize the same paths.
	private geoVersion = 0; // bump = geometry inputs changed
	private builtVersion = -1; // version the cache was built at
	private points = graphPointIndex<IndexedNode>([]);
	private edges = graphBoxIndex<IndexedEdge>([]);
	private viewportRaster: { canvas: HTMLCanvasElement; bounds: GraphBox; k: number; dpr: number; batch: GraphCanvasRenderer["visibleBatches"] } | null = null;
	private route: CanvasRoute | null = null;
	private visibleBatches: { bounds: GraphBox; nodes: Map<string, NodeBatch>; quiet: EdgePaths; powered: EdgePaths; route: EdgePaths } | null = null;
	private regionCanvas: HTMLCanvasElement | null = null;
	/** World rect the bitmap covers (drawImage target coords). */
	private regionRect: { minX: number; minY: number; w: number; h: number } | null = null;
	/** Region labels: cluster centroid + hue, computed at splat build. */
	private regionMeta: { id: string; label: string | null; lines: string[] | null; cx: number; cy: number; hue: number }[] = [];
	private regionView: GraphRegionMode = "hierarchy";
	private regionEnvelopes: { version: number; view: GraphRegionMode; tiles: RegionEnvelope[] } | null = null;
	private continentMeta: { id: string; label: string; cx: number; cy: number; bounds: GraphBox; hue: number; count: number; plateCount: number }[] = [];
	private plateMeta: { id: string; continentId: string; label: string; cx: number; cy: number; bounds: GraphBox; hue: number; count: number }[] = [];
	private showAnalogies = true;
	private selectedAnalogyId: string | null = null;
	private hoverAnalogyId: string | null = null;
	private regionTuning: RegionTuning = DEFAULT_REGION_TUNING;
	private physicsTuning: PhysicsTuning = DEFAULT_PHYSICS_TUNING;
	/** Gravity center for the live sim (graph bbox centroid at setData). */
	private simCenter: Pt = { x: 0, y: 0 };
	private regionBuiltVersion = -1;
	private frameCount = 0; // draw counter for the live-sim splat throttle
	private labelMetrics = new Map<string, { lines: string[]; width: number }>();
	private labels: LabelPlacement[] = [];
	private labelFontSize = 0;
	private labelsDirty = true;
	private labelsTimer: ReturnType<typeof setTimeout> | undefined;
	private cameraMoving = false;
	private selectedId: string | null = null;
	private searchIds: ReadonlySet<string> | null = null;
	private chainIds: ReadonlySet<string> | null = null;
	private world: WorldSizes = { nodeR: 0, glowOuter: 0, labelSize: 0, labelGap: 0 };
	private terrainEnabled = false;
	private memoryWeakness = false;
	private overview = { mode: "nodes" as GraphOverviewMode, count: 0, shown: false };
	private backdrop?: CanvasRenderingContext2D | null;
	private gpu?: GraphWebGL;
	private gpuSurface?: HTMLCanvasElement;
	private gpuDataDirty = true;
	private wasGpuVisible = false;
	private motionMap?: { image: HTMLCanvasElement; x: number; y: number; scale: number };
	private perspective = false;
	private tilt = 0.96;
	private yaw = -0.45;
	private tiltDrag: { x: number; y: number; angle: number; yaw: number } | null = null;
	private terrainStates = new Map<string, NodeTerrainState>();
	private highlightedIds: ReadonlySet<string> | null = null;
	private terrainBitmap: TerrainBitmap | null = null;
	private terrainLayer = new TerrainLayer(() => this.markDirty());
	private terrainDirty = true;
	private projection: TerrainProjection = { centerX: 0, centerY: 0, lift: 140, angle: 0, yaw: 0 };

	constructor(
		canvas: HTMLCanvasElement,
		callbacks: RendererCallbacks,
		/** The caller's persisted camera (view state — localStorage): when
		 *  present it REPLACES the first-open fit; the graph opens exactly
		 *  where the user left it (2026-09-15: a default zoom exists only
		 *  on first open, ever). Invalid shapes fall back to fit. */
		initialCamera?: { k: number; x: number; y: number } | null,
		surfaces?: { backdrop: HTMLCanvasElement; gpu: HTMLCanvasElement },
	) {
		this.canvas = canvas;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("2d context unavailable");
		this.ctx = ctx;
		this.callbacks = callbacks;
		if (surfaces) {
			this.backdrop = surfaces.backdrop.getContext("2d");
			this.gpuSurface = surfaces.gpu;

		}

		// d3-zoom owns pan / wheel zoom-to-cursor / touch pinch; every
		// transform change just marks dirty (draws happen in OUR loop).
		this.zoomBehavior = zoom<HTMLCanvasElement, unknown>()
			.scaleExtent([0.02, 40])
			.on("start", () => { this.cameraMoving = true; })
			.on("end", () => { this.cameraMoving = false; this.deferLabels(); })
			.on("zoom", ({ transform }) => {
				this.transform = transform;
				this.markDirty();
				// The transform doubles as the persistence payload (view state).
				this.callbacks.onCameraMove(transform);
			});
		select(canvas)
			.call(this.zoomBehavior)
			// No surprise dblclick-zoom (sigma had none).
			.on("dblclick.zoom", null)
			// Wheel is OURS now: d3's instant per-notch jump felt janky; the
			// eased glide below replaces it (pan and pinch stay d3's).
			.on("wheel.zoom", null);

		canvas.addEventListener("wheel", this.onWheel, { passive: false });
		canvas.addEventListener("pointermove", this.onPointerMove);
		canvas.addEventListener("pointerdown", this.onPointerDown);
		canvas.addEventListener("pointerup", this.onPointerUp);
		canvas.addEventListener("pointercancel", this.onPointerCancel);
		canvas.addEventListener("pointerleave", this.onPointerLeave);
		// Right-click → the caller's context menu (node interlude). Always
		// preventDefault: the native menu on a full-bleed custom canvas is
		// never useful; the caller decides what (if anything) opens.
		canvas.addEventListener("contextmenu", this.onContextMenu);

		// The persisted camera: replace the default with wherever the user
		// left the graph. Applied through the zoom behavior so d3's internal
		// state and ours agree (the same path fit() uses); hasFit so neither
		// the ResizeObserver nor setData re-fits over it.
		if (
			initialCamera &&
			typeof initialCamera.k === "number" && Number.isFinite(initialCamera.k) && initialCamera.k > 0 &&
			typeof initialCamera.x === "number" && Number.isFinite(initialCamera.x) &&
			typeof initialCamera.y === "number" && Number.isFinite(initialCamera.y)
		) {
			this.hasFit = true;
			select(canvas).call(
				this.zoomBehavior.transform,
				zoomIdentity.translate(initialCamera.x, initialCamera.y).scale(initialCamera.k),
			);
		}

		this.resizeObserver = new ResizeObserver(() => {
			// The world point under the pre-resize viewport center — the
			// visual anchor the new transform must preserve. Capture it
			// BEFORE syncSize (which updates viewW/H to the new size).
			const prevW = this.viewW;
			const prevH = this.viewH;
			const { x: tx, y: ty, k } = this.transform;
			const wx = (prevW / 2 - tx) / k;
			const wy = (prevH / 2 - ty) / k;
			this.syncSize();
			if (!this.hasFit) this.fit(); // first real size → fit once
			else {
				this.refreshFitZoom(); // the gate's "1×" is viewport-bound
				// Center-anchor (2026-09-17, owner): same world point under
				// the NEW center. Applied through the zoom behavior like every
				// camera move (d3 state, persistence, card-dismiss all agree).
				if (prevW > 0 && prevH > 0 && this.viewW > 0 && this.viewH > 0) {
					select(canvas).call(
						this.zoomBehavior.transform,
						zoomIdentity.translate(this.viewW / 2 - wx * k, this.viewH / 2 - wy * k).scale(k),
					);
				}
			}
			// Redraw SYNCHRONOUSLY: syncSize may have reallocated the backing
			// store (which clears the canvas), and during live window resizes
			// rAF is starved by relayout — a deferred draw would leave the
			// canvas blank for the whole drag (the resize-blanking bug).
			this.labelsDirty = true;
			this.draw();
		});
		this.resizeObserver.observe(canvas);
		this.syncSize();
	}

	// ── Public API ──

	setData(data: CanvasData): void {
		if (this.simMoved && this.data) this.commitPositions();
		this.terrainLayer.reset();
		this.terrainDirty = true;
		this.data = data;
		this.rebuildIncident();
		this.nodeById = new Map(data.nodes.map((n) => [n.id, n]));
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const n of data.nodes) {
			if (n.x < minX) minX = n.x;
			if (n.y < minY) minY = n.y;
			if (n.x > maxX) maxX = n.x;
			if (n.y > maxY) maxY = n.y;
		}
		this.worldBBox = { minX, maxX, minY, maxY };
		if (!this.hasFit && data.nodes.length > 0) this.fit();
		// The camera may be user-restored (constructor initialCamera) — the
		// gate's "1×" reference still needs the fresh bbox's fit zoom.
		else this.refreshFitZoom();
		// Rebuild the live sim around the fresh nodes. New data means the
		// server spoke (merge or refetch); any pending commit is moot and
		// the graph is at rest until the next drag.
		if (this.commitTimer) {
			clearTimeout(this.commitTimer);
			this.commitTimer = null;
		}
		this.simActive = false;
		this.dragId = null;
		this.simMoved = false;
		this.sim = null;
		this.dragged = false;
		this.simCenter = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
		this.geoVersion++; // new data → rebuild world geometry
		this.markDirty();
	}

	setSettings(settings: GraphRenderSettings): void {
		this.settings = settings;
		this.geoVersion++; // sizes/wrap width changed → rebuild geometry
		this.markDirty();
	}

	/** Dev tuning for region rendering (session-only, never persisted):
	 *  invalid numbers fall back to defaults — the number inputs can be
	 *  emptied while typing. Forces a region bitmap rebuild. */
	setRegionTuning(input: Partial<RegionTuning>): void {
		this.regionTuning = sanitizeRegionTuning(input);
		this.regionBuiltVersion = -2; // never equals geoVersion → rebuild
		// Off switch turning off: drop the bitmap immediately so the
		// blit stops on the next frame — the rebuild itself skips all
		// compute (buildRegions).
		if (!this.regionTuning.enabled) {
			this.regionCanvas = null;
			this.regionRect = null;
		}
		this.markDirty();
	}

	setRegionView(mode: GraphRegionMode): void {
		if (this.regionView === mode) return;
		this.regionView = mode;
		this.regionBuiltVersion = -2;
		this.markDirty();
	}

	setAnalogyDisplay(show: boolean, selectedId: string | null): void {
		if (this.showAnalogies === show && this.selectedAnalogyId === selectedId) return;
		this.showAnalogies = show;
		this.selectedAnalogyId = selectedId;
		this.markDirty();
	}

	focusBounds(bounds: GraphBox, options?: { minZoomRatio?: number; pad?: number }): void {
		const { viewW: width, viewH: height } = this;
		if (width < 10 || height < 10) return;
		const pad = options?.pad ?? 88;
		const fitted = fitTransform(bounds, width, height, pad);
		const minK = options?.minZoomRatio ? this.kFit * options.minZoomRatio : fitted.k;
		const k = Math.min(40, Math.max(fitted.k, minK));
		this.focusCamera(
			width / 2 - ((bounds.minX + bounds.maxX) / 2) * k,
			height / 2 - ((bounds.minY + bounds.maxY) / 2) * k,
			k,
		);
	}

	/** Applying starting settings keeps the saved view fixed. A user's later
	 *  tuning change deliberately reshapes the map. */
	setPhysicsTuning(input: Partial<PhysicsTuning>): void {
		const next = sanitizePhysicsTuning(input);
		const changed = (Object.keys(next) as (keyof PhysicsTuning)[]).some((key) => next[key] !== this.physicsTuning[key]);
		this.physicsTuning = next;
		if (this.physicsInitialized && changed && !this.dragId) {
			this.buildSim();
			if (this.sim) {
				this.sim.alpha(1);
				this.simActive = true;
				this.markDirty();
			}
		}
		this.physicsInitialized = true;
	}

	/** Label-only channel (rename-shuffle fix, 2026-09-23): live
	 *  cluster-label updates with NO setData. The rename path used to
	 *  build a fresh snapshot object, which flowed setData → geometry
	 *  rebuild — and the rebuild treats the last-fetched ledger as
	 *  authoritative and cancels any pending drag commit, so a rename
	 *  visibly rewound the whole graph whenever display had drifted
	 *  (recent drag, mid-anneal, physics re-anneal). This channel touches
	 *  ONLY label text: the region meta the draw pass reads plus the
	 *  data-side cluster record (so the next geometry rebuild —
	 *  visibility/settings/size — keeps the fresh label). Nodes, the
	 *  sim, positions, and the pending commit are never touched. */
	setClusterLabels(labels: ReadonlyMap<string, string | null>): void {
		const data = this.data;
		if (!data) return;
		const settings = this.settings;
		// No settings yet → nothing is drawn; patch the data side only and
		// let the next build derive the wrap (same guard the build uses).
		if (!settings) {
			applyClusterLabels(data.clusters, [], labels, REGION_LABEL_MAX_WIDTH, REGION_LABEL_MAX_LINES, () => 0);
			return;
		}
		const ctx = this.ctx;
		const prevFont = ctx.font;
		ctx.font = `${LABEL_WEIGHT} ${settings.clusterLabelSize}px ${data.fontFamily}`;
		const changed = applyClusterLabels(
			data.clusters,
			this.regionMeta,
			labels,
			REGION_LABEL_MAX_WIDTH,
			REGION_LABEL_MAX_LINES,
			(s) => ctx.measureText(s).width,
		);
		ctx.font = prevFont;
		if (changed) this.markDirty();
	}

	setVisible(visible: ReadonlySet<string> | null): void {
		if (visible === this.visible || (visible && this.visible && visible.size === this.visible.size
			&& [...visible].every((id) => this.visible!.has(id)))) return;
		this.visible = visible;
		this.terrainLayer.reset();
		this.terrainDirty = true;
		this.geoVersion++; // member visibility changes hulls + paths
		this.markDirty();
	}

	setOverview(mode: GraphOverviewMode, count: number): void {
		this.overview.mode = mode;
		this.overview.count = count;
		this.markDirty();
	}

	focusRegion(bounds: GraphBox): void {
		const { viewW: width, viewH: height } = this;
		const fitted = fitTransform(bounds, width, height, 80);
		const threshold = overviewZoom(this.overview.count, width, height);
		const k = Math.min(40, Math.max(fitted.k, this.kFit * Math.max(1.6, threshold * 1.16)));
		this.focusCamera(width / 2 - (bounds.minX + bounds.maxX) / 2 * k,
			height / 2 - (bounds.minY + bounds.maxY) / 2 * k, k);
	}

	setTerrain(enabled: boolean, perspective: boolean, memoryWeakness = false): void {
		const toggled3D = this.perspective !== perspective;
		this.terrainEnabled = enabled;
		this.memoryWeakness = memoryWeakness;
		this.perspective = perspective;
		this.terrainLayer.reset();
		this.terrainDirty = true;
		this.geoVersion++;
		if (toggled3D && this.hasFit) {
			const dy = perspective ? 68 : -68;
			const next = zoomIdentity
				.translate(this.transform.x, this.transform.y + dy)
				.scale(this.transform.k);
			select(this.canvas).call(this.zoomBehavior.transform, next);
		}
		this.markDirty();
	}

	setRoute(route: CanvasRoute | null): void {
		this.route = route;
		this.gpuDataDirty = true;
		this.visibleBatches = null;
		this.labelsDirty = true;
		this.markDirty();
	}

	setHighlightedNodes(ids: ReadonlySet<string> | null): void {
		this.highlightedIds = ids && ids.size > 0 ? ids : null;
		this.gpuDataDirty = true;
		this.visibleBatches = null;
		this.markDirty();
	}

	setLabelPriorities(selected: string | null, search: ReadonlySet<string> | null, chain: ReadonlySet<string> | null): void {
		if (this.selectedId !== selected) this.gpuDataDirty = true;
		this.selectedId = selected;
		this.searchIds = search;
		this.chainIds = chain;
		this.visibleBatches = null;
		this.labelsDirty = true;
		this.markDirty();
	}

	rotatePerspective(deltaYaw: number, deltaTilt = 0): { tilt: number; yaw: number } {
		this.yaw = ((this.yaw + deltaYaw + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
		this.tilt = Math.max(0.35, Math.min(1.22, this.tilt + deltaTilt));
		this.terrainDirty = true;
		this.geoVersion++;
		this.markDirty();
		return { tilt: this.tilt, yaw: this.yaw };
	}

	resetPerspective(): { tilt: number; yaw: number } {
		this.tilt = 0.96;
		this.yaw = -0.45;
		this.terrainDirty = true;
		this.geoVersion++;
		this.markDirty();
		return { tilt: this.tilt, yaw: this.yaw };
	}

	getPerspectiveAngles(): { tilt: number; yaw: number } {
		return { tilt: this.tilt, yaw: this.yaw };
	}

	setNodeTerrain(states: Map<string, NodeTerrainState>): void {
		if (states.size === this.terrainStates.size && [...states].every(([id, state]) => {
			const previous = this.terrainStates.get(id);
			return previous !== undefined && state.level === previous.level && state.elevation === previous.elevation
				&& state.retrievability === previous.retrievability && state.powered === previous.powered && state.learn?.stage === previous.learn?.stage
				&& state.learn?.brightness === previous.learn?.brightness && state.learn?.dueRing === previous.learn?.dueRing
				&& state.learn?.struggling === previous.learn?.struggling && state.learn?.masteredGold === previous.learn?.masteredGold;
		})) return;
		if (states.size !== this.terrainStates.size || [...states].some(([id, state]) =>
			state.elevation !== this.terrainStates.get(id)?.elevation || (this.memoryWeakness && (
				state.retrievability !== this.terrainStates.get(id)?.retrievability ||
				state.learn?.dueRing !== this.terrainStates.get(id)?.learn?.dueRing ||
				state.learn?.struggling !== this.terrainStates.get(id)?.learn?.struggling)))) {
			this.terrainLayer.reset();
			this.terrainDirty = true;
			this.geoVersion++;
		}
		this.terrainStates = states;
		this.gpuDataDirty = true;
		this.visibleBatches = null;
		this.markDirty();
	}

	setEdges(edges: CanvasEdge[]): void {
		const data = this.data!;
		if (edges.length === data.edges.length && edges.every((edge, i) =>
			edge.from === data.edges[i]!.from && edge.to === data.edges[i]!.to)) return;
		data.edges = edges;
		this.rebuildIncident();
		this.geoVersion++;
		this.markDirty();
	}

	private projected(node: { id: string; x: number; y: number }): Pt {
		if (!this.perspective) return node;
		return projectTerrainPoint({ ...node, elevation: this.terrainStates.get(node.id)?.elevation ?? 0 }, this.projection);
	}

	/** Frame the whole graph (padding included). Keeps the camera on later
	 *  setData calls — call fit() only for an explicit re-frame (the
	 *  first-ever open; afterwards the caller-persisted camera wins). */
	fit(): void {
		if (!this.data || this.data.nodes.length === 0 || !this.worldBBox) return;
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (w < 10 || h < 10) return; // layout not ready yet; the ResizeObserver retries
		const topInset = Math.min(w < 640 ? 104 : 124, Math.max(40, h * 0.22));
		const t = fitTransformWithInsets(this.worldBBox, w, h, { top: topInset, bottom: 56, left: 40, right: 40 });
		this.kFit = t.k;
		this.hasFit = true;
		select(this.canvas).call(
			this.zoomBehavior.transform,
			zoomIdentity.translate(t.x, t.y).scale(t.k),
		);
	}

	/** Refresh the label-gate's "1×" reference from the current bbox +
	 *  viewport. kFit feeds ONLY zoomRatioOf now (the 2026-09-15 pivot
	 *  removed it from geometry) — so this never touches geoVersion. */
	private refreshFitZoom(): void {
		if (!this.worldBBox) return;
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		if (w >= 10 && h >= 10) {
			const topInset = Math.min(w < 640 ? 104 : 124, Math.max(40, h * 0.22));
			this.kFit = fitTransformWithInsets(this.worldBBox, w, h, { top: topInset, bottom: 56, left: 40, right: 40 }).k;
		}
	}

	pulseNode(id: string) {
		if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		this.learningPulse = { id, start: performance.now() };
		this.markDirty();
	}

	getCamera() {
		const { x, y, k } = this.transform;
		return { x, y, k };
	}

	focusNode(id: string, reservedWidth: number, reservedHeight: number) {
		const node = this.nodeById.get(id);
		if (!node) return;
		const { k } = this.transform;
		this.focusCamera((this.viewW - reservedWidth) / 2 - node.x * k,
			(this.viewH - reservedHeight) / 2 - node.y * k, k);
	}

	fitRoute(ids: ReadonlySet<string>) {
		const points = [...ids].flatMap((id) => {
			const node = this.nodeById.get(id);
			return node ? [node] : [];
		});
		if (points.length < 2 || this.viewW < 100 || this.viewH < 300) return;
		const xs = points.map(({ x }) => x), ys = points.map(({ y }) => y);
		const bounds = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
		const { x, y, k } = fitTransform(bounds, this.viewW, this.viewH - 230, 42);
		this.focusCamera(x, y + 75, k);
	}

	private focusCamera(x: number, y: number, k: number) {
		cancelAnimationFrame(this.focusFrame);
		this.zoomTarget = null;
		const from = this.getCamera();
		const start = performance.now();
		const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
		const step = (now: number) => {
			const progress = reduce ? 1 : Math.min(1, Math.max(0, (now - start) / 240));
			const t = 1 - (1 - progress) ** 3;
			select(this.canvas).call(this.zoomBehavior.transform,
				zoomIdentity.translate(from.x + (x - from.x) * t, from.y + (y - from.y) * t).scale(from.k + (k - from.k) * t));
			this.focusFrame = progress < 1 ? requestAnimationFrame(step) : 0;
			if (!this.focusFrame) this.deferLabels();
		};
		this.focusFrame = requestAnimationFrame(step);
	}

	destroy(): void {
		this.gpu?.destroy();
		cancelAnimationFrame(this.focusFrame);
		this.terrainLayer.reset();
		if (this.frameId !== null) cancelAnimationFrame(this.frameId);
		if (this.commitTimer) clearTimeout(this.commitTimer);
		if (this.labelsTimer) clearTimeout(this.labelsTimer);
		this.commitPositions();
		this.sim = null;
		this.simActive = false;
		this.dragId = null;
		this.resizeObserver.disconnect();
		select(this.canvas).on(".zoom", null);
		this.canvas.removeEventListener("wheel", this.onWheel);
		this.canvas.removeEventListener("pointermove", this.onPointerMove);
		this.canvas.removeEventListener("pointerdown", this.onPointerDown);
		this.canvas.removeEventListener("pointerup", this.onPointerUp);
		this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
		this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
		this.canvas.removeEventListener("contextmenu", this.onContextMenu);
		this.canvas.style.cursor = "";
	}

	// ── Event handlers (state mutation only — never draw) ──

	/** Wheel: accumulate the zoom target; the camera GLIDES toward it in the
	 *  tick loop (cursor-anchored). Sensitivity formula is d3-zoom's own. */
	private onWheel = (e: WheelEvent) => {
		cancelAnimationFrame(this.focusFrame);
		e.preventDefault();
		const delta = -e.deltaY * (e.deltaMode === 1 ? 0.05 : e.deltaMode ? 1 : 0.002);
		const { x, y } = this.eventPos(e);
		const current = this.zoomTarget?.k ?? this.transform.k;
		// Must stay inside the zoomBehavior's scaleExtent [0.02, 40].
		const k = Math.min(Math.max(current * Math.exp(delta), 0.02), 40);
		this.zoomTarget = { k, x, y };
		// Fresh easing clock so the glide starts gentle, never half-done.
		this.lastTickAt = performance.now();
		this.markDirty();
	};

	private onPointerMove = (e: PointerEvent) => {
		const pos = this.eventPos(e);
		if (this.tiltDrag) {
			this.tilt = Math.max(0.35, Math.min(1.22, this.tiltDrag.angle + (pos.y - this.tiltDrag.y) * 0.006));
			this.yaw = this.tiltDrag.yaw + (pos.x - this.tiltDrag.x) * 0.006;
			this.terrainDirty = true;
			this.geoVersion++;
			this.markDirty();
			return;
		}
		if (this.dragId) {
			const node = this.nodeById.get(this.dragId)!;
			if (!this.dragged && Math.hypot(pos.x - this.dragOrigin!.x, pos.y - this.dragOrigin!.y) <= CLICK_SLOP) return;
			if (!this.dragged) {
				this.dragged = true;
				this.geoVersion++; // move the dragged node and its edges into the live overlay
			}
			const { x: tx, y: ty, k } = this.transform;
			node.x = (pos.x - tx) / k;
			node.y = (pos.y - ty) / k;
			this.simMoved = true;
			this.markDirty();
			return;
		}
		const node = this.pickAt(pos.x, pos.y);
		if ((node?.id ?? null) !== this.hoverId) {
			this.setHover(node?.id ?? null);
			this.callbacks.onHover?.(node?.id ?? null, pos);
		}
		const bridge = node ? null : this.pickAnalogyAt(pos.x, pos.y);
		const nextBridgeId = bridge?.id ?? null;
		if (nextBridgeId !== this.hoverAnalogyId) {
			this.hoverAnalogyId = nextBridgeId;
			this.markDirty();
		}
		this.canvas.style.cursor = node || bridge ? "pointer" : "";
	};

	private onPointerDown = (e: PointerEvent) => {
		cancelAnimationFrame(this.focusFrame);
		// Primary button only (owner, polish round): a right-press must not
		// pin the node — right-click belongs to the context menu alone, and
		// the right-pointerup must never read as a click (the detail card
		// used to open under the menu).
		if (e.button !== 0) return;
		const pos = this.eventPos(e);
		const node = this.pickAt(pos.x, pos.y);
		if (this.perspective) {
			this.downPos = pos;
			if (!node) this.tiltDrag = { x: pos.x, y: pos.y, angle: this.tilt, yaw: this.yaw };
			e.preventDefault();
			this.canvas.setPointerCapture(e.pointerId);
			return;
		}
		if (node) {
			// Cancel the compatibility mousedown so the canvas stays put during a node drag.
			e.preventDefault();
			this.canvas.setPointerCapture(e.pointerId);
			this.dragId = node.id;
			this.dragOrigin = pos;
			this.dragged = false;
			this.simActive = false;
			this.zoomTarget = null;
			this.canvas.style.cursor = "grabbing";
			return;
		}
		this.downPos = pos;
		this.zoomTarget = null; // a pan takes over — cancel any zoom glide
	};

	private onPointerUp = (e: PointerEvent) => {
		if (e.button !== 0) return; // right-click is context-menu territory
		if (this.perspective) {
			this.tiltDrag = null;
			this.canvas.releasePointerCapture(e.pointerId);
		}
		// Node press ending: click (no slop) → select; drag → release-and-relax.
		if (this.dragId) {
			const id = this.dragId;
			const moved = this.dragged;
			if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
			this.endDrag();
			if (!moved) this.callbacks.onSelect(id, this.eventPos(e));
			return;
		}
		if (!this.downPos) return;
		const pos = this.eventPos(e);
		const moved = Math.hypot(pos.x - this.downPos.x, pos.y - this.downPos.y);
		this.downPos = null;
		if (moved > CLICK_SLOP) return; // that was a drag (pan), not a click
		const node = this.pickAt(pos.x, pos.y);
		if (node) {
			this.callbacks.onSelect(node.id, pos);
			return;
		}
		const bridge = this.pickAnalogyAt(pos.x, pos.y);
		if (bridge) {
			this.callbacks.onSelectAnalogy?.(bridge, pos);
			return;
		}
		this.callbacks.onStageClick();
	};

	private onPointerCancel = () => {
		this.downPos = null;
		this.tiltDrag = null;
		if (this.dragId) this.endDrag();
	};

	private endDrag(): void {
		const id = this.dragId!;
		this.dragId = null;
		this.dragOrigin = null;
		this.canvas.style.cursor = "";
		if (!this.dragged) return;
		this.dragged = false;
		this.relaxNeighbors(id);
		this.geoVersion++;
		this.terrainDirty = true;
		this.scheduleCommit();
		this.markDirty();
	}

	/** Right-click: pick the node under the pointer, hand the position to
	 *  the caller (empty stage = null — the caller closes any open menu). */
	private onContextMenu = (e: MouseEvent) => {
		e.preventDefault();
		const pos = this.eventPos(e);
		const node = this.pickAt(pos.x, pos.y);
		this.callbacks.onContext(node?.id ?? null, pos);
	};

	private onPointerLeave = () => {
		this.callbacks.onHover?.(null, { x: 0, y: 0 });
		if (this.tiltDrag) return;
		if (this.dragId) return; // pointer capture keeps the drag alive
		this.downPos = null;
		this.setHover(null);
	};

	// ── Internals ──

	private eventPos(e: { clientX: number; clientY: number }): Pt {
		const rect = this.canvas.getBoundingClientRect();
		return { x: e.clientX - rect.left, y: e.clientY - rect.top };
	}

	private pickAt(px: number, py: number): CanvasNode | null {
		if (this.overview.shown) return null;
		if (!this.data || !this.settings) return null;
		const { x: tx, y: ty, k } = this.transform;
		const x = (px - tx) / k, y = (py - ty) / k;
		const radius = this.settings.nodeSize * (this.terrainStates.size > 0 ? 1.45 : 1) + PICKING_PAD / k;
		let nearest: IndexedNode | undefined;
		let distance = radius * radius;
		this.ensureGeometry();
		this.points({ minX: x - radius, maxX: x + radius, minY: y - radius, maxY: y + radius }, (point) => {
			const d = (point.x - x) ** 2 + (point.y - y) ** 2;
			if (d < distance || (d === distance && (!nearest || point.order > nearest.order))) {
				nearest = point;
				distance = d;
			}
		});
		return nearest?.node ?? null;
	}

	private analogyCurveOf(bridge: GraphAnalogyBridge): { a: Pt; b: Pt; ctrl: Pt; mid: Pt } | null {
		const na = this.nodeById.get(bridge.from);
		const nb = this.nodeById.get(bridge.to);
		if (!na || !nb || !this.isVisible(na.id) || !this.isVisible(nb.id)) return null;
		const a = this.projected(na);
		const b = this.projected(nb);
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const dist = Math.hypot(dx, dy);
		if (dist < 1e-3) return null;
		// Deterministic bow perpendicular to segment so parallel bridges separate gently
		const sign = (bridge.id.charCodeAt(bridge.id.length - 1) ?? 0) % 2 === 0 ? 1 : -1;
		const bow = Math.min(280, Math.max(54, dist * 0.16)) * sign;
		const nx = -dy / dist;
		const ny = dx / dist;
		const ctrl = { x: (a.x + b.x) / 2 + nx * bow, y: (a.y + b.y) / 2 + ny * bow };
		const mid = {
			x: 0.25 * a.x + 0.5 * ctrl.x + 0.25 * b.x,
			y: 0.25 * a.y + 0.5 * ctrl.y + 0.25 * b.y,
		};
		return { a, b, ctrl, mid };
	}

	private pickAnalogyAt(px: number, py: number): GraphAnalogyBridge | null {
		if (this.overview.shown || !this.showAnalogies || !this.data?.analogyBridges?.length) return null;
		const { x: tx, y: ty, k } = this.transform;
		const wx = (px - tx) / k;
		const wy = (py - ty) / k;
		const hitCurveDist = 11 / k;
		const hitBadgeW = 76 / k;
		const hitBadgeH = 16 / k;
		let best: GraphAnalogyBridge | null = null;
		let bestDist = Infinity;
		for (const bridge of this.data.analogyBridges) {
			const curve = this.analogyCurveOf(bridge);
			if (!curve) continue;
			if (Math.abs(wx - curve.mid.x) <= hitBadgeW && Math.abs(wy - curve.mid.y) <= hitBadgeH) {
				return bridge;
			}
			for (let s = 1; s < 16; s++) {
				const t = s / 16;
				const mt = 1 - t;
				const qx = mt * mt * curve.a.x + 2 * mt * t * curve.ctrl.x + t * t * curve.b.x;
				const qy = mt * mt * curve.a.y + 2 * mt * t * curve.ctrl.y + t * t * curve.b.y;
				const d = Math.hypot(wx - qx, wy - qy);
				if (d <= hitCurveDist && d < bestDist) {
					bestDist = d;
					best = bridge;
				}
			}
		}
		return best;
	}

	private setHover(nodeId: string | null): void {
		if (nodeId === this.hoverId && this.hoverTarget === (nodeId ? 1 : 0)) return;
		this.hoverId = nodeId;
		// Hover-out deliberately KEEPS hoverNode: the glow must fade out
		// from the last hovered node, not vanish with the id.
		if (nodeId) this.hoverNode = this.nodeById.get(nodeId) ?? null;
		// Rebase the animation from the CURRENT fade: rapid hover toggles
		// glide instead of snapping (ported from the sigma-era behavior).
		this.hoverFrom = this.hoverFade;
		this.hoverTarget = nodeId ? 1 : 0;
		this.hoverStart = performance.now();
		this.animating = true;
		this.markDirty();
	}

	private markDirty(): void {
		if (this.frameId === null && !this.inTick) {
			this.frameId = requestAnimationFrame(() => {
				this.frameId = null;
				this.tick();
			});
		}
	}

	private tick(): void {
		this.inTick = true;
		try {
			const now = performance.now();
			// Clamp the dt: a long idle gap must not teleport the ease forward.
			const dt = Math.min(Math.max(now - this.lastTickAt, 8), 100);
			this.lastTickAt = now;
			const hoverAnim = this.advanceHover();
			const zoomAnim = this.advanceZoom(dt);
			const simAnim = this.advanceSim();
			if (this.learningPulse && now - this.learningPulse.start >= 680) this.learningPulse = undefined;
			this.draw();
			// Keep frames coming ONLY while an animation is in motion (hover
			// fade, zoom glide, or live physics); an idle graph schedules no
			// rAF at all.
			this.animating = hoverAnim || zoomAnim || simAnim || this.terrainLayer.fading || this.learningPulse !== undefined;
		} finally {
			this.inTick = false;
		}
		if (this.animating) {
			this.frameId = requestAnimationFrame(() => {
				this.frameId = null;
				this.tick();
			});
		}
	}

	/** One live-sim step; returns true while physics is still in motion.
	 *  Runs only while simActive (drag reheat or post-release anneal). */
	private advanceSim(): boolean {
		if (!this.sim || !this.simActive) return false;
		this.sim.tick();
		// Movement check: did any node actually move (a click-pin that
		// never reheated leaves everything exactly at rest)?
		for (const n of this.sim.nodes()) {
			if (n.vx || n.vy) {
				this.simMoved = true;
				break;
			}
		}
		this.geoVersion++; // positions changed → geometry rebuild in draw()
		// Settled (drag released long ago, alpha annealed away)?
		if (!this.dragId && this.sim.alpha() < SIM_SETTLE_ALPHA) {
			this.simActive = false;
			this.terrainDirty = true;
			this.scheduleCommit();
			return false;
		}
		return true;
	}

	/** Debounced rest-state commit. A new drag or setData cancels it. */
	private scheduleCommit(): void {
		if (this.commitTimer) clearTimeout(this.commitTimer);
		this.commitTimer = setTimeout(() => {
			this.commitTimer = null;
			this.commitPositions();
		}, COMMIT_DEBOUNCE_MS);
	}

	private commitPositions(): void {
		if (!this.data || !this.simMoved) return;
		this.simMoved = false;
		const positions: Record<string, Position> = {};
		for (const node of this.data.nodes) positions[node.id] = { x: node.x, y: node.y };
		this.callbacks.onCommit(positions);
	}

	private rebuildIncident(): void {
		this.incident.clear();
		for (const edge of this.data!.edges) {
			for (const id of [edge.from, edge.to]) {
				const edges = this.incident.get(id);
				if (edges) edges.push(edge);
				else this.incident.set(id, [edge]);
			}
		}
	}

	private relaxNeighbors(draggedId: string): void {
		const anchor = this.nodeById.get(draggedId)!;
		const nearby = new Map<string, CanvasNode>();
		for (const edge of this.incident.get(draggedId) ?? []) {
			const id = edge.from === draggedId ? edge.to : edge.from;
			const node = this.nodeById.get(id);
			if (node && id !== draggedId && this.isVisible(id)) nearby.set(id, node);
		}
		const spacing = this.physicsTuning.linkDistance;
		const strength = Math.max(0, Math.min(0.25, this.physicsTuning.linkStrength));
		for (const node of nearby.values()) {
			const dx = anchor.x - node.x, dy = anchor.y - node.y;
			const distance = Math.hypot(dx, dy);
			if (!distance) continue;
			const move = Math.max(-spacing, Math.min(spacing, distance - spacing)) * strength;
			node.x += dx / distance * move;
			node.y += dy / distance * move;
		}
	}

	private deferLabels(): void {
		if (this.labelsTimer) clearTimeout(this.labelsTimer);
		this.labelsTimer = setTimeout(() => {
			this.labelsTimer = undefined;
			this.labelsDirty = true;
			this.markDirty();
		}, LABEL_SETTLE_MS);
	}

	/** Hover fade step; returns true while still moving. */
	private advanceHover(): boolean {
		if (this.hoverFade === this.hoverTarget) return false;
		const t = Math.min((performance.now() - this.hoverStart) / HOVER_FADE_MS, 1);
		this.hoverFade = this.hoverFrom + (this.hoverTarget - this.hoverFrom) * t;
		// Outgoing fade finished — release the glow node.
		if (this.hoverTarget === 0 && this.hoverFade === 0) this.hoverNode = null;
		return t < 1;
	}

	/** Zoom glide step: ease k toward the wheel target, keeping the world
	 *  point under the cursor pinned. Frame-rate independent (exponential
	 *  approach, time constant ZOOM_EASE_MS). Returns true while gliding. */
	private advanceZoom(dt: number): boolean {
		const target = this.zoomTarget;
		if (!target) return false;
		const t = this.transform;
		const blend = 1 - Math.exp(-dt / ZOOM_EASE_MS);
		let k = t.k + (target.k - t.k) * blend;
		let done = false;
		if (Math.abs(target.k - k) / target.k < 0.002) {
			k = target.k;
			done = true;
		}
		const scale = k / t.k;
		const x = target.x - (target.x - t.x) * scale;
		const y = target.y - (target.y - t.y) * scale;
		if (done) this.zoomTarget = null;
		// Applied through d3-zoom so constraints + the zoom event (markDirty,
		// onCameraMove) fire exactly as with any other camera change.
		select(this.canvas).call(
			this.zoomBehavior.transform,
			zoomIdentity.translate(x, y).scale(k),
		);
		return !done;
	}

	/** Resize the backing store to the CSS box × devicePixelRatio; all
	 *  drawing then happens in CSS pixels through the DPR transform. */
	private syncSize(): void {
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		const dpr = window.devicePixelRatio || 1;
		const bw = Math.max(1, Math.round(w * dpr));
		const bh = Math.max(1, Math.round(h * dpr));
		for (const surface of [this.canvas, this.backdrop?.canvas, this.gpuSurface]) {
			if (surface && (surface.width !== bw || surface.height !== bh)) {
				surface.width = bw;
				surface.height = bh;
			}
		}
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.viewW = w;
		this.viewH = h;
	}

	private isVisible(id: string): boolean {
		return !this.visible || this.visible.has(id);
	}

	private viewport(pad: number): GraphBox {
		const { x, y, k } = this.transform;
		return { minX: (-pad - x) / k, minY: (-pad - y) / k,
			maxX: (this.viewW + pad - x) / k, maxY: (this.viewH + pad - y) / k };
	}

	private ensureGeometry(): void {
		if (this.builtVersion !== this.geoVersion) this.buildGeometry();
	}

	private buildGeometry(): void {
		this.builtVersion = this.geoVersion;
		const data = this.data, settings = this.settings;
		if (!data || !settings) return;
		const nodeR = settings.nodeSize;
		this.world = { nodeR, glowOuter: nodeR * GLOW_SCALE, labelSize: settings.labelSize, labelGap: LABEL_GAP };
		const live = this.dragged ? this.dragId : null;
		const points: IndexedNode[] = [];
		for (const [order, node] of data.nodes.entries()) {
			if (node.id !== live && this.isVisible(node.id) && !isImpNodeId(node.id)) points.push({ ...this.projected(node), node, order });
		}
		const edges: IndexedEdge[] = [];
		this.gpuDataDirty = true;
		if (!this.wasGpuVisible) for (const edge of data.edges) {
			if (edge.from === live || edge.to === live) continue;
			const endpoints = this.edgeEndpoints(edge);
			if (endpoints) edges.push({ ...graphSegmentBox(endpoints.a, endpoints.b, settings.arrowLength), edge });
		}
		this.points = graphPointIndex(points);
		this.edges = graphBoxIndex(edges);
		this.visibleBatches = null;
		this.labelsDirty = true;
	}

	private edgeEndpoints(edge: CanvasEdge) {
		if (!this.isVisible(edge.from) || !this.isVisible(edge.to)) return;
		const a = this.nodeById.get(edge.from), b = this.nodeById.get(edge.to);
		if (a && b) return { a: this.projected(a), b: this.projected(b) };
	}

	private appendEdge(shafts: Path2D, heads: Path2D, edge: CanvasEdge): void {
		const endpoints = this.edgeEndpoints(edge);
		if (!endpoints) return;
		const intoImp = isImpNodeId(edge.to);
		const g = arrowGeometry(endpoints.a, endpoints.b, isImpNodeId(edge.from) ? 0 : this.nodeRadius(edge.from),
			intoImp ? 0 : this.nodeRadius(edge.to), this.settings!.arrowLength);
		if (!g) return;
		shafts.moveTo(g.shaftFrom.x, g.shaftFrom.y);
		const end = intoImp ? g.tip : g.shaftTo;
		shafts.lineTo(end.x, end.y);
		if (!intoImp) {
			heads.moveTo(g.tip.x, g.tip.y);
			heads.lineTo(g.left.x, g.left.y);
			heads.lineTo(g.right.x, g.right.y);
			heads.closePath();
		}
	}

	private nodeRadius(id: string): number {
		return this.world.nodeR * graphStarRadiusFactor(this.terrainStates.get(id)?.elevation ?? 0, 0);
	}

	private uploadGpu(data: CanvasData, settings: GraphRenderSettings): void {
		const nodes = new Float32Array(data.nodes.length * 7);
		const edges = new Float32Array(settings.edgeWidth ? data.edges.length * 9 : 0);
		const live = this.dragged ? this.dragId : null;
		let n = 0, e = 0;
		for (const active of [false, true]) for (const node of data.nodes) {
			if (node.id === live || isImpNodeId(node.id) || !this.isVisible(node.id) || active !== this.nodeHighlighted(node.id)) continue;
			const learn = this.terrainStates.get(node.id)?.learn;
			nodes[n++] = node.x;
			nodes[n++] = node.y;
			nodes[n++] = this.nodeRadius(node.id) * (learn?.stage === "fog" ? 0.77 : 1);
			nodes[n++] = learn?.brightness ?? 1;
			nodes[n++] = learn ? GRAPH_STAGE[learn.stage] : 0;
			nodes[n++] = graphStarFlags(!!learn?.dueRing, !!learn?.masteredGold, !!learn?.struggling, active);
			nodes[n++] = this.route && !this.route.nodes.has(node.id) ? ROUTE_BACKGROUND_ALPHA : 1;
		}
		if (settings.edgeWidth) for (const edge of data.edges) {
			if (edge.from === live || edge.to === live) continue;
			const ends = this.edgeEndpoints(edge);
			if (!ends) continue;
			const headless = isImpNodeId(edge.to);
			const arrow = arrowGeometry(ends.a, ends.b, isImpNodeId(edge.from) ? 0 : this.nodeRadius(edge.from),
				headless ? 0 : this.nodeRadius(edge.to), headless ? 0 : settings.arrowLength);
			if (!arrow) continue;
			const { shaftFrom: from, shaftTo: to, tip, left } = arrow;
			edges[e++] = from.x; edges[e++] = from.y;
			edges[e++] = to.x; edges[e++] = to.y;
			edges[e++] = tip.x; edges[e++] = tip.y;
			edges[e++] = left.x - to.x; edges[e++] = left.y - to.y;
			edges[e++] = this.edgeStyle(edge);
		}
		this.gpu!.upload(nodes.subarray(0, n), edges.subarray(0, e));
		this.motionMap = n >= 7 * 10000 ? this.makeMotionMap(nodes, n, edges, e, data.colors) : undefined;
		this.gpuDataDirty = false;
	}

	/** Cache the entire dense map, including offscreen points. During a gesture the
	 * camera can reveal any area without resubmitting tens of thousands of quads.
	 * Picking and labels still use the live spatial index. */
	private makeMotionMap(nodes: Float32Array, n: number, edges: Float32Array, e: number, colors: CanvasColors) {
		const box = this.worldBBox!;
		const width = box.maxX - box.minX, height = box.maxY - box.minY;
		const scale = Math.min(4, 2048 / Math.max(1, width, height));
		const x = box.minX - 32 / scale, y = box.minY - 32 / scale;
		const image = this.motionMap?.image ?? document.createElement("canvas");
		image.width = Math.ceil(width * scale) + 64;
		image.height = Math.ceil(height * scale) + 64;
		const ctx = image.getContext("2d", { willReadFrequently: true })!;
		ctx.setTransform(scale, 0, 0, scale, -x * scale, -y * scale);
		ctx.lineWidth = 1 / scale;
		ctx.strokeStyle = colors.edge;
		ctx.globalAlpha = this.route ? ROUTE_BACKGROUND_ALPHA : 0.48;
		ctx.beginPath();
		for (let i = 0; i < e; i += 9) {
			ctx.moveTo(edges[i]!, edges[i + 1]!);
			ctx.lineTo(edges[i + 2]!, edges[i + 3]!);
		}
		ctx.stroke();
		for (let i = 0; i < n; i += 7) {
			const flags = nodes[i + 5]!;
			const r = Math.max(0.7 / scale, nodes[i + 2]!);
			ctx.fillStyle = flags & 8 ? (colors.dark ? "#f0a9eb" : "#942392")
				: nodes[i + 4] === 1 ? colors.edge : colors.node;
			ctx.globalAlpha = nodes[i + 6]! * Math.max(0.35, nodes[i + 3]!);
			ctx.beginPath();
			ctx.arc(nodes[i]!, nodes[i + 1]!, r, 0, Math.PI * 2);
			ctx.fill();
			if (flags & 3) {
				ctx.strokeStyle = colors.warning ?? colors.node;
				ctx.beginPath();
				ctx.arc(nodes[i]!, nodes[i + 1]!, r * (flags & 1 ? 1.55 : 1.25), 0, Math.PI * 2);
				ctx.stroke();
			}
		}
		return { image, scale, x, y };
	}

	private nodeHighlighted(id: string): boolean {
		return id === this.selectedId || this.highlightedIds?.has(id) === true;
	}

	private appendNode(batches: Map<string, NodeBatch>, node: CanvasNode, p: Pt): void {
		const learn = this.terrainStates.get(node.id)?.learn;
		const highlighted = this.nodeHighlighted(node.id);
		const dimmed = !!this.route && !this.route.nodes.has(node.id);
		const key = `${learn?.stage}:${learn?.brightness}:${learn?.dueRing}:${learn?.struggling}:${learn?.masteredGold}:${highlighted}:${dimmed}`;
		let batch = batches.get(key);
		if (!batch) batches.set(key, batch = { path: new Path2D(), ring: new Path2D(), mark: new Path2D(), learn, highlighted, dimmed });
		const radius = this.nodeRadius(node.id) * (learn?.stage === "fog" ? 0.77 : 1);
		const circle = (path: Path2D, x: number, y: number, r: number) => {
			path.moveTo(x + r, y);
			path.arc(x, y, r, 0, Math.PI * 2);
		};
		circle(batch.path, p.x, p.y, radius);
		if (learn?.dueRing || learn?.masteredGold) circle(batch.ring, p.x, p.y, radius * (learn.dueRing ? 1.38 : 1.19));
		if (learn?.struggling) circle(batch.mark, p.x + radius * 0.85, p.y - radius * 0.85, radius * 0.31);
	}

	private paintBatches(batches: Map<string, NodeBatch>, k: number, ctx = this.ctx): void {
		const colors = this.data!.colors;
		const stroke = (path: Path2D, color: string, width: number) => {
			ctx.strokeStyle = color;
			ctx.lineWidth = width / k;
			ctx.stroke(path);
		};
		for (const highlighted of [false, true]) {
			for (const { path, ring, mark, learn, highlighted: active, dimmed } of batches.values()) {
				if (active !== highlighted) continue;
				ctx.globalAlpha = dimmed ? ROUTE_BACKGROUND_ALPHA : 1;
				if (highlighted) {
					stroke(path, colors.dark ? "rgba(226, 140, 221, 0.22)" : "rgba(166, 38, 164, 0.16)", 12);
				}
				if (!learn || learn.stage !== "frontier") {
					const ink = learn?.stage === "fog" ? colors.edge : colors.node;
					const alpha = learn?.stage === "seen" ? learn.brightness * 0.52 : learn?.brightness ?? 1;
					ctx.fillStyle = rgbaFromHex(ink, alpha);
					ctx.fill(path);
				}
				if (learn?.stage === "frontier" || learn?.stage === "lit") {
					const glow = learn.stage === "lit" ? learn.brightness : 0.4;
					stroke(path, rgbaFromHex(colors.node, glow * 0.14), 1 + glow * 3);
				}
				if (learn?.stage === "frontier" || learn?.stage === "seen") {
					stroke(path, rgbaFromHex(colors.node, 0.42 + learn.brightness * 0.62), learn.stage === "seen" ? 1.55 : 1.25);
				} else if (learn?.stage === "fog") {
					stroke(path, rgbaFromHex(colors.edge, 0.30), 0.8);
				}
				if (learn?.dueRing || learn?.masteredGold) {
					stroke(ring, rgbaFromHex(colors.warning ?? colors.node, learn.dueRing ? 0.88 : 0.64), learn.dueRing ? 1.45 : 0.9);
				}
				if (learn?.struggling) {
					ctx.fillStyle = colors.error ?? colors.node;
					ctx.fill(mark);
				}
				if (highlighted) stroke(path, colors.dark ? "#f0a9eb" : "#942392", 2);
			}
		}
		ctx.globalAlpha = 1;
	}

	private appendLearningEdge(quiet: EdgePaths, powered: EdgePaths, route: EdgePaths, edge: CanvasEdge): void {
		const style = this.edgeStyle(edge);
		const paths = style === 2 ? route : style === 1 ? powered : quiet;
		this.appendEdge(paths.shafts, paths.heads, edge);
	}

	private edgeStyle(edge: CanvasEdge): number {
		if (this.route?.edges.get(edge.from)?.has(edge.to)) return 2;
		const from = this.terrainStates.get(edge.from);
		const to = this.terrainStates.get(edge.to);
		return (from?.learn?.stage === "lit" || from?.powered) && (to?.learn?.stage === "lit" || to?.powered) ? 1 : 0;
	}

	private batchesForView() {
		const view = this.viewport(20 + this.world.nodeR * 2 * this.transform.k);
		const cached = this.visibleBatches;
		if (cached && cached.bounds.minX <= view.minX && cached.bounds.maxX >= view.maxX
			&& cached.bounds.minY <= view.minY && cached.bounds.maxY >= view.maxY
			&& (cached.bounds.maxX - cached.bounds.minX) <= 2 * (view.maxX - view.minX)) return cached;
		const bounds = this.viewport(VIEWPORT_PAD + this.world.nodeR * 2 * this.transform.k);
		const nodes = new Map<string, NodeBatch>();
		const quiet = edgePaths(), powered = edgePaths(), route = edgePaths();
		this.points(bounds, (point) => this.appendNode(nodes, point.node, point));
		if (this.settings!.edgeWidth > 0) this.edges(bounds, ({ edge }) => this.appendLearningEdge(quiet, powered, route, edge));
		return this.visibleBatches = { bounds, nodes, quiet, powered, route };
	}

	private paintEdges(ctx: CanvasRenderingContext2D, quiet: EdgePaths, powered: EdgePaths, route: EdgePaths, k: number): void {
		const settings = this.settings!;
		if (!settings.edgeWidth) return;
		const colors = this.data!.colors;
		const width = (this.perspective ? settings.edgeWidth * 1.15 : settings.edgeWidth) / k;
		ctx.lineCap = "round";
		ctx.globalAlpha = this.route ? ROUTE_BACKGROUND_ALPHA : 1;
		ctx.lineWidth = width;
		ctx.strokeStyle = ctx.fillStyle = rgbaFromHex(colors.edge, this.terrainStates.size ? 0.43 : 1);
		ctx.stroke(quiet.shafts);
		ctx.fill(quiet.heads);
		ctx.lineWidth = width * 1.18;
		ctx.strokeStyle = ctx.fillStyle = rgbaFromHex(colors.node, 0.76);
		ctx.stroke(powered.shafts);
		ctx.fill(powered.heads);
		ctx.globalAlpha = 1;
		if (this.route) {
			ctx.strokeStyle = ctx.fillStyle = rgbaFromHex(colors.node, 0.88);
			ctx.lineWidth = Math.max(1.7 / k, width * 1.35);
			ctx.stroke(route.shafts);
			ctx.fill(route.heads);
		}
	}

	private paintStationary(k: number, dpr: number, moving: boolean): void {
		const { ctx, data } = this;
		const batch = this.batchesForView();
		if (data!.nodes.length < 1200 || this.simActive || this.perspective) {
			this.paintEdges(ctx, batch.quiet, batch.powered, batch.route, k);
			this.paintBatches(batch.nodes, k);
			return;
		}
		// Rasterize only the visible stationary geometry. A small overscan lets panning and
		// dragging reuse the pixels. A zoom repaints at its final scale for sharp edges.
		const raster = this.viewportRaster;
		if (!raster || raster.batch !== batch || raster.dpr !== dpr ||
			(moving ? Math.abs(Math.log(raster.k / k)) > 0.22 : raster.k !== k)) {
			const bounds = batch.bounds;
			const surface = raster?.canvas ?? document.createElement("canvas");
			const scale = k * dpr;
			surface.width = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) * scale));
			surface.height = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) * scale));
			const paint = surface.getContext("2d")!;
			paint.setTransform(scale, 0, 0, scale, -bounds.minX * scale, -bounds.minY * scale);
			this.paintEdges(paint, batch.quiet, batch.powered, batch.route, k);
			this.paintBatches(batch.nodes, k, paint);
			this.viewportRaster = { canvas: surface, bounds, k, dpr, batch };
		}
		const { canvas, bounds, k: scale } = this.viewportRaster!;
		ctx.drawImage(canvas, bounds.minX, bounds.minY, canvas.width / (scale * dpr), canvas.height / (scale * dpr));
	}

	private measureLabel(text: string, font: string, maxWidth: number) {
		const key = `${font}\n${maxWidth}\n${text}`;
		const cached = this.labelMetrics.get(key);
		if (cached) return cached;
		this.ctx.font = font;
		const lines = wrapLabel(this.ctx, text, maxWidth);
		const result = { lines, width: Math.max(0, ...lines.map((line) => this.ctx.measureText(line).width)) };
		if (this.labelMetrics.size >= 8192) this.labelMetrics.delete(this.labelMetrics.keys().next().value!);
		this.labelMetrics.set(key, result);
		return result;
	}

	private paintLabels(dpr: number, alpha: number): void {
		const { ctx, viewW: width, viewH: height } = this;
		const { k, x, y } = this.transform;
		const moving = this.cameraMoving || this.focusFrame !== 0 || this.zoomTarget !== null || this.dragged || this.tiltDrag !== null || this.simActive;
		const mobile = window.innerWidth < 640;
		const naturalSize = Math.min(24, Math.max(mobile ? 14 : 11, Math.round(this.world.labelSize * k)));
		const size = (moving && this.labelFontSize) || naturalSize;
		const maxWidth = Math.min(width - 16, LABEL_MAX_WIDTH * (size / LABEL_SIZE));
		if (maxWidth <= 0) return;
		const pitch = size * LABEL_LINE_HEIGHT;
		const font = `${LABEL_WEIGHT} ${size}px ${this.data!.fontFamily}`;
		const screen = { minX: 0, minY: 0, maxX: width, maxY: height };
		const selectedView = this.selectedId ? this.callbacks.selectionViewport?.() : undefined;
		const position = (node: CanvasNode, priority: number) => {
			const p = this.projected(node);
			let left = p.x * k + x;
			let top = p.y * k + y + this.nodeRadius(node.id) * k + Math.max(3, this.world.labelGap * k);
			const label = this.measureLabel(node.label, font, priority === 3 && selectedView
				? Math.min(maxWidth, Math.max(1, selectedView.width - 16)) : maxWidth);
			const half = label.width / 2, labelHeight = label.lines.length * pitch;
			if (priority === 3) {
				left = Math.max(half + 8, Math.min(left, (selectedView?.width ?? width) - half - 8));
				top = Math.max(4, Math.min(top, (selectedView?.height ?? height) - labelHeight - 4));
			}
			const box = { minX: left - half - 4, minY: top - 3, maxX: left + half + 4, maxY: top + labelHeight + 3 };
			return { left, top, label, box };
		};
		ctx.save();
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.textAlign = "center";
		ctx.textBaseline = "top";
		const selected = this.selectedId ? this.nodeById.get(this.selectedId) : undefined;
		const selectedLabel = selected && this.isVisible(selected.id) ? position(selected, 3) : undefined;
		if (this.labelsDirty && (!moving || !this.labelFontSize)) {
			this.labelFontSize = size;
			const groups: CanvasNode[][] = [[], [], []];
			this.points(this.viewport(0), ({ node }) => {
				if (node.id === this.selectedId) return;
				const priority = this.searchIds?.has(node.id) ? 2 : this.chainIds?.has(node.id) ? 1 : 0;
				if (priority || alpha > 0.01) groups[priority]!.push(node);
			});
			const candidates = function* () {
				if (selected && selectedLabel) yield { value: { node: selected, priority: 3 }, priority: 3, box: selectedLabel.box };
				for (let priority = 2; priority >= 0; priority--) {
					for (const node of groups[priority]!) {
						const { box } = position(node, priority);
						if (graphBoxesOverlap(box, screen)) yield { value: { node, priority }, priority, box };
					}
				}
			};
			this.labels = placeGraphLabels(candidates(), mobile ? GRAPH_LABEL_BUDGET.mobile : GRAPH_LABEL_BUDGET.desktop);
			this.labelsDirty = false;
		}
		const painted: GraphBox[] = [];
		const paint = (node: CanvasNode, priority: number, placement: ReturnType<typeof position>, opacity: number, checkOverlap = moving) => {
			const { box, label, left, top } = placement;
			if (!graphBoxesOverlap(box, screen) || (priority < 3 && selectedLabel && graphBoxesOverlap(box, selectedLabel.box))) return;
			if (checkOverlap && painted.some((other) => graphBoxesOverlap(box, other))) return;
			painted.push(box);
			ctx.font = font;
			ctx.globalAlpha = opacity * (this.route && !this.route.nodes.has(node.id) ? ROUTE_BACKGROUND_ALPHA : 1);
			ctx.fillStyle = priority > 0 || node.id === this.hoverId ? this.data!.colors.hoverText : this.data!.colors.label;
			for (const [i, line] of label.lines.entries()) ctx.fillText(line, left, top + i * pitch);
		};
		for (const { node, priority } of this.labels) {
			if (node.id === this.selectedId || !this.isVisible(node.id) || this.nodeById.get(node.id) !== node) continue;
			if (priority || alpha > 0.01 || moving) paint(node, priority, position(node, priority), priority || moving ? 1 : alpha);
		}
		if (selected && selectedLabel) paint(selected, 3, selectedLabel, 1, false);
		else if (!moving && this.hoverNode && this.hoverFade > 0.02 && this.isVisible(this.hoverNode.id)
			&& !this.labels.some(({ node }) => node.id === this.hoverNode!.id)) {
			paint(this.hoverNode, 0, position(this.hoverNode, 0), this.hoverFade, true);
		}
		ctx.restore();
	}

	/** An explicit change to physics controls can still reshape the full graph. */
	private buildSim(): void {
		const data = this.data;
		if (!data || data.nodes.length === 0) {
			this.sim = null;
			return;
		}
		const simClusters = data.plates?.length
			? data.plates.map((p) => ({ members: p.members, continentId: p.continentId }))
			: data.clusters;
		this.sim = createGraphSimulation(data.nodes, data.edges, liveGraphOptions(this.physicsTuning, this.simCenter, {
			logicalEdges: data.logicalEdges,
			impLinks: data.impLinks,
		}, simClusters));
		this.sim.alpha(SIM_SETTLE_ALPHA);
	}

	/** Rasterize cluster regions into the low-res world-space bitmap.
	 *  Runs on data/visibility/settings changes at rest, and every
	 *  REGION_EVERY-th frame while the live sim moves nodes (the in-between
	 *  frames blit the previous bitmap — one sim step of staleness at
	 *  120fps is invisible). Positions come straight from data.nodes. */
	private buildRegions(): void {
		const data = this.data;
		if (!data) {
			this.regionCanvas = null;
			this.regionRect = null;
			this.regionMeta = [];
			this.continentMeta = [];
			this.plateMeta = [];
			return;
		}
		const visible = this.visible;
		const isVisible = (id: string): boolean => !visible || visible.has(id);

		// Compute continent & plate bounds/centroids for semantic zoom boundaries & labels
		const computeMeta = (members: readonly string[]) => {
			let count = 0;
			let sumX = 0;
			let sumY = 0;
			let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
			for (const id of members) {
				if (isImpNodeId(id) || !isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				count++;
				sumX += n.x;
				sumY += n.y;
				if (n.x < minX) minX = n.x;
				if (n.x > maxX) maxX = n.x;
				if (n.y < minY) minY = n.y;
				if (n.y > maxY) maxY = n.y;
			}
			if (count === 0 || minX > maxX) return null;
			return {
				count,
				cx: sumX / count,
				cy: sumY / count,
				bounds: { minX, maxX, minY, maxY },
			};
		};

		this.continentMeta = [];
		for (const cont of data.continents ?? []) {
			const m = computeMeta(cont.members);
			if (!m) continue;
			this.continentMeta.push({
				id: cont.id,
				label: cont.label,
				cx: m.cx,
				cy: m.cy,
				bounds: m.bounds,
				hue: cont.hue,
				count: m.count,
				plateCount: cont.plateIds.length,
			});
		}

		this.plateMeta = [];
		for (const plate of data.plates ?? []) {
			const m = computeMeta(plate.members);
			if (!m) continue;
			this.plateMeta.push({
				id: plate.id,
				continentId: plate.continentId,
				label: plate.label,
				cx: m.cx,
				cy: m.cy,
				bounds: m.bounds,
				hue: plate.hue,
				count: m.count,
			});
		}

		const activeGroups: Array<{ id: string; label: string | null; members: string[]; hue: number }> =
			this.regionView === "hierarchy" && data.plates?.length
				? data.plates.map((p) => ({ id: p.id, label: p.label, members: p.members, hue: p.hue }))
				: this.regionView === "source" && data.sourceRegions?.length
					? data.sourceRegions.map((s) => ({ id: s.id, label: s.label, members: s.members, hue: s.hue }))
					: data.clusters.map((c) => ({ id: c.id, label: c.label, members: c.members, hue: clusterHue(c.id) }));

		if (activeGroups.length === 0) {
			this.regionCanvas = null;
			this.regionRect = null;
			this.regionMeta = [];
			return;
		}

		const tuning = this.regionTuning;
		// World rect over VISIBLE active group members
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const c of activeGroups) {
			for (const id of c.members) {
				if (!isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				if (n.x < minX) minX = n.x;
				if (n.x > maxX) maxX = n.x;
				if (n.y < minY) minY = n.y;
				if (n.y > maxY) maxY = n.y;
			}
		}
		if (minX > maxX) {
			this.regionCanvas = null;
			this.regionRect = null;
			this.regionMeta = [];
			return;
		}

		// Which active group is a node in (for intra-group edges)?
		const clusterOf = new Map<string, number>();
		activeGroups.forEach((c, i) => {
			for (const id of c.members) clusterOf.set(id, i);
		});

		this.regionMeta = [];
		activeGroups.forEach((cluster) => {
			let members = 0;
			let sumX = 0;
			let sumY = 0;
			for (const id of cluster.members) {
				if (!isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				members++;
				sumX += n.x;
				sumY += n.y;
			}
			if (members > 0) {
				this.regionMeta.push({
					id: cluster.id,
					label: cluster.label || null,
					cx: sumX / members,
					cy: sumY / members,
					hue: cluster.hue,
					lines: null,
				});
			}
		});

		const settings = this.settings;
		if (settings) {
			const ctx = this.ctx;
			const prevFont = ctx.font;
			ctx.font = `${LABEL_WEIGHT} ${settings.clusterLabelSize}px ${data.fontFamily}`;
			for (const rm of this.regionMeta) {
				rm.lines = rm.label
					? wrapRegionLabel(rm.label, REGION_LABEL_MAX_WIDTH, REGION_LABEL_MAX_LINES, (s) => ctx.measureText(s).width)
					: null;
			}
			ctx.font = prevFont;
		}

		if (!tuning.enabled || this.terrainEnabled) {
			this.regionCanvas = null;
			this.regionRect = null;
			return;
		}

		// Bitmap sizing: longest world span maps to `bitmap` px. The rect
		// is padded by the stroke half-width (dilation) plus the blur
		// reach so nothing clips at the bitmap edge.
		//
		// The blur reach is WORLD units (the 2026-09-15 pivot's last step):
		// tuning.blur IS the world reach, canonical like dilation — it no
		// longer scales with the graph's span (the old blurW = blur ×
		// span/bitmap read 6× softer on a 338-node graph than on a
		// 13-node one). This also makes the 2026-09-14 search-collapse fix
		// structural: a world-unit blur cannot be coupled to any cell, so
		// the old `cellRef` anchor is gone.
		const dilationW = tuning.dilation;
		const blurW = tuning.blur;
		const padWorld = dilationW + blurW * 2;
		// Cell floor: a single visible node (span 0) zeroed the cell and
		// blew the bitmap dims to Infinity (getImageData TypeError). The
		// floor is the padded rect's own reach, so dims stay finite (long
		// side ≤ bitmap · (1 + span/2·pad)) however tight the search.
		const spanNow = Math.max(maxX - minX, maxY - minY);
		const cell = Math.max(spanNow, padWorld * 2) / tuning.bitmap;
		minX -= padWorld;
		minY -= padWorld;
		maxX += padWorld;
		maxY += padWorld;
		const spanX = maxX - minX;
		const spanY = maxY - minY;
		const bw = Math.max(1, Math.ceil(spanX / cell));
		const bh = Math.max(1, Math.ceil(spanY / cell));
		let rc = this.regionCanvas;
		if (!rc) {
			rc = document.createElement("canvas");
			this.regionCanvas = rc;
		}
		if (rc.width !== bw || rc.height !== bh) {
			rc.width = bw;
			rc.height = bh; // also clears
		}
		// willReadFrequently: the blur step getImageData/putImageData every
		// rebuild — Chrome keeps this canvas on the CPU instead of GPU-
		// shuttling it.
		const rctx = rc.getContext("2d", { willReadFrequently: true });
		if (!rctx) return;
		rctx.clearRect(0, 0, bw, bh);
		rctx.lineCap = "round";
		rctx.lineWidth = (dilationW * 2) / cell;

		// The region IS the dilated skeleton: intra-cluster edges as
		// round-cap strokes (Minkowski dilation). NO blanket per-node discs
		// — they double-counted where nodes sit on edges (user-identified
		// hot spots, when clusters were edge-based).
		const clusterEdges = new Map<number, CanvasEdge[]>();
		for (const edge of data.edges) {
			const cluster = clusterOf.get(edge.from);
			if (cluster === undefined || cluster !== clusterOf.get(edge.to)) continue;
			const entries = clusterEdges.get(cluster);
			if (entries) entries.push(edge);
			else clusterEdges.set(cluster, [edge]);
		}
		activeGroups.forEach((cluster, ci) => {
			const hue = cluster.hue;
			// Full-opacity strokes: alpha is applied ONCE at the very end
			// (dilate at 1 → blur → scale by edgeAlpha). Baking per-stroke
			// alpha in here made source-over stacking ACCUMULATE it — an
			// orphan disc overlapping anything read as a darker double-
			// counted spot (user report 2026-09-14). At alpha 1 the alpha
			// channel is a pure coverage indicator: overlaps of any count
			// contribute exactly 1.0.
			rctx.strokeStyle = `hsla(${hue}, 65%, ${data.colors.clusterLightness.ring}%, 1)`;
			rctx.beginPath();
			// Endpoints actually covered by a stroke's round caps.
			const touched = new Set<string>();
			const segments = (clusterEdges.get(ci) ?? []).flatMap(({ from, to }) => {
				const a = this.nodeById.get(from);
				const b = this.nodeById.get(to);
				return a && b ? [{ a, b, length: Math.hypot(a.x - b.x, a.y - b.y) }] : [];
			});
			const lengths = segments.map(({ length }) => length).sort((a, b) => a - b);
			const maxStroke = lengths.length >= 3 ? 3 * lengths[Math.floor(lengths.length / 2)]! : Infinity;
			for (const { a, b, length } of segments) {
				// Search filter: stroke only fully-visible edges. Invisible-node
				// segments still stroked into the (visible-only) bitmap cut
				// diagonal hue streaks across other clusters' regions (user-
				// reported 2026-09-14) — rect, discs, and anchors already filter.
				if (length > maxStroke || !isVisible(a.id) || !isVisible(b.id)) continue;
				rctx.moveTo((a.x - minX) / cell, (a.y - minY) / cell);
				rctx.lineTo((b.x - minX) / cell, (b.y - minY) / cell);
				touched.add(a.id);
				touched.add(b.id);
			}
			rctx.stroke();

			// Member discs for the SEMANTIC era (DECIDED 2026-09-13): clusters
			// are now topics by meaning, and many members (orphans, isolated
			// micro-topics) share NO intra-cluster edge with anyone — edge
			// strokes alone left them completely uncolored. A disc (same
			// radius as a round cap = dilation) covers exactly the members no
			// stroke reached: every member is painted by its edges' caps OR
			// one disc, never both — the no-double-counting rule survives.
			rctx.fillStyle = `hsla(${hue}, 65%, ${data.colors.clusterLightness.ring}%, 1)`;
			const discR = dilationW / cell;
			for (const id of cluster.members) {
				if (touched.has(id) || !isVisible(id)) continue;
				const n = this.nodeById.get(id);
				if (!n) continue;
				rctx.beginPath();
				rctx.arc((n.x - minX) / cell, (n.y - minY) / cell, discR, 0, Math.PI * 2);
				rctx.fill();
			}
		});

		// THE blur + alpha (in that order, by design — user-decided
		// 2026-09-14): 3 box-blur rounds on the premultiplied bitmap,
		// THEN scale the whole field by edgeAlpha once. Bilinear
		// upscaling alone is no blur at all (tent ramps — the JPEG look);
		// this makes the field genuinely smooth before the blit. The
		// radius is the world reach ÷ cell, rounded to an integer
		// (boxBlurRound indexes with the loop counter) with a 1px floor —
		// a graph whose cell exceeds the blur reach still gets one pixel
		// of softening rather than aliasing to zero. Radius 0 (blur off)
		// still runs this path — boxBlurRound
		// copies — so the end-alpha applies uniformly with or without
		// blur.
		{
			const blurPx = tuning.blur > 0 ? Math.max(1, Math.round(blurW / cell)) : 0;
			const img = rctx.getImageData(0, 0, bw, bh);
			const n = bw * bh * 4;
			const a = new Float32Array(n);
			for (let i = 0; i < n; i += 4) {
				const alpha = img.data[i + 3]! / 255;
				a[i] = img.data[i]! * alpha;
				a[i + 1] = img.data[i + 1]! * alpha;
				a[i + 2] = img.data[i + 2]! * alpha;
				a[i + 3] = img.data[i + 3]!;
			}
			const b = new Float32Array(n);
			const tmp = new Float32Array(n); // scratch inside each round only
			boxBlurRound(a, tmp, b, bw, bh, blurPx); // a → b
			boxBlurRound(b, tmp, a, bw, bh, blurPx); // b → a
			boxBlurRound(a, tmp, b, bw, bh, blurPx); // a → b (result)
			// Unpremultiply back into pixels; scale the alpha by edgeAlpha
			// HERE — the one, final application. Result: constant interior
			// alpha everywhere covered, tapering only across the blur edges.
			for (let i = 0; i < n; i += 4) {
				const alpha = b[i + 3]!;
				if (alpha <= 0) {
					img.data[i] = 0;
					img.data[i + 1] = 0;
					img.data[i + 2] = 0;
					img.data[i + 3] = 0;
				} else {
					// Un-premultiply: pm = c * a/255, so c = pm / a * 255.
					img.data[i] = Math.round((b[i]! / alpha) * 255);
					img.data[i + 1] = Math.round((b[i + 1]! / alpha) * 255);
					img.data[i + 2] = Math.round((b[i + 2]! / alpha) * 255);
					img.data[i + 3] = Math.round(alpha * tuning.edgeAlpha);
				}
			}
			rctx.putImageData(img, 0, 0);
		}
		this.regionRect = { minX, minY, w: spanX, h: spanY };
	}

	/** THE draw function: every layer, one frame, one camera. All drawing
	 *  happens in WORLD coordinates under the camera transform; nothing is
	 *  recomputed per frame except layer styling. */
	private draw(): void {
		const data = this.data;
		const settings = this.settings;
		if (!data || !settings) return;
		performance.mark("terrain:frame-start");
		const w = this.canvas.clientWidth;
		const h = this.canvas.clientHeight;
		const dpr = window.devicePixelRatio || 1;
		const ctx = this.ctx;

		const { x: tx, y: ty, k } = this.transform;
		const ratio = zoomRatioOf(this.kFit, k);
		const showOverview = showGraphOverview(this.overview.mode, this.overview.count, w, h, 1 / ratio, this.overview.shown);
		if (!showOverview && !this.perspective && this.backdrop && this.gpuSurface && !this.gpu) {
			this.gpu = new GraphWebGL(this.gpuSurface, () => {
				this.gpuDataDirty = true;
				this.markDirty();
			});
		}
		const useGpu = !this.perspective && this.gpu?.available === true;
		if (this.wasGpuVisible !== useGpu) {
			this.wasGpuVisible = useGpu;
			this.builtVersion = -1;
		}
		const backend = useGpu ? "webgl2" : "canvas2d";
		if (this.canvas.dataset.renderer !== backend) this.canvas.dataset.renderer = backend;
		if (showOverview !== this.overview.shown) {
			this.overview.shown = showOverview;
			this.canvas.style.opacity = showOverview ? "0" : "";
			if (this.gpuSurface) this.gpuSurface.style.opacity = this.canvas.style.opacity;
			this.labelsDirty = true;
			if (showOverview) {
				this.setHover(null);
				this.callbacks.onHover?.(null, { x: 0, y: 0 });
			}
			this.callbacks.onOverview?.(showOverview);
		}
		if (this.gpuSurface && !useGpu) this.gpuSurface.style.visibility = "hidden";
		const ground = this.backdrop ?? ctx;
		if (ground !== ctx) {
			ground.setTransform(dpr, 0, 0, dpr, 0, 0);
			ground.clearRect(0, 0, w, h);
		}

		if (this.terrainDirty) {
			const box = this.worldBBox!;
			this.projection = {
				centerX: (box.minX + box.maxX) / 2,
				centerY: (box.minY + box.maxY) / 2,
				lift: Math.max(box.maxX - box.minX, box.maxY - box.minY, 160) * 0.46,
				angle: this.perspective ? this.tilt : 0,
				yaw: this.perspective ? this.yaw : 0,
			};
			performance.mark("terrain:field-start");
			if (this.terrainEnabled && !this.perspective) {
				const points = new Float64Array(data.nodes.length * 3);
				const memory = this.memoryWeakness ? new Float64Array(data.nodes.length * 5) : undefined;
				let i = 0, m = 0;
				for (const node of data.nodes) {
					if (isImpNodeId(node.id) || (this.visible && !this.visible.has(node.id))) continue;
					points[i++] = node.x;
					points[i++] = node.y;
					const state = this.terrainStates.get(node.id);
					points[i++] = state?.elevation ?? 0;
					if (memory) {
						memory[m++] = node.x;
						memory[m++] = node.y;
						memory[m++] = state?.retrievability ?? (state?.learn?.stage === "lit" ? 0.5 : 1);
						memory[m++] = Number(!!state?.learn?.dueRing);
						memory[m++] = Number(!!state?.learn?.struggling);
					}
				}
				this.terrainLayer.reset(points.subarray(0, i), data.colors.dark === true, memory?.subarray(0, m));
			} else this.terrainLayer.reset();
			this.terrainBitmap = this.perspective ? buildTerrainBitmap(
				data.nodes.filter((n) => !isImpNodeId(n.id) && (!this.visible || this.visible.has(n.id)))
					.map((n) => ({ ...n, elevation: this.terrainStates.get(n.id)?.elevation ?? 0 })),
				data.colors.dark === true, this.projection,
			) : null;
			performance.measure("terrain:field", "terrain:field-start");
			performance.clearMarks("terrain:field-start");
			this.terrainDirty = false;
		}

		this.frameCount++;
		// Regions: rebuild on stale geometry at rest; during the live sim,
		// every REGION_EVERY-th frame (others blit the last bitmap).
		if (
			!showOverview && (!this.terrainEnabled || data.nodes.length < 1200) && this.regionBuiltVersion !== this.geoVersion &&
			(!this.simActive || this.frameCount % REGION_EVERY === 0)
		) {
			this.buildRegions();
			this.regionBuiltVersion = this.geoVersion;
		}
		// One camera transform shared by terrain, geometry, and labels.
		ground.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);
		const nodeAlpha = labelAlpha(ratio, settings.labelZoom);
		const regionAlpha = 1 - nodeAlpha;
		const { nodeR, glowOuter } = this.world;

		// 1. Cluster regions: one tiny world-space bitmap blit. The upscale
		//    blur is the region softness; adjacent cluster tints blend
		//    source-over where they overlap (decided: multiply is invisible
		//    on the dark background).
		if (this.terrainBitmap) {
			const { canvas, minX, minY, w, h } = this.terrainBitmap;
			ground.drawImage(canvas, minX, minY, w, h);
		} else if (!this.perspective &&
			!(this.terrainEnabled && this.terrainLayer.paint(ground, { x: tx, y: ty, k, width: w, height: h, dpr })) &&
			this.regionCanvas && this.regionRect) {
			const { minX, minY, w, h } = this.regionRect;
			ground.imageSmoothingEnabled = true;
			ground.drawImage(this.regionCanvas, minX, minY, w, h);
		}
		if (!this.perspective && !showOverview && this.regionTuning.enabled) {
			this.paintRegionEnvelopes(ground, ratio, data);
		}
		if (showOverview) {
			performance.measure("terrain:frame", "terrain:frame-start");
			performance.clearMarks("terrain:frame-start");
			return;
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, w, h);
		ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);
		this.ensureGeometry();

		// 3. In 3D relief mode, draw ground shadow network + elevation pillars + ground target rings first.
		if (this.perspective) {
			const visible = this.visible;
			const isVisible = (id: string) => !visible || visible.has(id);
			ctx.save();
			// 3a. Ground-plane shadow of reasoning edges (elevation = 0)
			ctx.strokeStyle = data.colors.dark ? "rgba(10, 16, 12, 0.36)" : "rgba(83, 97, 79, 0.18)";
			ctx.lineWidth = Math.max(1, settings.edgeWidth * 0.85) / k;
			ctx.setLineDash([3 / k, 3 / k]);
			ctx.beginPath();
			for (const e of data.edges) {
				if (!isVisible(e.from) || !isVisible(e.to)) continue;
				const a = this.nodeById.get(e.from);
				const b = this.nodeById.get(e.to);
				if (!a || !b) continue;
				const ga = projectTerrainPoint({ x: a.x, y: a.y, elevation: 0 }, this.projection);
				const gb = projectTerrainPoint({ x: b.x, y: b.y, elevation: 0 }, this.projection);
				ctx.moveTo(ga.x, ga.y);
				ctx.lineTo(gb.x, gb.y);
			}
			ctx.stroke();
			ctx.setLineDash([]);

			// 3b. Ground footprint rings and vertical 3D elevation pillars for every node
			const aspectY = Math.max(0.32, Math.cos(this.projection.angle));
			for (const n of data.nodes) {
				if (!isVisible(n.id) || isImpNodeId(n.id)) continue;
				const state = this.terrainStates.get(n.id);
				const elev = state?.elevation ?? 0;
				const level = state?.level ?? 0;
				const ground = projectTerrainPoint({ x: n.x, y: n.y, elevation: 0 }, this.projection);
				const topPt = this.projected(n);

				// Ground footprint ellipse
				const footR = nodeR * (elev > 0 ? 1.15 : 0.9);
				ctx.save();
				ctx.translate(ground.x, ground.y);
				ctx.scale(1, aspectY);
				ctx.beginPath();
				ctx.arc(0, 0, footR, 0, Math.PI * 2);
				ctx.fillStyle = data.colors.dark
					? (elev > 0 ? "rgba(12, 20, 15, 0.55)" : "rgba(178, 190, 176, 0.16)")
					: (elev > 0 ? "rgba(115, 82, 44, 0.24)" : "rgba(83, 97, 79, 0.14)");
				ctx.fill();
				if (elev > 0.01) {
					ctx.strokeStyle = data.colors.dark ? "rgba(215, 120, 212, 0.48)" : "rgba(148, 35, 146, 0.38)";
					ctx.lineWidth = 1.2 / k;
					ctx.stroke();
				}
				ctx.restore();

				// Vertical elevation stem with layer ticks
				if (elev > 0.01) {
					const grad = ctx.createLinearGradient(ground.x, ground.y, topPt.x, topPt.y);
					if (data.colors.dark) {
						grad.addColorStop(0, "rgba(200, 144, 86, 0.28)");
						grad.addColorStop(1, "rgba(226, 140, 221, 0.88)");
					} else {
						grad.addColorStop(0, "rgba(181, 101, 29, 0.28)");
						grad.addColorStop(1, "rgba(148, 35, 146, 0.82)");
					}
					ctx.strokeStyle = grad;
					ctx.lineWidth = 1.8 / k;
					ctx.beginPath();
					ctx.moveTo(ground.x, ground.y);
					ctx.lineTo(topPt.x, topPt.y);
					ctx.stroke();

					// Draw horizontal surveyor ticks for each reasoning layer
					if (level > 1) {
						ctx.strokeStyle = data.colors.dark ? "rgba(226, 140, 221, 0.65)" : "rgba(148, 35, 146, 0.55)";
						ctx.lineWidth = 1.1 / k;
						const tickHalf = (nodeR * 0.55);
						ctx.beginPath();
						for (let l = 1; l < level; l++) {
							const frac = l / level;
							const ty = ground.y + (topPt.y - ground.y) * frac;
							ctx.moveTo(ground.x - tickHalf, ty);
							ctx.lineTo(ground.x + tickHalf, ty);
						}
						ctx.stroke();
					}
				}
			}
			ctx.restore();
		}

		const draggedNode = this.dragged && this.dragId ? this.nodeById.get(this.dragId) : undefined;
		const view = this.viewport(VIEWPORT_PAD);
		if (useGpu) {
			if (this.gpuDataDirty) this.uploadGpu(data, settings);
			const map = this.motionMap;
			const inMotion = this.cameraMoving || this.focusFrame || this.zoomTarget || this.labelsTimer;
			const overview = !this.selectedId && !this.route && !this.highlightedIds?.size && k <= (map?.scale ?? 0) * 0.85;
			const preview = map && (inMotion || overview) && !draggedNode && k < map.scale * 3;
			this.gpuSurface!.style.visibility = preview ? "hidden" : "";
			if (preview) {
				ctx.drawImage(map.image, map.x, map.y, map.image.width / map.scale, map.image.height / map.scale);
			} else this.gpu!.draw({ x: tx, y: ty, k, width: w, height: h, edgeWidth: settings.edgeWidth,
				quietAlpha: this.terrainStates.size ? 0.43 : 1, dim: this.route ? ROUTE_BACKGROUND_ALPHA : 1, colors: data.colors });
		} else this.paintStationary(k, dpr, this.cameraMoving || this.focusFrame !== 0 || this.zoomTarget !== null || !!draggedNode);
		if (draggedNode && settings.edgeWidth) {
			const quiet = edgePaths(), powered = edgePaths(), route = edgePaths();
			for (const edge of this.incident.get(draggedNode.id) ?? []) {
				const endpoints = this.edgeEndpoints(edge);
				if (endpoints && graphBoxesOverlap(graphSegmentBox(endpoints.a, endpoints.b, settings.arrowLength), view)) {
					this.appendLearningEdge(quiet, powered, route, edge);
				}
			}
			this.paintEdges(ctx, quiet, powered, route, k);
		}
		if (draggedNode && this.isVisible(draggedNode.id)) {
			const moving = new Map<string, NodeBatch>();
			this.appendNode(moving, draggedNode, this.projected(draggedNode));
			this.paintBatches(moving, k);
		}

		if (this.route) {
			const { current, target } = this.route;
			const currentNode = current && this.nodeById.get(current);
			if (currentNode) {
				const point = this.projected(currentNode);
				ctx.beginPath();
				ctx.arc(point.x, point.y, this.nodeRadius(currentNode.id) + 5 / k, 0, Math.PI * 2);
				ctx.strokeStyle = data.colors.node;
				ctx.lineWidth = 2.5 / k;
				ctx.stroke();
			}
			const targetNode = this.nodeById.get(target);
			if (targetNode) {
				const point = this.projected(targetNode);
				ctx.save();
				ctx.font = `bold ${16 / k}px system-ui`;
				ctx.textAlign = "center";
				ctx.fillStyle = data.colors.node;
				ctx.fillText("★", point.x, point.y - this.nodeRadius(target) - 6 / k);
				ctx.restore();
			}
		}

		const pulse = this.learningPulse;
		const pulsingNode = pulse && this.nodeById.get(pulse.id);
		if (pulsingNode && this.isVisible(pulsingNode.id)) {
			const progress = Math.min(1, (performance.now() - pulse.start) / 680);
			const point = this.projected(pulsingNode);
			ctx.beginPath();
			ctx.arc(point.x, point.y, this.nodeRadius(pulsingNode.id) + (2 + 15 * progress) / k, 0, Math.PI * 2);
			ctx.strokeStyle = rgbaFromHex(data.colors.node, 0.48 * (1 - progress));
			ctx.lineWidth = 1.6 / k;
			ctx.stroke();
		}

		// 5. In 3D relief mode, draw compact elevation layer tags + peak names next to elevated nodes
		if (this.perspective) {
			ctx.save();
			const badgeFontPx = 11 / k;
			ctx.textAlign = "left";
			ctx.textBaseline = "middle";
			this.points(view, ({ node: n, x, y }) => {
				const node = this.terrainStates.get(n.id);
				if (!node || node.level <= 0) return;
				const p = { x, y };
				const r = this.nodeRadius(n.id);
				const tag = `L${node.level}`;
				const bx = p.x + r + 4 / k;
				const by = p.y - r * 0.35;
				ctx.font = `700 ${badgeFontPx}px ${data.fontFamily}`;
				ctx.fillStyle = data.colors.dark ? "#f0a9eb" : "#8b2089";
				ctx.fillText(tag, bx, by);
				if (nodeAlpha <= 0.01 && n.label) {
					const tagW = ctx.measureText(tag).width;
					ctx.font = `500 ${10.5 / k}px ${data.fontFamily}`;
					ctx.fillStyle = data.colors.dark ? "rgba(232, 238, 226, 0.88)" : "rgba(31, 42, 31, 0.86)";
					const shortName = n.label.length > 10 ? `${n.label.slice(0, 10)}…` : n.label;
					ctx.fillText(shortName, bx + tagW + 4 / k, by);
				}
			});
			ctx.restore();
		}

		if (this.showAnalogies && data.analogyBridges?.length && !this.perspective) {
			this.paintAnalogyBridges(ctx, k, data);
		}

		// 7. Hover glow (topmost): halo in the node's color + the brightened
		// name, both on the SAME fade factor. World units like everything
		// else. Shows even when labels are zoomed out (hover is its own
		// affordance, not a label).
		if (this.hoverNode && this.hoverFade > 0.02) {
			const n = this.visible && !this.visible.has(this.hoverNode.id)
				? null // filtered out by search — no glow on hidden nodes
				: this.hoverNode;
			if (n) {
				const p = this.projected(n);
				const glow = ctx.createRadialGradient(p.x, p.y, nodeR, p.x, p.y, glowOuter);
				glow.addColorStop(0, rgbaFromHex(data.colors.node, GLOW_ALPHA * this.hoverFade));
				glow.addColorStop(1, rgbaFromHex(data.colors.node, 0));
				ctx.fillStyle = glow;
				ctx.beginPath();
				ctx.arc(p.x, p.y, glowOuter, 0, Math.PI * 2);
				ctx.arc(p.x, p.y, nodeR, 0, Math.PI * 2, true);
				ctx.fill("evenodd");
			}
		}

		// 8. Cluster region labels — THE TOPMOST layer (user 2026-09-16:
		// node labels and hover names drew over them before; region labels
		// must never be occluded by content). Inverse-gated on THE zoom
		// control (visible zoomed-out, fading as node labels come in).
		// Viewer-relative by design (UI, not graph content): drawn at the
		// world centroid with a font of clusterLabelSize / k — a constant
		// size on screen at any zoom (user-tunable since 2026-09-16).
		// Wave 7: labels are session names / file paths — pre-wrapped at
		// the geometry build (cap + ellipsis), drawn centered on the
		// centroid line by line.
		if (settings.clusterLabels) {
			if (this.regionView === "hierarchy" && (this.continentMeta.length > 0 || this.plateMeta.length > 0)) {
				this.paintHierarchyLabels(ctx, k, tx, ty, ratio, settings, data, view);
			} else if (regionAlpha > 0.01) {
				ctx.save();
				ctx.globalAlpha = regionAlpha;
				ctx.font = `${LABEL_WEIGHT} ${settings.clusterLabelSize / k}px ${data.fontFamily}`;
				ctx.textAlign = "center";
				ctx.textBaseline = "middle";
				const lineH = (settings.clusterLabelSize * REGION_LABEL_LINE_HEIGHT) / k;
				for (const rm of this.regionMeta) {
					const p = projectTerrainPoint({ x: rm.cx, y: rm.cy, elevation: 0 }, this.projection);
					if (!rm.lines || p.x < view.minX || p.x > view.maxX || p.y < view.minY || p.y > view.maxY) continue;
					ctx.fillStyle = `hsla(${rm.hue}, 55%, ${data.colors.clusterLightness.label}%, 0.88)`;
					const firstOffset = (-(rm.lines.length - 1) / 2) * lineH;
					for (let i = 0; i < rm.lines.length; i++) {
						const half = ctx.measureText(rm.lines[i]!).width / 2;
						const narrow = this.canvas.clientWidth < 640;
						const x = narrow ? Math.max((8 - tx) / k + half, Math.min(p.x, (this.canvas.clientWidth - 8 - tx) / k - half)) : p.x;
						ctx.fillText(rm.lines[i]!, x, p.y + firstOffset + i * lineH);
					}
				}
				ctx.restore();
			}
		}
		this.paintLabels(dpr, nodeAlpha);
		performance.measure("terrain:frame", "terrain:frame-start");
		performance.clearMarks("terrain:frame-start");
	}

	/** Rasterize the rounded dilation of each member hull. Feather the combined mask once,
	 *  so its outline has the same color throughout and zoom only has to blit it. */
	private buildRegionEnvelopes(data: CanvasData): RegionEnvelope[] {
		const dark = data.colors.dark === true;
		const mask = document.createElement("canvas");
		const tiles: RegionEnvelope[] = [];
		const build = (regions: readonly { members: readonly string[]; hue: number }[], layer: RegionEnvelope["layer"], pad: number) => {
			for (const region of regions) {
				const points: Pt[] = [];
				for (const id of region.members) {
					if (isImpNodeId(id) || !this.isVisible(id)) continue;
					const node = this.nodeById.get(id);
					if (node) points.push(node);
				}
				if (points.length === 0) continue;
				const hull = regionHull(points);
				const blur = pad * 0.32;
				const margin = pad + 3 * blur;
				const xs = hull.map(({ x }) => x);
				const ys = hull.map(({ y }) => y);
				const minX = Math.min(...xs) - margin;
				const minY = Math.min(...ys) - margin;
				const w = Math.max(...xs) + margin - minX;
				const h = Math.max(...ys) + margin - minY;
				const scale = Math.min(0.5, 480 / Math.max(w, h));
				mask.width = Math.ceil(w * scale);
				mask.height = Math.ceil(h * scale);
				const shape = mask.getContext("2d")!;
				shape.setTransform(scale, 0, 0, scale, -minX * scale, -minY * scale);
				shape.fillStyle = shape.strokeStyle = `hsl(${region.hue}, ${dark ? 52 : 58}%, ${dark ? 55 : 48}%)`;
				shape.beginPath();
				const first = hull[0]!;
				if (hull.length === 1) {
					shape.arc(first.x, first.y, pad, 0, Math.PI * 2);
					shape.fill();
				} else {
					shape.moveTo(first.x, first.y);
					for (const point of hull.slice(1)) shape.lineTo(point.x, point.y);
					if (hull.length > 2) {
						shape.closePath();
						shape.fill();
					}
					// Extend the opaque mask past every member, with rounded corners and caps.
					shape.lineWidth = 2 * pad;
					shape.lineJoin = shape.lineCap = "round";
					shape.stroke();
				}
				const canvas = document.createElement("canvas");
				canvas.width = mask.width;
				canvas.height = mask.height;
				const tile = canvas.getContext("2d")!;
				tile.filter = `blur(${blur * scale}px)`;
				tile.drawImage(mask, 0, 0);
				tiles.push({ canvas, minX, minY, w: canvas.width / scale, h: canvas.height / scale, layer });
			}
		};
		if (this.regionView === "hierarchy") {
			build(data.continents ?? [], "continent", Math.max(56, LINK_DISTANCE * 1.6));
			build(data.plates ?? [], "plate", Math.max(26, LINK_DISTANCE * 0.75));
		} else {
			build(data.sourceRegions ?? [], "source", Math.max(30, LINK_DISTANCE * 0.9));
		}
		return tiles;
	}

	private paintRegionEnvelopes(ground: CanvasRenderingContext2D, ratio: number, data: CanvasData): void {
		const cached = this.regionEnvelopes;
		if (!cached || cached.view !== this.regionView ||
			(cached.version !== this.geoVersion && (!this.simActive || this.frameCount % REGION_EVERY === 0))) {
			this.regionEnvelopes = { version: this.geoVersion, view: this.regionView, tiles: this.buildRegionEnvelopes(data) };
		}
		const zoomScale = ratio > 1e-6 ? 1 / ratio : 1;
		const plateVis = clamp01((zoomScale - 1.15) / 0.7);
		const strength = data.colors.dark ? 1.35 : 1;
		const alpha = { continent: 0.1 * (1 - 0.85 * plateVis), plate: 0.11 * plateVis, source: 0.09 };
		ground.save();
		ground.imageSmoothingEnabled = true;
		for (const { canvas, minX, minY, w, h, layer } of this.regionEnvelopes!.tiles) {
			if (alpha[layer] === 0) continue;
			ground.globalAlpha = alpha[layer] * strength;
			ground.drawImage(canvas, minX, minY, w, h);
		}
		ground.restore();
	}

	/** Draw semantic-zoom pill labels: far zoom shows Continents, near zoom shows Plates. */
	private paintHierarchyLabels(
		ctx: CanvasRenderingContext2D,
		k: number,
		tx: number,
		ty: number,
		ratio: number,
		settings: GraphRenderSettings,
		data: CanvasData,
		view: GraphBox,
	): void {
		const zoomScale = ratio > 1e-6 ? 1 / ratio : 1;
		const dark = data.colors.dark === true;
		// Far zoom (zoomScale < 1.55) => Continents dominate; Near zoom (zoomScale >= 1.4) => Plates dominate.
		const contAlpha = clamp01(1 - (zoomScale - 1.45) / 0.45);
		const plateAlpha = clamp01((zoomScale - 1.35) / 0.45) * clamp01(1 - (zoomScale - 5.2) / 2.2);
		const viewW = this.canvas.clientWidth;
		const viewH = this.canvas.clientHeight;
		const topSafePx = viewW < 640 ? HIERARCHY_LABEL_TOP_SAFE_PX.mobile : HIERARCHY_LABEL_TOP_SAFE_PX.desktop;

		const drawPill = (
			cx: number,
			cy: number,
			regionBottomY: number,
			title: string,
			subtitle: string | null,
			hue: number,
			fontPx: number,
			alpha: number,
			bold: boolean,
		) => {
			if (alpha <= 0.02) return;
			const p = projectTerrainPoint({ x: cx, y: cy, elevation: 0 }, this.projection);
			const bottomP = projectTerrainPoint({ x: cx, y: regionBottomY, elevation: 0 }, this.projection);
			if (p.x < view.minX - 200 / k || p.x > view.maxX + 200 / k || bottomP.y < view.minY - 120 / k || p.y > view.maxY + 120 / k) return;
			ctx.save();
			ctx.globalAlpha = alpha;
			// Measure type in screen pixels so a wheel gesture reuses the same fonts.
			ctx.translate(-tx / k, -ty / k);
			ctx.scale(1 / k, 1 / k);
			const mainFont = `${bold ? 700 : 600} ${fontPx}px ${data.fontFamily}`;
			const subFont = `500 ${Math.max(10, fontPx - 3)}px ${data.fontFamily}`;
			ctx.font = mainFont;
			const mainW = ctx.measureText(title).width;
			let subW = 0;
			if (subtitle) {
				ctx.font = subFont;
				subW = ctx.measureText(subtitle).width;
			}
			const padX = 12;
			const padY = 6;
			const dotGap = 11;
			const boxW = Math.max(mainW + dotGap, subW) + padX * 2;
			const boxH = (subtitle ? fontPx * 2.15 : fontPx * 1.35) + padY * 2;
			const boxHPx = boxH;
			const rawScreenY = p.y * k + ty;
			const regionBottomScreenY = bottomP.y * k + ty;
			const clampedScreenY = clamp2DHierarchyLabelY(rawScreenY, boxHPx, regionBottomScreenY, viewH, topSafePx);
			const drawY = clampedScreenY;
			const drawX = Math.max(12 + boxW / 2, Math.min(p.x * k + tx, viewW - 12 - boxW / 2));
			const left = drawX - boxW / 2;
			const top = drawY - boxH / 2;
			const rad = Math.min(12, boxH / 2);

			ctx.beginPath();
			ctx.moveTo(left + rad, top);
			ctx.arcTo(left + boxW, top, left + boxW, top + boxH, rad);
			ctx.arcTo(left + boxW, top + boxH, left, top + boxH, rad);
			ctx.arcTo(left, top + boxH, left, top, rad);
			ctx.arcTo(left, top, left + boxW, top, rad);
			ctx.closePath();
			ctx.fillStyle = dark ? "rgba(18, 22, 24, 0.84)" : "rgba(255, 255, 255, 0.88)";
			ctx.fill();
			ctx.strokeStyle = `hsla(${hue}, 65%, ${dark ? 66 : 42}%, 0.65)`;
			ctx.lineWidth = (bold ? 1.5 : 1.15);
			ctx.stroke();

			const mainY = subtitle ? top + padY + (fontPx * 0.62) : drawY;
			// Color indicator dot
			ctx.beginPath();
			ctx.arc(drawX - mainW / 2 - 4, mainY, (bold ? 4 : 3), 0, Math.PI * 2);
			ctx.fillStyle = `hsl(${hue}, 72%, ${dark ? 64 : 46}%)`;
			ctx.fill();

			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.font = mainFont;
			ctx.fillStyle = dark ? `hsla(${hue}, 60%, 86%, 0.96)` : `hsla(${hue}, 55%, 24%, 0.95)`;
			ctx.fillText(title, drawX + 4, mainY);

			if (subtitle) {
				ctx.font = subFont;
				ctx.fillStyle = dark ? "rgba(205, 214, 212, 0.78)" : "rgba(75, 86, 82, 0.82)";
				ctx.fillText(subtitle, drawX, top + boxH - padY - (Math.max(10, fontPx - 3) * 0.55));
			}
			ctx.restore();
		};

		if (contAlpha > 0.02) {
			const contFont = Math.max(14, Math.min(20, settings.clusterLabelSize + 2));
			for (const cont of this.continentMeta) {
				// Anchor continent title near upper-center of its envelope so it never buries central nodes
				const anchorY = cont.bounds.minY - Math.max(36, LINK_DISTANCE * 1.15);
				const sub = cont.plateCount > 1 ? `${cont.plateCount} 板块 · ${cont.count} 知识点` : `${cont.count} 知识点`;
				drawPill(cont.cx, anchorY, cont.bounds.maxY, cont.label, sub, cont.hue, contFont, contAlpha, true);
			}
		}

		if (plateAlpha > 0.02) {
			const plateFont = Math.max(12, Math.min(16, settings.clusterLabelSize));
			for (const plate of this.plateMeta) {
				const anchorY = plate.bounds.minY - Math.max(18, LINK_DISTANCE * 0.55);
				const sub = `${plate.count} 点`;
				drawPill(plate.cx, anchorY, plate.bounds.maxY, plate.label, sub, plate.hue, plateFont, plateAlpha, false);
			}
		}
	}

	/** Draw cross-continent structural analogy bridges as curved dashed arcs with midpoint pill badges. */
	private paintAnalogyBridges(ctx: CanvasRenderingContext2D, k: number, data: CanvasData): void {
		const bridges = data.analogyBridges;
		if (!bridges?.length) return;
		const dark = data.colors.dark === true;
		ctx.save();
		for (const bridge of bridges) {
			const curve = this.analogyCurveOf(bridge);
			if (!curve) continue;
			const active = bridge.id === this.selectedAnalogyId || bridge.id === this.hoverAnalogyId;
			const strokeColor = dark
				? (active ? "rgba(251, 191, 36, 0.96)" : "rgba(56, 189, 248, 0.78)")
				: (active ? "rgba(217, 119, 6, 0.96)" : "rgba(14, 116, 144, 0.78)");
			// Curved dashed bridge arc
			ctx.beginPath();
			ctx.moveTo(curve.a.x, curve.a.y);
			ctx.quadraticCurveTo(curve.ctrl.x, curve.ctrl.y, curve.b.x, curve.b.y);
			ctx.strokeStyle = strokeColor;
			ctx.lineWidth = (active ? 2.6 : 1.75) / k;
			ctx.setLineDash([8 / k, 5 / k]);
			ctx.stroke();
			ctx.setLineDash([]);

			// Subtle halos at both endpoints
			for (const end of [curve.a, curve.b]) {
				ctx.beginPath();
				ctx.arc(end.x, end.y, (active ? 7 : 5) / k, 0, Math.PI * 2);
				ctx.strokeStyle = strokeColor;
				ctx.lineWidth = (active ? 1.8 : 1.2) / k;
				ctx.stroke();
			}

			// Midpoint marker: compact diamond badge at rest to prevent multi-bridge occlusion;
			// full title pill expands on hover or selection.
			if (active) {
				const label = bridge.title.length > 22 ? `${bridge.title.slice(0, 21)}…` : bridge.title;
				const fontPx = 12;
				ctx.font = `600 ${fontPx / k}px ${data.fontFamily}`;
				const textW = ctx.measureText(`⟡ ${label}`).width;
				const padX = 10 / k;
				const padY = 4.5 / k;
				const boxW = textW + padX * 2;
				const boxH = (fontPx * 1.35) / k + padY * 2;
				const left = curve.mid.x - boxW / 2;
				const top = curve.mid.y - boxH / 2;
				const rad = boxH / 2;
				ctx.beginPath();
				ctx.moveTo(left + rad, top);
				ctx.arcTo(left + boxW, top, left + boxW, top + boxH, rad);
				ctx.arcTo(left + boxW, top + boxH, left, top + boxH, rad);
				ctx.arcTo(left, top + boxH, left, top, rad);
				ctx.arcTo(left, top, left + boxW, top, rad);
				ctx.closePath();
				ctx.fillStyle = dark ? "rgba(46, 34, 12, 0.95)" : "rgba(254, 243, 199, 0.96)";
				ctx.fill();
				ctx.strokeStyle = strokeColor;
				ctx.lineWidth = 1.6 / k;
				ctx.stroke();

				ctx.textAlign = "center";
				ctx.textBaseline = "middle";
				ctx.fillStyle = dark ? "#fde68a" : "#92400e";
				ctx.fillText(`⟡ ${label}`, curve.mid.x, curve.mid.y);
			} else {
				const r = 9.5 / k;
				ctx.beginPath();
				ctx.arc(curve.mid.x, curve.mid.y, r, 0, Math.PI * 2);
				ctx.fillStyle = dark ? "rgba(12, 34, 44, 0.9)" : "rgba(236, 254, 255, 0.94)";
				ctx.fill();
				ctx.strokeStyle = strokeColor;
				ctx.lineWidth = 1.2 / k;
				ctx.stroke();

				ctx.font = `600 ${11 / k}px ${data.fontFamily}`;
				ctx.textAlign = "center";
				ctx.textBaseline = "middle";
				ctx.fillStyle = dark ? "#bae6fd" : "#155e75";
				ctx.fillText("⟡", curve.mid.x, curve.mid.y);
			}
		}
		ctx.restore();
	}
}
