/**
 * The layout engine — d3-force, everywhere (DECIDED 2026-09-13).
 *
 * One engine owns the equilibrium: the merge-time incremental settle AND
 * the live drag physics run the SAME force set (links as springs, charge
 * repulsion, weak gravity). A merge settles the regions that gained nodes
 * in their local frame. The live view also separates adjacent regions.
 *
 * Layout EVOLVES instead of reshuffling (Option A): each settle warm-starts
 * from the positions ledger and spring-ties every previously-positioned
 * node in a growing region toward its anchor. New connected nodes seed
 * near their positioned neighbors, and orphans seed on their region's rim.
 *
 * Design constraints (kept deliberately, for live physics):
 *  - PURE: no fs, no server types — this module runs server-side (the
 *    merge settle) and in the browser (the live simulation, via the core
 *    barrel). A pinned node is just fx/fy; an anchored node is a spring.
 *  - DETERMINISTIC: seeds derive from node id; d3-force ticks are
 *    deterministic — same inputs, same layout.
 */

import {
	forceSimulation,
	forceLink,
	forceManyBody,
	forceX,
	forceY,
	type Simulation,
	type SimulationLinkDatum,
	type SimulationNodeDatum,
} from "d3-force";
import type { GraphEdge, GraphNode, Position } from "./contracts.ts";
import { seededRandom } from "./question-core.ts";
import type { PhysicsTuning } from "./render-settings.ts";
import { inferenceDepths } from "./graph-terrain-kernel.ts";
export { inferenceDepths } from "./graph-terrain-kernel.ts";

/** A node the d3 simulation mutates (x/y/vx/vy; fx/fy = pinned). */
export interface LayoutNode extends SimulationNodeDatum {
	id: string;
}

export const LIVE_ALPHA_DECAY = 0.05;
export const SIM_SETTLE_ALPHA = 0.005;

export function liveGraphOptions(
	tuning: PhysicsTuning, center: Position,
	geometry: Pick<SimOptions, "logicalEdges" | "impLinks">,
	clusters: NonNullable<SimOptions["clusterPull"]>["clusters"],
): SimOptions {
	return {
		...geometry,
		gravity: { ...center, strength: tuning.gravity },
		alphaDecay: LIVE_ALPHA_DECAY,
		velocityDecay: tuning.velocityDecay,
		chargeStrength: tuning.chargeStrength,
		linkStrength: tuning.linkStrength,
		linkDistance: tuning.linkDistance,
		clusterPull: clusters.length ? { clusters, strength: tuning.clusterPull } : undefined,
		depthAnchor: tuning.depthMode === "off" ? undefined : {
			mode: tuning.depthMode, strength: tuning.depthStrength, spacing: tuning.depthSpacing,
			baseRadius: tuning.depthBaseRadius, center,
		},
	};
}

/** A link as d3 sees it (id strings resolve to node refs on init). */
type SimLink = SimulationLinkDatum<LayoutNode>;

/** How the inference rank is expressed spatially (playground, 2026-09-13):
 *  the graph's `follows`/`supports` edges encode derivation (premise →
 *  conclusion), so depth-0 nodes (no incoming edges — the fundamentals)
 *  can anchor a shared baseline and every derivation level rises from it.
 *  `vertical`: levels are horizontal rows, arrows point up.
 *  `radial`: levels are concentric rings, foundations at the center, the
 *  outer boundary IS the edge of the user's knowledge.
 *  `off`: today's free layout. */
export type DepthAnchorMode = "off" | "vertical" | "radial";

export interface DepthAnchor {
	mode: DepthAnchorMode;
	/** Anchor pull toward the level (same units as clusterPull). */
	strength: number;
	/** Distance between consecutive inference levels (world units). */
	spacing: number;
	/** Baseline point: vertical mode uses .y as the depth-0 line; radial
	 *  mode uses the full point as the ring center. Default (0,0). */
	center?: { x: number; y: number };
	/** Inner ring radius (radial only; depth-0 nodes sit at this ring). */
	baseRadius?: number;
}

/** Inference depth per node: the longest chain of directed edges from a
 * base node. CYCLE-SAFE (2026-09-13, user requirement — the DAG property
 * is typical, not guaranteed): Tarjan SCC condensation collapses each
 * strongly connected component to one super-node, ranks the (always
 * acyclic) condensation, and every cycle member shares its component's
 * depth — mutual support reads as equal footing. Iterative Tarjan (no
 * recursion depth limits), O(V+E), deterministic. */
export interface SimOptions {
	/** Link spring rest length (world units). */
	linkDistance?: number;
	/** Link spring stiffness MULTIPLIER (1 = d3's default
	 *  1/min(degree) stiffness). */
	linkStrength?: number;
	/** Many-body repulsion strength (negative). */
	chargeStrength?: number;
	/** Center-of-mass gravity: pulls loose components inward. Weak —
	 *  anchors, not gravity, hold the evolved layout's frame. */
	gravity?: { x: number; y: number; strength: number };
	/** Alpha decay per tick — higher = snappier settle. The merge settle
	 *  uses d3's default 0.0228 (~300 ticks); the live sim passes ~0.05. */
	alphaDecay?: number;
	/** Velocity damping per tick (d3 default 0.4). Higher = more friction. */
	velocityDecay?: number;
	/** Inference-depth anchoring (see DepthAnchor). Off by default. */
	depthAnchor?: DepthAnchor;
	/** The LOGICAL edge list (proposition→conclusion, imp hops
	 *  contracted) for the depth machinery — orphan detection AND the
	 *  rank pass (owner, 2026-09-30). Absent = `edges` (legacy
	 *  behavior). Springs ALWAYS run over `edges` — the drawn arrows. */
	logicalEdges?: ReadonlyArray<LayoutEdge>;
	/** The derived imp nodes' chain linkage (id + members), straight
	 *  from deriveView. Drives the IMP MIDPOINT ANCHOR (owner,
	 *  2026-09-30): an implication node's depth is the average of the
	 *  HIGHEST premise row and the conclusion's row — strictly above
	 *  every premise, strictly below the conclusion, uniform in vertical
	 *  (a row) and radial (a ring) modes. Absent = imp nodes keep the
	 *  legacy orphan exemption (never depth-anchored). */
	impLinks?: ReadonlyArray<ImpLink>;
	/** Cluster centroid pull (the "virtual node" without the node):
	 *  members of each cluster accelerate toward their own cluster's
	 *  centroid. Two O(n) passes per tick — cheaper than a real virtual
	 *  node (which would need one extra link spring per member plus a
	 *  maintained position). Strength 0 or absent = force off.
	 *  Callers supply the partition (Louvain output shape). */
	clusterPull?: {
		clusters: ReadonlyArray<{ members: ReadonlyArray<string>; continentId?: string }>;
		strength: number;
	};
}

