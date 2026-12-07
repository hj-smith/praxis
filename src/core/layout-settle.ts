import type { GraphChain, GraphNode, Position } from "./contracts.ts";
import { incrementalLayout, LINK_DISTANCE } from "./layout.ts";
import { attachImpToCommunities, birthSessionPartition } from "./session-clusters.ts";
import { deriveView, getGraph } from "./graph.ts";

/**
 * The merge-time settle: recompute the resting layout from the CURRENT
 * graph + the positions ledger, and replace the ledger. Called by the
 * extraction pipeline after every merge (the sole writer) and by the
 * positions-commit endpoint when the graph grew under a live-physics
 * commit (client positions become the anchor set). Synchronous — it must
 * finish before the next /api/graph fetch reflects the change.
 *
 * CHAINS-PRIMARY (owner, 2026-09-30): the settle lays out the DERIVED
 * view — propositions AND the derived implication nodes (one per chain,
 * arg_ ids) over the derived untyped arrows — so positions exist for
 * every node the canvas renders. Implication nodes participate in the
 * physics as regular nodes (rendering specialization comes later).
 *
 * SPLIT FROM layout.ts deliberately (2026-09-13): layout.ts is in the
 * browser barrel, and the settle needs the cluster partition for the
 * cluster centroid pull — this module must not ship in the client bundle.
 * Server code imports it DIRECTLY; it is never re-exported through
 * src/core/index.ts.
 */
export function settleGraphLayout(graphStore: {
	readNodes(): GraphNode[];
	readChains(): GraphChain[];
	readPositions(): Record<string, Position>;
	writePositions(positions: Record<string, Position>): void;
}): void {
	const graph = getGraph(graphStore);
	if (graph.nodes.length === 0) return;
	const view = deriveView(graph);
	const previous = new Map(Object.entries(graphStore.readPositions()));
	// The cluster partition for the centroid pull: the SAME birth-session
	// partition the snapshot renders (derived from provenance on read —
	// core/session-clusters.ts, wave 7) — one cluster concept everywhere.
	// PROPOSITIONS ONLY (owner, 2026-09-30): implication nodes never
	// partition; the stored world clusters, its image follows.
	const communities = birthSessionPartition(graph.nodes);
	// The SAME imp-node assignment the snapshot renders (majority among
	// premises' births — core/session-clusters.ts): the resting ledger and
	// the live sim must agree on where bundles belong, or the first live
	// tick would fight the settle. Unfiltered here (settle pulls every
	// community, hulls are a canvas-only concern).
	attachImpToCommunities(communities, graph.nodes, graph.chains);
	const next = incrementalLayout(view.nodes, view.edges, previous, {
		clusters: communities,
		logicalEdges: view.logicalEdges,
		impLinks: view.impLinks,
	});
	graphStore.writePositions(Object.fromEntries(next));
}

/** Repair the legacy rim scatter only where a disconnected source is both
 * stretched and mostly inside a larger source. All other coordinates stay put. */
export function repairLegacyRegionLayout(graphStore: {
	readNodes(): GraphNode[];
	readChains(): GraphChain[];
}, positions: Record<string, Position>): Record<string, Position> {
	const graph = getGraph(graphStore);
	const view = deriveView(graph);
	const communities = birthSessionPartition(graph.nodes);
	const membership = new Map(communities.flatMap(({ id, members }) => members.map((member) => [member, id] as const)));
	const external = new Set<string>();
	const lengths = new Map<string, number[]>();
	for (const { from, to } of view.logicalEdges) {
		const source = membership.get(from);
		const target = membership.get(to);
		if (source !== target) {
			if (source) external.add(source);
			if (target) external.add(target);
		} else if (source && positions[from] && positions[to]) {
			const a = positions[from]!;
			const b = positions[to]!;
			const edges = lengths.get(source) ?? [];
			edges.push(Math.hypot(a.x - b.x, a.y - b.y));
			lengths.set(source, edges);
		}
	}
	const affected = new Set<string>();
	const larger: Array<{ minX: number; maxX: number; minY: number; maxY: number }> = [];
	for (const { id, members } of communities) {
		const points = members.flatMap((member) => positions[member] ?? []);
		if (!points.length) continue;
		const edges = lengths.get(id)?.sort((a, b) => a - b) ?? [];
		const stretched = edges.length >= 3 && edges[Math.floor(edges.length / 2)]! > LINK_DISTANCE * 4;
		if (!external.has(id) && stretched && larger.some((box) => points.filter(({ x, y }) =>
				x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY).length > points.length / 2)) {
			affected.add(id);
			continue;
		}
		larger.push(points.reduce((box, { x, y }) => ({
			minX: Math.min(box.minX, x), maxX: Math.max(box.maxX, x),
			minY: Math.min(box.minY, y), maxY: Math.max(box.maxY, y),
		}), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }));
	}
	if (!affected.size) return positions;
	attachImpToCommunities(communities, graph.nodes, graph.chains);
	const moving = communities.filter(({ id }) => affected.has(id)).flatMap(({ members }) => members);
	const anchored = new Map(Object.entries(positions));
	for (const id of moving) anchored.delete(id);
	const next = incrementalLayout(view.nodes, view.edges, anchored, {
		clusters: communities, logicalEdges: view.logicalEdges, impLinks: view.impLinks,
	});
	const repaired = { ...positions };
	for (const id of moving) repaired[id] = next.get(id)!;
	return repaired;
}
