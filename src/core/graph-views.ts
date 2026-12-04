import type { GraphChain, GraphNode } from "./contracts.ts";
import type { TerrainHistory, TerrainMemoryBand, NodeLearnState } from "./graph-terrain.ts";

export const graphModes = ["map", "tree", "sources", "memory", "local"] as const;
export type GraphMode = typeof graphModes[number];
export type Footprint = 0 | 7 | 30;
type Chain = Pick<GraphChain, "premises" | "conclusion">;

export function graphActivity(nodes: readonly GraphNode[], terrain: TerrainHistory, at: number) {
	const activity: Record<string, number> = {};
	const add = (id: string, time: number) => {
		if (Number.isFinite(time) && time <= at && time > (activity[id] ?? -Infinity)) activity[id] = time;
	};
	for (const event of terrain.events) add(event.nodeId, event.at);
	for (const node of nodes) for (const { chatId } of node.provenance) {
		const session = terrain.sessions[chatId];
		if (session) add(node.id, Date.parse(session.createdAt));
	}
	return activity;
}

export function footprintIds(activity: Record<string, number>, days: Footprint, at: number) {
	return days === 0 ? null : new Set(Object.entries(activity)
		.filter(([, time]) => time <= at && time >= at - days * 86_400_000).map(([id]) => id));
}

export function graphLevels(chains: readonly Chain[], root: string | undefined, mode: "tree" | "local") {
	const levels = new Map<string, number>();
	if (!root) return levels;
	const adjacent = new Map<string, Set<string>>();
	const add = (id: string, neighbor: string) => {
		if (!adjacent.has(id)) adjacent.set(id, new Set());
		adjacent.get(id)!.add(neighbor);
	};
	for (const { premises, conclusion } of chains) for (const premise of premises) {
		add(conclusion, premise);
		if (mode === "local") add(premise, conclusion);
	}
	levels.set(root, 0);
	const queue = [root];
	for (const id of queue) {
		const level = levels.get(id)!;
		if (mode === "local" && level === 2) continue;
		for (const next of adjacent.get(id) ?? []) {
			if (levels.has(next)) continue;
			if (mode === "tree" && levels.size === 150) break;
			levels.set(next, level + 1);
			queue.push(next);
		}
	}
	if (mode === "local") return levels;
	// A shared premise can have both a short and a long route to the root.
	// Layer the bounded subgraph by the longest acyclic route.
	const dependencies = new Map(queue.map((id) => [id, 0]));
	for (const id of queue) for (const next of adjacent.get(id) ?? []) {
		if (dependencies.has(next)) dependencies.set(next, dependencies.get(next)! + 1);
	}
	const ready = queue.filter((id) => dependencies.get(id) === 0);
	for (const id of ready) for (const next of adjacent.get(id) ?? []) {
		if (!dependencies.has(next)) continue;
		levels.set(next, Math.max(levels.get(next)!, levels.get(id)! + 1));
		const remaining = dependencies.get(next)! - 1;
		dependencies.set(next, remaining);
		if (remaining === 0) ready.push(next);
	}
	return levels;
}

export function graphModeIds(
	nodes: readonly GraphNode[], mode: GraphMode, levels: ReadonlyMap<string, number>,
	source: string | undefined, states: ReadonlyMap<string, NodeLearnState>, band: (id: string) => TerrainMemoryBand,
): ReadonlySet<string> | null {
	if (mode === "map") return null;
	if (mode === "tree" || mode === "local") return new Set(levels.keys());
	return new Set(nodes.filter((node) => mode === "sources"
		? node.provenance.some(({ chatId }) => chatId === source)
		: band(node.id) === "forgotten" || band(node.id) === "due" || states.get(node.id)?.struggling).map(({ id }) => id));
}