/** Link input: edges are undirected for layout purposes. */
export interface LayoutEdge {
	from: string;
	to: string;
}

/** A derived implication node's chain linkage — what the depth pass needs
 *  to anchor the junction between its premises and their conclusion. */
export interface ImpLink {
	/** The imp node's id (arg_-prefixed — the stored chain's id). */
	id: string;
	premises: ReadonlyArray<string>;
	conclusion: string;
}

export const LINK_DISTANCE = 40;
/** Implication-node id prefix (the mint law lives in core/graph.ts's
 *  newGraphChainId). Layout-side: links TOUCHING an imp node get HALF
 *  the base rest length — the argument's geometry (a converging point)
 *  sits tight against its premises/conclusion instead of spread like a
 *  real proposition citizen (owner ruling, rendering arc 2026-09-30). */
const IMP_ID_PREFIX = "arg_";
const impLinkId = (v: string | number | { id: string }): string =>
	typeof v === "object" ? v.id : String(v);
export const CHARGE_STRENGTH = -240; // 2026-09-17: −120 → −240 (user: repulsion default too weak); the default is shared with render-settings (gm-centered in CHARGE_RANGE).
/** Per-tick anchor re-blend: fraction of an anchored node's displacement
 *  from its previous position that SURVIVES each tick. 0.85 = gentle
 *  evolution where forces are strong, stillness where they are not —
 *  the exact FA2-era constant. Position-space (alpha-independent), so it
 *  cannot be overpowered by d3's long-range link springs the way a force-
 *  space anchor can (forceLink is a Hooke spring: strength*(d-L)*alpha). */
const ANCHOR_RETENTION = 0.85;
/** Gravity strengths. d3 manyBody repulsion falls off as 1/d, so two
 *  20-node blobs at distance d push with ~n1*n2*|charge|/d; cluster
 *  spacing settles where that equals g*d*n/2 — g=0.03 lands clusters
 *  ~400 world units apart (the FA2-era density), and the anchor re-blend
 *  (position-space, alpha-independent) keeps gravity's transient sag
 *  from ever moving an anchored node at rest. */
const BOOTSTRAP_GRAVITY = 0.2;
/** Exported: the live sim reuses this so its rest state matches the
 *  server settle's equilibrium (one engine, one rest). */
export const INCREMENTAL_GRAVITY = 0.12;
/** Exported: default cluster-centroid pull strength (tuned by replay —
 *  compact enough to read as blobs, weak enough that cluster shape is
 *  still the edge network's). */
export const CLUSTER_PULL_STRENGTH = 0.15;
const REGION_GAP = LINK_DISTANCE * 3;
export const PLATE_GAP = LINK_DISTANCE * 3;
export const CONTINENT_GAP = LINK_DISTANCE * 8;

/**
 * The one force set. Returns a STOPPED simulation — callers drive it
 * manually (tick-per-frame live, or a bounded tick loop when settling).
 * Deterministic; mutates `nodes` in place (d3 semantics: impure by design,
 * zero per-tick allocation).
 */
export function createGraphSimulation(
	nodes: LayoutNode[],
	edges: ReadonlyArray<LayoutEdge>,
	options: SimOptions = {},
): Simulation<LayoutNode, SimLink> {
	// Link stiffness: d3's default is 1/min(deg) (degree-scaled springs).
	// linkStrength multiplies it, so 1 = unchanged default behavior.
	const degree = new Map<string, number>();
	for (const e of edges) {
		degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
		degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
	}
	const linkStrength = options.linkStrength ?? 1;
	const linkDistance = options.linkDistance ?? LINK_DISTANCE;
	const cp = options.clusterPull;
	const clusterIdx = new Map<string, number>();
	const clusterContinent: Array<string | undefined> = [];
	cp?.clusters.forEach((cluster, i) => {
		clusterContinent.push(cluster.continentId);
		for (const id of cluster.members) clusterIdx.set(id, i);
	});
	const linkCrossKind = (link: SimLink): 0 | 1 | 2 => {
		const from = clusterIdx.get(impLinkId(link.source));
		const to = clusterIdx.get(impLinkId(link.target));
		if (from === undefined || to === undefined || from === to) return 0;
		const ca = clusterContinent[from];
		const cb = clusterContinent[to];
		if (ca !== undefined && cb !== undefined && ca !== cb) return 2;
		return 1;
	};

	const sim = forceSimulation<LayoutNode, SimLink>(nodes)
		.force(
			"link",
			forceLink<LayoutNode, SimLink>(
				edges.map((e) => ({ source: e.from, target: e.to })),
			)
				.id((d) => d.id)
				// Per-link rest length (rendering arc, owner 2026-09-30): a
				// link touching an implication node (arg_-prefixed id — the
				// string form pre-init, the node ref after) gets HALF the
				// base distance, default or user-tuned alike.
				.distance(
					(l) => {
						const cross = linkCrossKind(l);
						if (cross === 2) return linkDistance * 6;
						if (cross === 1) return linkDistance * 3;
						return impLinkId(l.source).startsWith(IMP_ID_PREFIX) || impLinkId(l.target).startsWith(IMP_ID_PREFIX)
							? linkDistance / 2
							: linkDistance;
					},
				)
				.strength(
					(l) => {
						const cross = linkCrossKind(l);
						const crossFactor = cross === 2 ? 0.05 : cross === 1 ? 0.12 : 1;
						return (linkStrength * crossFactor) /
							Math.min(degree.get((l.source as LayoutNode).id) ?? 1, degree.get((l.target as LayoutNode).id) ?? 1);
					},
				),
		)
		.force("charge", forceManyBody<LayoutNode>().strength(options.chargeStrength ?? CHARGE_STRENGTH))
		.alphaDecay(options.alphaDecay ?? 0.0228)
		.velocityDecay(options.velocityDecay ?? 0.4)
		.stop();

	// Gravity, mode-projected: in vertical mode the depth force OWNS the
	// y axis, so gravity goes x-only (it would fight the level lines); in
	// radial mode a center pull is purely radial and would fight the
	// rings, so it is dropped entirely (rings already bound the radius).
	// Depth mode projections (DECIDED 2026-09-13), with the ORPHAN RULE
	// (user-decided, same day): a node with no edges at all has no
	// dependency structure — depth is a property of inference chains, so
	// stamping unconnected propositions onto the baseline / base ring
	// assigns them meaning they don't have. Orphans are exempt from the
	// depth force and keep the REGULAR view's forces instead (full center
	// gravity + full cluster pull, unprojected). AMENDED (owner,
	// 2026-09-30 physics follow-up): in VERTICAL mode the central pole is
	// a HORIZONTAL force for everyone — structured and orphan/imp alike —
	// y belongs to the depth rows and to nothing else; the full regular
	// pull survives only in radial mode (where the rings own the radius).
	const mode = options.depthAnchor?.mode ?? "off";
	// The depth machinery reads the LOGICAL edge list when supplied —
	// structure is inference over propositions, not the drawn geometry.
	const depthEdges = options.logicalEdges ?? edges;
	let orphan: Uint8Array | null = null;
	let depthsComputed: Map<string, number> | null = null;
	if (mode !== "off") {
		const connected = new Set<string>();
		const valid = new Set(nodes.map((n) => n.id));
		for (const e of depthEdges) {
			// Self-loops and dangling endpoints are not a structure (same
			// guards as inferenceDepths).
			if (e.from === e.to || !valid.has(e.from) || !valid.has(e.to)) continue;
			connected.add(e.from);
			connected.add(e.to);
		}
		// Proposition ranks first; then the IMP MIDPOINT ANCHOR (owner,
		// 2026-09-30): an implication node's depth = (highest premise row
		// + conclusion row) / 2 — the junction sits strictly above every
		// premise and strictly below the conclusion (a conclusion is
		// always ≥ highest premise + 1), uniform in both modes: a row in
		// vertical, a ring in radial. Imp ids WITHOUT a supplied link
		// keep the legacy exemption.
		depthsComputed = inferenceDepths(
			nodes.filter((n) => !n.id.startsWith(IMP_ID_PREFIX)),
			depthEdges,
		);
		const anchored = new Set<string>();
		if (options.impLinks) {
			for (const link of options.impLinks) {
				const conclusionDepth = depthsComputed.get(link.conclusion);
				if (conclusionDepth === undefined || link.premises.length === 0) continue;
				let highest = -Infinity;
				let complete = true;
				for (const premise of link.premises) {
					const d = depthsComputed.get(premise);
					if (d === undefined) {
						complete = false;
						break;
					}
					if (d > highest) highest = d;
				}
				if (!complete) continue;
				depthsComputed.set(link.id, (highest + conclusionDepth) / 2);
				anchored.add(link.id);
			}
		}
		orphan = new Uint8Array(nodes.length);
		nodes.forEach((n, i) => {
			// IMP nodes with a midpoint anchor are STRUCTURED (they sit on
			// their half-row); unlinked arg_ ids keep the orphan exemption.
			if (!connected.has(n.id) && !(n.id.startsWith(IMP_ID_PREFIX) && anchored.has(n.id))) orphan![i] = 1;
		});
	}
	const g = options.gravity;
	if (g && mode === "off") {
		sim.force("x", forceX<LayoutNode>(g.x).strength(g.strength));
		sim.force("y", forceY<LayoutNode>(g.y).strength(g.strength));
	} else if (g) {
		// Mode-projected gravity, EXACTLY d3's forceX/forceY math (restoring
		// force × strength × alpha). VERTICAL (owner, 2026-09-30 physics
		// follow-up): the central pole is horizontal-ONLY for EVERY node —
		// structured (the depth force owns y) and orphan/imp alike (an
		// unstructured node has no row to sit on and no pole to sag
		// toward; its y is free). RADIAL: orphans keep the full regular
		// pull; structured nodes get nothing (the rings own the radius).
		const orphanMask = orphan!;
		sim.force("gravity", (alpha: number) => {
			for (let i = 0; i < nodes.length; i++) {
				const n = nodes[i]!;
				if (mode === "vertical") {
					n.vx = (n.vx ?? 0) + (g.x - (n.x ?? 0)) * g.strength * alpha;
				} else if (orphanMask[i]) {
					n.vx = (n.vx ?? 0) + (g.x - (n.x ?? 0)) * g.strength * alpha;
					n.vy = (n.vy ?? 0) + (g.y - (n.y ?? 0)) * g.strength * alpha;
				}
				// radial + structured: nothing — the rings own the radius.
			}
		});
	}

	// Cluster centroid pull: the membership index is resolved ONCE (nodes
	// don't change clusters mid-sim); each tick is two allocation-free
	// O(n) passes (sum, then pull). Singletons (<2 members) skip themselves.
	if (cp && cp.strength > 0 && cp.clusters.length > 0) {
		const nodeCluster = nodes.map((n) => clusterIdx.get(n.id) ?? -1);
		const k = cp.clusters.length;
		const sumX = new Float64Array(k);
		const sumY = new Float64Array(k);
		const cnt = new Float64Array(k);
		const strength = cp.strength;
		// The cluster centroid pull also respects the depth mode: vertical
		// → x-only (the depth force owns y); radial → tangential only
		// (the radial component would drag members off their rings; the
		// tangential component still tightens each cluster's angular
		// spread, which is all clustering needs to do there).
		const ringCx = options.depthAnchor?.center?.x ?? 0;
		const ringCy = options.depthAnchor?.center?.y ?? 0;
		sim.force("clusterPull", (alpha: number) => {
			sumX.fill(0);
			sumY.fill(0);
			cnt.fill(0);
			for (let i = 0; i < nodes.length; i++) {
				const ci = nodeCluster[i]!;
				if (ci < 0) continue;
				const n = nodes[i]!;
				sumX[ci] = sumX[ci]! + (n.x ?? 0);
				sumY[ci] = sumY[ci]! + (n.y ?? 0);
				cnt[ci] = cnt[ci]! + 1;
			}
			for (let i = 0; i < nodes.length; i++) {
				const ci = nodeCluster[i]!;
				if (ci < 0 || (cnt[ci] ?? 0) < 2) continue;
				const n = nodes[i]!;
				const px = n.x ?? 0;
				const py = n.y ?? 0;
				const ux = sumX[ci]! / cnt[ci]! - px;
				const uy = sumY[ci]! / cnt[ci]! - py;
				if (orphan && orphan[i]) {
					// Orphans: full regular-view pull (see the ORPHAN RULE above).
					n.vx = (n.vx ?? 0) + ux * strength * alpha;
					n.vy = (n.vy ?? 0) + uy * strength * alpha;
				} else if (mode === "vertical") {
					n.vx = (n.vx ?? 0) + ux * strength * alpha;
				} else if (mode === "radial") {
					const rx = px - ringCx;
					const ry = py - ringCy;
					const r = Math.hypot(rx, ry);
					if (r > 1e-9) {
						// Tangential component: u − (u·r̂)r̂
						const dot = (ux * rx + uy * ry) / (r * r);
						n.vx = (n.vx ?? 0) + (ux - dot * rx) * strength * alpha;
						n.vy = (n.vy ?? 0) + (uy - dot * ry) * strength * alpha;
					}
				} else {
					n.vx = (n.vx ?? 0) + ux * strength * alpha;
					n.vy = (n.vy ?? 0) + uy * strength * alpha;
				}
			}
		});
		if (mode === "off" && k > 1) {
			// Resolve contact between envelopes as a common velocity for each
			// region. This translates a region without stretching its internal edges.
			const bounds = Array.from({ length: k }, emptyBounds);
			const dx = new Float64Array(k);
			const dy = new Float64Array(k);
			sim.force("regionSeparation", (alpha: number) => {
				for (const box of bounds) resetBounds(box);
				dx.fill(0);
				dy.fill(0);
				for (const node of nodes) {
					const index = clusterIdx.get(node.id);
					if (index !== undefined) extendBounds(bounds[index]!, node.x!, node.y!);
				}
				for (let i = 0; i < k; i++) {
					const a = bounds[i]!;
					if (a.minX === Infinity) continue;
					for (let j = i + 1; j < k; j++) {
						const b = bounds[j]!;
						if (b.minX === Infinity) continue;
						const ca = clusterContinent[i];
						const cb = clusterContinent[j];
						const gap = ca !== undefined && cb !== undefined && ca !== cb ? CONTINENT_GAP : REGION_GAP;
						const x = Math.min(a.maxX - b.minX, b.maxX - a.minX) + gap;
						const y = Math.min(a.maxY - b.minY, b.maxY - a.minY) + gap;
						if (x <= 0 || y <= 0) continue;
						const axis = x <= y ? dx : dy;
						const direction = (axis === dx ? a.minX + a.maxX <= b.minX + b.maxX : a.minY + a.maxY <= b.minY + b.maxY) ? 1 : -1;
						const impulse = direction * Math.min(x, y) * strength * alpha;
						axis[i] = axis[i]! - impulse;
						axis[j] = axis[j]! + impulse;
					}
				}
				for (const node of nodes) {
					const index = clusterIdx.get(node.id);
					if (index === undefined) continue;
					node.vx = node.vx! + dx[index]!;
					node.vy = node.vy! + dy[index]!;
				}
			});
		}
	}

	// ── Inference-depth anchoring ────────────────────────────────────────
	// The rank is COMPUTED (not simulated): per-node target scalar derived
	// from inferenceDepths, then one O(n) pull pass per tick. Soft knob —
	// high strength approaches pinned rows/rings while low strength leaves
	// organic sag.
	const da = options.depthAnchor;
	if (da && da.mode !== "off" && da.strength > 0) {
		// The rank map (propositions + imp midpoint anchors) was computed
		// with the orphan mask above — one pass, shared.
		const depths = depthsComputed!;
		const strength = da.strength;
		const spacing = da.spacing;
		const c = da.center ?? { x: 0, y: 0 };
		const orphanMask = orphan; // ORPHAN RULE: depth skips unstructured nodes
		if (da.mode === "vertical") {
			const baseY = c.y;
			sim.force("depth", (alpha: number) => {
				for (let i = 0; i < nodes.length; i++) {
					if (orphanMask?.[i]) continue;
					const n = nodes[i]!;
					const targetY = baseY - (depths.get(n.id) ?? 0) * spacing;
					n.vy = (n.vy ?? 0) + (targetY - (n.y ?? 0)) * strength * alpha;
				}
			});
		} else {
			const baseR = da.baseRadius ?? 0;
			const cx0 = c.x;
			const cy0 = c.y;
			sim.force("depth", (alpha: number) => {
				for (let i = 0; i < nodes.length; i++) {
					if (orphanMask?.[i]) continue;
					const n = nodes[i]!;
				const dx = (n.x ?? 0) - cx0;
					const dy = (n.y ?? 0) - cy0;
					// Degenerate direction at the exact ring center: nudge
					// outward on a deterministic axis.
					const r = Math.hypot(dx, dy);
					const ux = r > 1e-9 ? dx / r : 1;
					const uy = r > 1e-9 ? dy / r : 0;
					const target = baseR + (depths.get(n.id) ?? 0) * spacing;
					const mag = (target - r) * strength * alpha;
					n.vx = (n.vx ?? 0) + ux * mag;
					n.vy = (n.vy ?? 0) + uy * mag;
				}
			});
		}
	}
	return sim;
}

export interface IncrementalLayoutOptions {
	/** Manual ticks for the settle (default 300 — d3's anneal to alphaMin). */
	ticks?: number;
	/** Per-tick anchor re-blend (default 0.85; 1 = fully pinned). */
	anchorRetention?: number;
	/** Center-of-mass gravity strength override (tuning/A-B experiments;
	 *  defaults to the internal bootstrap/incremental constants). */
	gravityStrength?: number;
	/** Cluster partition (Louvain output shape). Supplied by callers so
	 *  this module stays louvain-free (the browser bundle must not carry
	 *  embedding ledger; absent = no cluster pull. */
	clusters?: ReadonlyArray<{ members: ReadonlyArray<string>; continentId?: string }>;
	/** Cluster centroid pull strength (default CLUSTER_PULL_STRENGTH). */
	clusterPullStrength?: number;
	/** Inference-depth anchoring (see DepthAnchor). `center` defaults to
	 *  the anchored core's centroid. */
	depthAnchor?: DepthAnchor;
	/** The LOGICAL edge list for the depth pass (see SimOptions). */
	logicalEdges?: ReadonlyArray<LayoutEdge>;
	/** The imp chain linkage for the midpoint anchor (see SimOptions). */
	impLinks?: ReadonlyArray<ImpLink>;
	/** Opening a view fixes existing positions and only places new nodes. */
	placeMissingOnly?: boolean;
}

interface Bounds { minX: number; maxX: number; minY: number; maxY: number }

function emptyBounds(): Bounds {
	return { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
}

function resetBounds(bounds: Bounds): void {
	bounds.minX = bounds.minY = Infinity;
	bounds.maxX = bounds.maxY = -Infinity;
}

function extendBounds(bounds: Bounds, x: number, y: number): void {
	bounds.minX = Math.min(bounds.minX, x);
	bounds.maxX = Math.max(bounds.maxX, x);
	bounds.minY = Math.min(bounds.minY, y);
	bounds.maxY = Math.max(bounds.maxY, y);
}

function positionBounds(positions: Iterable<Position>): Bounds {
	const bounds = emptyBounds();
	for (const { x, y } of positions) extendBounds(bounds, x, y);
	return bounds;
}

/** Fit a newly settled region against the nearest side of the occupied envelope. */
function packRegion(local: ReadonlyMap<string, Position>, occupied: ReadonlyMap<string, Position>, preference?: Position): Map<string, Position> {
	if (!occupied.size) return new Map(local);
	const a = positionBounds(occupied.values());
	const b = positionBounds(local.values());
	const cx = (b.minX + b.maxX) / 2;
	const cy = (b.minY + b.maxY) / 2;
	const target = preference ?? { x: (a.minX + a.maxX) / 2, y: (a.minY + a.maxY) / 2 };
	const shifts = [
		{ x: a.maxX + REGION_GAP - b.minX, y: target.y - cy },
		{ x: a.minX - REGION_GAP - b.maxX, y: target.y - cy },
		{ x: target.x - cx, y: a.maxY + REGION_GAP - b.minY },
		{ x: target.x - cx, y: a.minY - REGION_GAP - b.maxY },
	];
	const distance = ({ x, y }: Position) => Math.hypot(cx + x - target.x, cy + y - target.y);
	const shift = shifts.reduce((best, next) => distance(next) < distance(best) ? next : best);
	return new Map(Array.from(local, ([id, { x, y }]) => [id, { x: x + shift.x, y: y + shift.y }]));
}

interface LayoutRegion {
	nodes: Array<Pick<GraphNode, "id">>;
	edges: LayoutEdge[];
	logical: LayoutEdge[];
	external: Set<string>;
}

/** Settle only regions that received nodes. Existing regions are the occupied frame. */
function settleRegions(
	nodes: ReadonlyArray<Pick<GraphNode, "id">>, edges: ReadonlyArray<LayoutEdge>,
	previous: ReadonlyMap<string, Position>, options: IncrementalLayoutOptions,
): Map<string, Position> {
	const clusters = options.clusters!;
	const groups = Array.from({ length: clusters.length + 1 }, (): LayoutRegion => ({
		nodes: [], edges: [], logical: [], external: new Set(),
	}));
	const membership = new Map<string, number>();
	clusters.forEach(({ members }, index) => members.forEach((id) => membership.set(id, index)));
	for (const node of nodes) {
		const index = membership.get(node.id) ?? groups.length - 1;
		membership.set(node.id, index);
		groups[index]!.nodes.push(node);
	}
	for (const edge of edges) {
		const index = membership.get(edge.from);
		if (index !== undefined && index === membership.get(edge.to)) groups[index]!.edges.push(edge);
	}
	for (const edge of options.logicalEdges ?? edges) {
		const from = membership.get(edge.from);
		const to = membership.get(edge.to);
		if (from === undefined || to === undefined) continue;
		if (from === to) groups[from]!.logical.push(edge);
		else {
			groups[from]!.external.add(edge.to);
			groups[to]!.external.add(edge.from);
		}
	}
	const result = new Map<string, Position>();
	for (const { id } of nodes) {
		const point = previous.get(id);
		if (point) result.set(id, point);
	}
	const pending = groups.filter(({ nodes }) => nodes.some(({ id }) => !previous.has(id)))
		.map((group) => ({ group, warm: group.nodes.some(({ id }) => previous.has(id)) }));
	// Warm groups first, so cold packing sees the entire updated occupied envelope.
	pending.sort((a, b) => Number(b.warm) - Number(a.warm));
	for (const { group, warm } of pending) {
		const local = incrementalLayout(group.nodes, group.edges, previous, {
			...options, clusters: undefined, logicalEdges: group.logical,
			gravityStrength: options.gravityStrength ?? (INCREMENTAL_GRAVITY + (options.clusterPullStrength ?? CLUSTER_PULL_STRENGTH)),
		});
		const near = [...group.external].flatMap((id) => result.get(id) ?? []);
		const preference = near.length ? {
			x: near.reduce((sum, p) => sum + p.x, 0) / near.length,
			y: near.reduce((sum, p) => sum + p.y, 0) / near.length,
		} : undefined;
		const placed = warm ? local : packRegion(local, result, preference);
		for (const [id, point] of placed) result.set(id, point);
	}
	return result;
}

function placeMissingPositions(
	nodes: ReadonlyArray<Pick<GraphNode, "id">>, edges: ReadonlyArray<LayoutEdge>, previous: ReadonlyMap<string, Position>,
): Map<string, Position> {
	const positions = new Map<string, Position>();
	const neighbors = new Map(nodes.map(({ id }) => [id, new Set<string>()]));
	for (const { id } of nodes) {
		const saved = previous.get(id);
		if (saved) positions.set(id, saved);
	}
	if (positions.size === nodes.length) return positions;
	for (const { from, to } of edges) {
		if (from === to || !neighbors.has(from) || !neighbors.has(to)) continue;
		neighbors.get(from)!.add(to);
		neighbors.get(to)!.add(from);
	}
	const spacing = 48;
	const columns = Math.ceil(Math.sqrt(nodes.length));
	let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const point of positions.values()) {
		minX = Math.min(minX, point.x);
		maxX = Math.max(maxX, point.x);
		maxY = Math.max(maxY, point.y);
	}
	const startX = positions.size ? (minX + maxX) / 2 - columns * spacing / 2 : 0;
	const startY = positions.size ? maxY + spacing : 0;
	const queue = [...positions.keys()];
	let cursor = 0, roots = 0;
	const spread = () => {
		for (; cursor < queue.length; cursor++) {
			const parent = queue[cursor]!;
			let lane = 0;
			for (const id of neighbors.get(parent)!) {
				if (positions.has(id)) continue;
				let x = 0, y = 0, count = 0;
				for (const adjacent of neighbors.get(id)!) {
					const point = positions.get(adjacent);
					if (point) { x += point.x; y += point.y; count++; }
				}
				const angle = seededRandom(parent)() * Math.PI * 2 + lane * 2.39996323;
				const radius = spacing * Math.sqrt(1 + lane++ / 5);
				positions.set(id, { x: x / count + Math.cos(angle) * radius, y: y / count + Math.sin(angle) * radius });
				queue.push(id);
			}
		}
	};
	spread();
	for (const { id } of nodes) {
		if (positions.has(id)) continue;
		positions.set(id, { x: startX + (roots % columns) * spacing * 2, y: startY + Math.floor(roots++ / columns) * spacing * 2 });
		queue.push(id);
		spread();
	}
	// A few Jacobi steps move only the missing coordinates. Saved neighbors are fixed anchors.
	for (let iteration = 0; iteration < 3; iteration++) {
		const updates = new Map<string, Position>();
		for (const { id } of nodes) {
			if (previous.has(id)) continue;
			const point = positions.get(id)!;
			let dx = 0, dy = 0, count = 0;
			for (const adjacent of neighbors.get(id)!) {
				const other = positions.get(adjacent)!;
				const distance = Math.hypot(other.x - point.x, other.y - point.y);
				if (!distance) continue;
				const strength = (distance - spacing) / distance;
				dx += (other.x - point.x) * strength;
				dy += (other.y - point.y) * strength;
				count++;
			}
			if (count) updates.set(id, { x: point.x + 0.2 * dx / count, y: point.y + 0.2 * dy / count });
		}
		for (const [id, point] of updates) positions.set(id, point);
	}
	return positions;
}

/**
 * One incremental settle. `nodes`/`edges` describe the CURRENT graph;
 * `previous` is the positions ledger (empty on the very first settle —
 * then this degrades to a seeded-scatter bootstrap). Returns positions
 * for EVERY node in `nodes`.
 */
export function incrementalLayout(
	nodes: ReadonlyArray<Pick<GraphNode, "id">>,
	edges: ReadonlyArray<LayoutEdge>,
	previous: ReadonlyMap<string, Position>,
	options: IncrementalLayoutOptions = {},
): Map<string, Position> {
	if (options.placeMissingOnly) return placeMissingPositions(nodes, edges, previous);
	if (options.clusters?.length && (!options.depthAnchor || options.depthAnchor.mode === "off")) {
		return settleRegions(nodes, edges, previous, options);
	}
	const retention = options.anchorRetention ?? ANCHOR_RETENTION;

	// Anchors: the warm-start set (the previous rest state).
	const anchors = new Map<string, Position>();
	for (const node of nodes) {
		const prev = previous.get(node.id);
		if (prev) anchors.set(node.id, { x: prev.x, y: prev.y });
	}
	// On large anchored graphs where only a small batch of new nodes arrived,
	// strong anchor retention settles the neighborhood much faster than a full
	// 300-tick cold bootstrap. Keep explicit options.ticks and small graphs intact.
	const newNodeCount = nodes.length - anchors.size;
	const ticks = options.ticks ?? (
		anchors.size >= 200 && newNodeCount <= anchors.size * 0.25
			? Math.min(180, Math.max(80, 70 + newNodeCount * 2))
			: 300
	);

	// The anchored core's bounding box + centroid, for rim seeds.
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let cx = 0;
	let cy = 0;
	for (const a of anchors.values()) {
		minX = Math.min(minX, a.x);
		maxX = Math.max(maxX, a.x);
		minY = Math.min(minY, a.y);
		maxY = Math.max(maxY, a.y);
		cx += a.x;
		cy += a.y;
	}
	const hasCore = anchors.size > 0;
	if (hasCore) {
		cx /= anchors.size;
		cy /= anchors.size;
	}
	const coreRadius = hasCore ? Math.hypot(Math.max(maxX - cx, cx - minX), Math.max(maxY - cy, cy - minY)) : 1;

	// Adjacency for neighbor seeding (undirected: edges include assertions).
	const adjacency = new Map<string, string[]>();
	const linkTo = (a: string, b: string): void => {
		if (a === b) return;
		let list = adjacency.get(a);
		if (!list) adjacency.set(a, (list = []));
		list.push(b);
	};
	for (const e of options.logicalEdges ?? edges) {
		linkTo(e.from, e.to);
		linkTo(e.to, e.from);
	}
	if (options.logicalEdges) for (const { from, to } of edges) {
		if (from.startsWith(IMP_ID_PREFIX)) linkTo(from, to);
		if (to.startsWith(IMP_ID_PREFIX)) linkTo(to, from);
	}
	// The rim radius derives from the CONNECTED core's mean radius — orphans
	// never inflate it (a max-span-based radius feeds back: each batch's rim
	// pushes the next batch's rim farther out). 1.7x matches the density the
	// FA2-era settle produced.
	let rimRadius = 0;
	let connectedAnchored = 0;
	for (const [id, a] of anchors) {
		if ((adjacency.get(id)?.length ?? 0) === 0) continue;
		connectedAnchored++;
		rimRadius += Math.hypot(a.x - cx, a.y - cy);
	}
	if (connectedAnchored > 0) rimRadius = (rimRadius / connectedAnchored) * 1.7;
	else if (hasCore) rimRadius = coreRadius * 1.15;
	rimRadius += 4;

	const seeds = new Map<string, Position>(anchors);
	const rimSeed = (id: string): Position => {
		const rand = seededRandom(id);
		const angle = rand() * Math.PI * 2;
		const radius = rimRadius + rand() * 8;
		return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius };
	};
	if (hasCore) {
		const pending = new Set<string>();
		for (const { id } of nodes) {
			if (!anchors.has(id) && adjacency.has(id)) pending.add(id);
		}
		// Follow only the previous wave's edges to find candidates. Read
		// seeds before publishing the next wave so peers cannot influence
		// one another's seeds based on traversal order.
		const seedConnected = (start: Iterable<string>): void => {
			let frontier = start;
			while (pending.size > 0) {
				const wave: string[] = [];
				for (const id of frontier) {
					for (const neighbor of adjacency.get(id) ?? []) {
						if (pending.delete(neighbor)) wave.push(neighbor);
					}
				}
				if (wave.length === 0) break;
				const positions = wave.map((id): Position => {
					let sx = 0;
					let sy = 0;
					let found = 0;
					for (const neighbor of adjacency.get(id)!) {
						const seed = seeds.get(neighbor);
						if (!seed) continue;
						sx += seed.x;
						sy += seed.y;
						found++;
					}
					const rand = seededRandom(id);
					return { x: sx / found + (rand() - 0.5) * 8, y: sy / found + (rand() - 0.5) * 8 };
				});
				wave.forEach((id, i) => seeds.set(id, positions[i]!));
				frontier = wave;
			}
		};
		seedConnected(anchors.keys());
		// Each remaining linked group starts at one rim spot, chosen by its
		// smallest id. Seed its neighbors without anchoring the group; the
		// ordinary settle is free to move it.
		for (const root of [...pending].sort()) {
			if (!pending.delete(root)) continue;
			seeds.set(root, rimSeed(root));
			seedConnected([root]);
		}
	}

	// Seeds for new connected nodes are free to settle. Only an edgeless orphan
	// on its region's rim has an intended rest position before simulation.
	const simNodes: LayoutNode[] = nodes.map((node) => {
		let seed = seeds.get(node.id);
		if (!seed && hasCore) {
			seed = rimSeed(node.id);
			anchors.set(node.id, seed);
		} else if (!seed) {
			const rand = seededRandom(node.id);
			seed = { x: (rand() - 0.5) * 100, y: (rand() - 0.5) * 100 };
		}
		let x = seed.x;
		const y = seed.y;
		if (x === 0 && y === 0) x = 0.5;
		return { id: node.id, x, y };
	});

	const sim = createGraphSimulation(simNodes, edges, {
		gravity: {
			x: cx,
			y: cy,
			strength: options.gravityStrength ?? (hasCore ? INCREMENTAL_GRAVITY : BOOTSTRAP_GRAVITY),
		},
		clusterPull: options.clusters
			? { clusters: options.clusters, strength: options.clusterPullStrength ?? CLUSTER_PULL_STRENGTH }
			: undefined,
		depthAnchor:
			options.depthAnchor && options.depthAnchor.mode !== "off"
				? { ...options.depthAnchor, center: options.depthAnchor.center ?? { x: cx, y: cy } }
				: options.depthAnchor,
		logicalEdges: options.logicalEdges,
		impLinks: options.impLinks,
	});
	const dMode = options.depthAnchor?.mode ?? "off";
	const dCenter = options.depthAnchor?.center ?? { x: cx, y: cy };
	const byId = new Map(simNodes.map((n) => [n.id, n]));
	for (let i = 0; i < ticks; i++) {
		sim.tick();
		// Anchor re-blend (position space, alpha-independent — see the
		// ANCHOR_RETENTION note). Pinned nodes (fx/fy) are left to d3.
		// DEPTH-MODE PROJECTION: the re-blend preserves the user's
		// arrangement in the FREE dimension only — x in vertical mode, the
		// angle in radial mode — because the depth force owns the
		// constrained dimension (a node's level/ring is meaning, not
		// memory). Off-mode: full 2D blend as before.
		if (hasCore && retention < 1) {
			for (const [id, a] of anchors) {
				const n = byId.get(id);
				if (!n || n.fx != null || n.fy != null) continue;
				const x = n.x ?? 0;
				const y = n.y ?? 0;
				if (dMode === "vertical") {
					n.x = a.x + (x - a.x) * retention;
				} else if (dMode === "radial") {
					const rx = x - dCenter.x;
					const ry = y - dCenter.y;
					const r = Math.hypot(rx, ry);
					const ax = a.x - dCenter.x;
					const ay = a.y - dCenter.y;
					const ar = Math.hypot(ax, ay);
					if (r > 1e-9 && ar > 1e-9) {
						const theta = Math.atan2(ry, rx);
						const thetaA = Math.atan2(ay, ax);
						const blended = thetaA + Math.atan2(Math.sin(theta - thetaA), Math.cos(theta - thetaA)) * retention;
						n.x = dCenter.x + r * Math.cos(blended);
						n.y = dCenter.y + r * Math.sin(blended);
					}
				} else {
					n.x = a.x + (x - a.x) * retention;
					n.y = a.y + (y - a.y) * retention;
				}
			}
		}
	}

	const out = new Map<string, Position>();
	for (const n of simNodes) out.set(n.id, { x: n.x ?? 0, y: n.y ?? 0 });
	return out;
}

export interface HierarchicalLayoutContinent {
	id: string;
	plates: ReadonlyArray<{ id: string; members: ReadonlyArray<string> }>;
}

interface PlacedBox {
	id: string;
	bounds: Bounds;
	cx: number;
	cy: number;
	positions: Map<string, Position>;
}

function boxesOverlapWithGap(a: Bounds, b: Bounds, gap: number): boolean {
	return a.minX < b.maxX + gap && a.maxX + gap > b.minX && a.minY < b.maxY + gap && a.maxY + gap > b.minY;
}

function shiftBounds(b: Bounds, dx: number, dy: number): Bounds {
	return { minX: b.minX + dx, maxX: b.maxX + dx, minY: b.minY + dy, maxY: b.maxY + dy };
}

function centerPositions(positions: ReadonlyMap<string, Position>): { positions: Map<string, Position>; bounds: Bounds } {
	const raw = positionBounds(positions.values());
	if (raw.minX === Infinity) return { positions: new Map(), bounds: raw };
	const cx = (raw.minX + raw.maxX) / 2;
	const cy = (raw.minY + raw.maxY) / 2;
	const centered = new Map<string, Position>();
	for (const [id, p] of positions) centered.set(id, { x: p.x - cx, y: p.y - cy });
	return { positions: centered, bounds: shiftBounds(raw, -cx, -cy) };
}

/** Pack local boxes around a preferred anchor with guaranteed minimum gap and zero overlap. */
function packBoxes(
	items: ReadonlyArray<{ id: string; positions: Map<string, Position>; bounds: Bounds }>,
	gap: number,
	aspectX: number,
	affinity: (a: string, b: string) => number,
): PlacedBox[] {
	const placed: PlacedBox[] = [];
	for (const item of items) {
		if (item.bounds.minX === Infinity) continue;
		if (placed.length === 0) {
			placed.push({ id: item.id, bounds: item.bounds, cx: 0, cy: 0, positions: new Map(item.positions) });
			continue;
		}
		// Compute weighted preference center from affinity to already-placed boxes
		let prefX = 0;
		let prefY = 0;
		let weightSum = 0;
		for (const existing of placed) {
			const w = affinity(item.id, existing.id);
			if (w > 0) {
				prefX += existing.cx * w;
				prefY += existing.cy * w;
				weightSum += w;
			}
		}
		if (weightSum > 0) {
			prefX /= weightSum;
			prefY /= weightSum;
		}
		const halfW = (item.bounds.maxX - item.bounds.minX) / 2;
		const halfH = (item.bounds.maxY - item.bounds.minY) / 2;
		const baseAngle = seededRandom(item.id)() * Math.PI * 2;
		const stepR = Math.max(24, gap * 0.35);
		let chosenX = prefX;
		let chosenY = prefY;
		let found = false;
		for (let ring = 1; ring <= 140 && !found; ring++) {
			const r = ring * stepR;
			const samples = Math.min(36, 12 + Math.floor(ring / 3) * 4);
			let bestDist = Infinity;
			let bestX = 0;
			let bestY = 0;
			for (let s = 0; s < samples; s++) {
				const angle = baseAngle + (s / samples) * Math.PI * 2;
				const tx = prefX + Math.cos(angle) * r * aspectX;
				const ty = prefY + Math.sin(angle) * r;
				const cand: Bounds = { minX: tx - halfW, maxX: tx + halfW, minY: ty - halfH, maxY: ty + halfH };
				if (placed.some((p) => boxesOverlapWithGap(cand, p.bounds, gap))) continue;
				const d = Math.hypot((tx - prefX) / aspectX, ty - prefY);
				if (d < bestDist) {
					bestDist = d;
					bestX = tx;
					bestY = ty;
					found = true;
				}
			}
			if (found) {
				chosenX = bestX;
				chosenY = bestY;
			}
		}
		if (!found) {
			const env = positionBounds(placed.flatMap((p) => [{ x: p.bounds.minX, y: p.bounds.minY }, { x: p.bounds.maxX, y: p.bounds.maxY }]));
			chosenX = env.maxX + gap + halfW;
			chosenY = (env.minY + env.maxY) / 2;
		}
		const shifted = new Map<string, Position>();
		for (const [id, p] of item.positions) shifted.set(id, { x: p.x + chosenX, y: p.y + chosenY });
		placed.push({
			id: item.id,
			bounds: shiftBounds(item.bounds, chosenX, chosenY),
			cx: chosenX,
			cy: chosenY,
			positions: shifted,
		});
	}
	return placed;
}

/**
 * Two-tier hierarchical layout (Continents -> Plates):
 * 1. Each plate settles compactly in local coordinates with its own edges;
 * 2. Plates inside the same continent pack cleanly with PLATE_GAP separation
 *    (keeping large sources' internal topic plates visually distinct);
 * 3. Continents pack cleanly with CONTINENT_GAP separation (wide-screen friendly).
 */
export function hierarchicalRegionLayout(
	nodes: ReadonlyArray<Pick<GraphNode, "id">>,
	edges: ReadonlyArray<LayoutEdge>,
	hierarchy: ReadonlyArray<HierarchicalLayoutContinent>,
	options: Pick<IncrementalLayoutOptions, "logicalEdges" | "impLinks"> = {},
): Map<string, Position> {
	if (nodes.length === 0) return new Map();
	const nodeById = new Map(nodes.map((n) => [n.id, n]));
	const plateOf = new Map<string, string>();
	for (const cont of hierarchy) {
		for (const plate of cont.plates) {
			for (const id of plate.members) if (nodeById.has(id)) plateOf.set(id, plate.id);
		}
	}

	// Count cross-plate edges for packing affinity inside each continent
	const plateEdges = new Map<string, number>();
	const edgeKey = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
	for (const edge of options.logicalEdges ?? edges) {
		const pa = plateOf.get(edge.from);
		const pb = plateOf.get(edge.to);
		if (pa && pb && pa !== pb) {
			const k = edgeKey(pa, pb);
			plateEdges.set(k, (plateEdges.get(k) ?? 0) + 1);
		}
	}

	const continentBoxes: Array<{ id: string; positions: Map<string, Position>; bounds: Bounds }> = [];
	const assigned = new Set<string>();

	for (const cont of hierarchy) {
		const localPlates: Array<{ id: string; positions: Map<string, Position>; bounds: Bounds; count: number }> = [];
		for (const plate of cont.plates) {
			const plateNodes = plate.members.flatMap((id) => {
				const n = nodeById.get(id);
				return n && !assigned.has(id) ? [n] : [];
			});
			if (plateNodes.length === 0) continue;
			const plateSet = new Set(plateNodes.map((n) => n.id));
			for (const id of plateSet) assigned.add(id);
			const internalEdges = edges.filter((e) => plateSet.has(e.from) && plateSet.has(e.to));
			const internalLogical = (options.logicalEdges ?? edges).filter((e) => plateSet.has(e.from) && plateSet.has(e.to));

			// Separate connected nodes from pure isolated nodes inside this plate so orphans orbit cleanly on the plate rim
			const connected = new Set<string>();
			for (const e of internalEdges) {
				connected.add(e.from);
				connected.add(e.to);
			}
			const connNodes = plateNodes.filter((n) => connected.has(n.id));
			const orphanNodes = plateNodes.filter((n) => !connected.has(n.id));

			const localPos = new Map<string, Position>();
			if (connNodes.length > 0) {
				const settled = incrementalLayout(connNodes, internalEdges, new Map(), {
					logicalEdges: internalLogical,
					gravityStrength: 0.28,
					ticks: Math.min(260, Math.max(120, 100 + connNodes.length)),
				});
				for (const [id, p] of settled) localPos.set(id, p);
			}
			if (orphanNodes.length > 0) {
				const connBounds = positionBounds(localPos.values());
				const cx = connBounds.minX === Infinity ? 0 : (connBounds.minX + connBounds.maxX) / 2;
				const cy = connBounds.minY === Infinity ? 0 : (connBounds.minY + connBounds.maxY) / 2;
				const baseR = connBounds.minX === Infinity
					? 0
					: Math.hypot((connBounds.maxX - connBounds.minX) / 2, (connBounds.maxY - connBounds.minY) / 2) + LINK_DISTANCE * 0.9;
				// Place orphans in compact phyllotaxis rings around the connected core (or center if all orphans)
				const golden = 2.399963229728653;
				const spacing = LINK_DISTANCE * 0.72;
				orphanNodes.sort((a, b) => (a.id < b.id ? -1 : 1));
				orphanNodes.forEach((node, idx) => {
					const r = baseR > 0
						? baseR + spacing * 0.55 * Math.sqrt(idx + 1)
						: spacing * 0.75 * Math.sqrt(idx + 1);
					const theta = idx * golden + seededRandom(plate.id)() * Math.PI * 2;
					localPos.set(node.id, { x: cx + Math.cos(theta) * r, y: cy + Math.sin(theta) * r });
				});
			}

			const { positions, bounds } = centerPositions(localPos);
			localPlates.push({ id: plate.id, positions, bounds, count: plateNodes.length });
		}
		if (localPlates.length === 0) continue;
		localPlates.sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1));
		const packedPlates = packBoxes(localPlates, PLATE_GAP, 1.15, (a, b) => plateEdges.get(edgeKey(a, b)) ?? 0);
		const contPositions = new Map<string, Position>();
		for (const p of packedPlates) {
			for (const [id, pt] of p.positions) contPositions.set(id, pt);
		}
		const centeredCont = centerPositions(contPositions);
		continentBoxes.push({ id: cont.id, ...centeredCont });
	}

	// Pack continents with wide CONTINENT_GAP separation (horizontal bias for landscape screens)
	const packedContinents = packBoxes(continentBoxes, CONTINENT_GAP, 1.45, () => 0);
	const result = new Map<string, Position>();
	for (const c of packedContinents) {
		for (const [id, pt] of c.positions) result.set(id, pt);
	}

	// Reposition cross-plate implication junctions to the midpoint of their connected propositions
	// so cross-plate reasoning arrows flow cleanly between plates without detours.
	if (options.impLinks?.length) {
		for (const link of options.impLinks) {
			const endpointIds = [...link.premises, link.conclusion];
			const distinctPlates = new Set(endpointIds.map((id) => plateOf.get(id)).filter((p): p is string => Boolean(p)));
			if (distinctPlates.size < 2) continue;
			let sx = 0;
			let sy = 0;
			let count = 0;
			for (const id of endpointIds) {
				const pt = result.get(id);
				if (pt) {
					sx += pt.x;
					sy += pt.y;
					count++;
				}
			}
			if (count > 0) result.set(link.id, { x: sx / count, y: sy / count });
		}
	}

	// Place any unassigned nodes safely outside
	const stray = nodes.filter((n) => !result.has(n.id));
	if (stray.length > 0) {
		const env = positionBounds(result.values());
		const startX = env.minX === Infinity ? 0 : env.maxX + CONTINENT_GAP;
		const startY = env.minY === Infinity ? 0 : (env.minY + env.maxY) / 2;
		stray.forEach((n, i) => {
			result.set(n.id, { x: startX + (i % 6) * LINK_DISTANCE, y: startY + Math.floor(i / 6) * LINK_DISTANCE });
		});
	}
	return result;
}
