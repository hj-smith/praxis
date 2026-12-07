import type { GraphChain, GraphNode } from "./contracts/graph.ts";
import type { NodeLearnMemory, NodeLearnState } from "./graph-terrain.ts";
import { FIRE_ROUTE_CREDIT } from "./graph-learning.ts";
import { inferenceDepths } from "./layout.ts";

type RouteNode = Pick<GraphNode, "id">;
type RouteChain = Pick<GraphChain, "id" | "premises" | "conclusion">;
type LearnStates = ReadonlyMap<string, NodeLearnState>;

interface RouteIndex {
	ids: Set<string>;
	chains: RouteChain[];
	incoming: Map<string, RouteChain[]>;
	parents: Map<string, string[]>;
	children: Map<string, string[]>;
}

function indexGraph(nodes: readonly RouteNode[], chains: readonly RouteChain[]): RouteIndex {
	const ids = new Set(nodes.map(({ id }) => id));
	const valid = chains.filter(({ conclusion, premises }) =>
		ids.has(conclusion) && premises.length > 0 && premises.every((id) => ids.has(id)));
	const incoming = new Map<string, RouteChain[]>();
	const children = new Map<string, string[]>();
	const parents = new Map<string, string[]>();
	for (const chain of valid) {
		const { conclusion, premises } = chain;
		if (!incoming.has(conclusion)) incoming.set(conclusion, []);
		incoming.get(conclusion)!.push(chain);
		if (!parents.has(conclusion)) parents.set(conclusion, []);
		parents.get(conclusion)!.push(...premises);
		for (const id of premises) {
			if (!children.has(id)) children.set(id, []);
			children.get(id)!.push(conclusion);
		}
	}
	return { ids, chains: valid, incoming, parents, children };
}

function postOrder(target: string, parents: ReadonlyMap<string, readonly string[]>) {
	const visited = new Set([target]);
	const ordered: string[] = [];
	const stack = [{ id: target, next: 0 }];
	while (stack.length) {
		const frame = stack[stack.length - 1]!;
		const id = parents.get(frame.id)?.[frame.next++];
		if (id === undefined) {
			ordered.push(frame.id);
			stack.pop();
		} else if (!visited.has(id)) {
			visited.add(id);
			stack.push({ id, next: 0 });
		}
	}
	return ordered;
}

export function routeSatisfied(state: NodeLearnState | undefined) {
	return !!state && !state.struggling && ((state.stage === "lit" && !state.dueRing)
		|| (state.indirectGlow ?? 0) >= FIRE_ROUTE_CREDIT);
}

function orderedRoute(targetId: string, nodes: readonly RouteNode[], graph: RouteIndex) {
	if (!graph.ids.has(targetId)) return [];
	const depths = inferenceDepths(nodes, graph.chains.flatMap(({ conclusion, premises }) =>
		premises.map((from) => ({ from, to: conclusion }))));
	for (const parents of graph.parents.values()) {
		parents.sort((a, b) => depths.get(a)! - depths.get(b)!);
	}
	return postOrder(targetId, graph.parents);
}

export function createRoutePlanner(nodes: readonly RouteNode[], chains: readonly RouteChain[]) {
	const graph = indexGraph(nodes, chains);
	const depths = inferenceDepths(nodes, graph.chains.flatMap(({ conclusion, premises }) =>
		premises.map((from) => ({ from, to: conclusion }))));
	for (const parents of graph.parents.values()) {
		parents.sort((a, b) => depths.get(a)! - depths.get(b)!);
	}
	return {
		fullRoute(targetId: string): string[] {
			if (!graph.ids.has(targetId)) return [];
			return postOrder(targetId, graph.parents);
		},
		route(targetId: string, states: LearnStates, known: ReadonlySet<string> = new Set()) {
			const full = graph.ids.has(targetId) ? postOrder(targetId, graph.parents) : [];
			const stations = full.filter((id) => !known.has(id) && !routeSatisfied(states.get(id)));
			return {
				full, stations, skippedCount: full.length - stations.length,
				chains: full.flatMap((id) => graph.incoming.get(id) ?? []),
			};
		},
	};
}

export function computeGraphRoute(
	targetId: string, nodes: readonly RouteNode[], chains: readonly RouteChain[], states: LearnStates,
	known: ReadonlySet<string> = new Set(),
) {
	return createRoutePlanner(nodes, chains).route(targetId, states, known);
}

/** Accumulate unique ancestor sets once across the DAG. A cycle and any
 * dependents it blocks use an exact visited walk on demand. */
function ancestorSets(graph: RouteIndex, included: ReadonlySet<string> = graph.ids, queries = graph.ids.size) {
	const bit = new Map([...included].map((id, i) => [id, i]));
	const width = Math.ceil(bit.size / 32);
	function mask(ids: Iterable<string>) {
		const value = new Uint32Array(width);
		for (const id of ids) {
			const i = bit.get(id);
			if (i !== undefined) value[i >>> 5]! |= 1 << (i & 31);
		}
		return value;
	}
	if (queries <= 2 || graph.ids.size * width > 2_000_000) {
		return {
			get(id: string) { return mask(postOrder(id, graph.parents)); },
			mask,
		};
	}
	const degree = new Map([...graph.parents].map(([id, parents]) => [id, parents.length]));
	const queue = [...graph.ids].filter((id) => !degree.has(id));
	const rows = new Map<string, Uint32Array>();
	const row = (id: string) => {
		let value = rows.get(id);
		if (!value) rows.set(id, value = new Uint32Array(width));
		return value;
	};
	const include = (value: Uint32Array, id: string) => {
		const i = bit.get(id);
		if (i !== undefined) value[i >>> 5]! |= 1 << (i & 31);
	};
	for (let i = 0; i < queue.length; i++) {
		const id = queue[i]!;
		const value = row(id);
		include(value, id);
		for (const child of graph.children.get(id) ?? []) {
			const into = row(child);
			for (let word = 0; word < width; word++) into[word]! |= value[word]!;
			const left = degree.get(child)! - 1;
			degree.set(child, left);
			if (!left) queue.push(child);
		}
	}
	return {
		get(id: string) {
			if (!degree.get(id)) return row(id);
			const value = new Uint32Array(width);
			for (const ancestor of postOrder(id, graph.parents)) include(value, ancestor);
			return value;
		},
		mask,
	};
}

function countBits(row: Uint32Array, mask?: Uint32Array, exclude = false) {
	let count = 0;
	for (let i = 0; i < row.length; i++) {
		let bits = row[i]!;
		if (mask) bits &= exclude ? ~mask[i]! : mask[i]!;
		bits -= (bits >>> 1) & 0x55555555;
		bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
		count += (Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
	}
	return count;
}

export function computeConclusionMap(
	nodes: readonly (RouteNode & { provenance?: readonly unknown[] })[], chains: readonly RouteChain[], states: LearnStates,
) {
	const graph = indexGraph(nodes, chains);
	const roots = nodes.filter(({ id }) => graph.incoming.has(id) && !graph.children.has(id));
	const isolated = nodes.filter(({ id }) => !graph.incoming.has(id) && !graph.children.has(id)).map(({ id }) => id);
	if (!roots.length) return { conclusions: [], featured: [], isolated };
	const sets = ancestorSets(graph, graph.ids, roots.length);
	const lit = sets.mask(nodes.filter(({ id }) => (states.get(id)?.stage === "lit" || routeSatisfied(states.get(id)))).map(({ id }) => id));
	const ranked = roots.map(({ id, provenance }) => {
		const coverage = sets.get(id);
		return { id, count: countBits(coverage), lit: countBits(coverage, lit), importance: provenance?.length ?? 0, coverage };
	}).sort((a, b) => b.count - a.count || b.importance - a.importance);
	const covered = sets.mask([]);
	const remaining = [...ranked];
	const featured: string[] = [];
	while (featured.length < 8 && remaining.length) {
		let best = 0;
		let gain = -1;
		for (let i = 0; i < remaining.length; i++) {
			const added = countBits(remaining[i]!.coverage, covered, true);
			if (added > gain) { best = i; gain = added; }
		}
		const entry = remaining.splice(best, 1)[0]!;
		featured.push(entry.id);
		for (let i = 0; i < covered.length; i++) covered[i]! |= entry.coverage[i]!;
	}
	return { conclusions: ranked.map(({ id, count, lit }) => ({ id, count, lit })), featured, isolated };
}

export interface GraphNextStep {
	id: string;
	reason: "route" | "review" | "source" | "frontier";
	covered?: number;
	source?: string;
}

export function computeGraphNextSteps(input: {
	nodes: readonly RouteNode[];
	chains: readonly RouteChain[];
	states: LearnStates;
	memories?: ReadonlyMap<string, Pick<NodeLearnMemory, "due">>;
	known?: ReadonlySet<string>;
	nextStation?: string;
	recentSource?: { name: string; ids: ReadonlySet<string> };
}): GraphNextStep[] {
	const { nodes, chains, states, memories, known, nextStation, recentSource } = input;
	const steps: GraphNextStep[] = [];
	const used = new Set<string>();
	const add = (step: GraphNextStep) => {
		if (!used.has(step.id)) { used.add(step.id); steps.push(step); }
	};
	if (nextStation) add({ id: nextStation, reason: "route" });
	const graph = indexGraph(nodes, chains);
	const due = nodes.filter(({ id }) => states.get(id)?.dueRing).map(({ id }) => id);
	if (due.length) {
		const sets = ancestorSets(graph, new Set(due), due.length);
		const dueAt = (id: string) => Date.parse(memories?.get(id)?.due ?? "") || Infinity;
		const ranked = due.map((id) => {
			const coverage = sets.get(id);
			return { id, coverage, count: countBits(coverage) };
		});
		ranked.sort((a, b) => b.count - a.count
			|| (states.get(a.id)?.indirectGlow ?? 0) - (states.get(b.id)?.indirectGlow ?? 0)
			|| dueAt(a.id) - dueAt(b.id));
		const positions = new Map(due.map((id, i) => [id, i]));
		const covered = sets.mask([]);
		for (const { id, coverage } of ranked) {
			const i = positions.get(id)!;
			if (covered[i >>> 5]! & (1 << (i & 31))) continue;
			const count = countBits(coverage, covered, true) - 1;
			add({ id, covered: count, reason: "review" });
			if (count >= 2) for (let word = 0; word < covered.length; word++) covered[word]! |= coverage[word]!;
		}
	}
	const ready = (id: string) => !known?.has(id) && states.get(id)?.stage !== "lit" && !routeSatisfied(states.get(id)) && (
		!graph.incoming.has(id) || graph.incoming.get(id)!.some(({ premises }) =>
			premises.every((premise) => known?.has(premise) || routeSatisfied(states.get(premise))))
	);
	if (recentSource) {
		const sourceNodes = nodes.filter(({ id }) => recentSource.ids.has(id));
		const local = sourceNodes.length === nodes.length ? graph : indexGraph(sourceNodes, graph.chains);
		const roots = sourceNodes.filter(({ id }) => local.incoming.has(id) && !local.children.has(id));
		if (roots.length) {
			const sets = ancestorSets(local, local.ids, roots.length);
			let target = roots[0]!.id;
			let largest = 0;
			for (const { id } of roots) {
				const count = countBits(sets.get(id));
				if (count > largest) { target = id; largest = count; }
			}
			for (const id of orderedRoute(target, nodes, graph)) if (ready(id)) add({ id, reason: "source", source: recentSource.name });
		}
	}
	for (const { id } of nodes) if (ready(id)) add({ id, reason: "frontier" });
	return steps;
}

export function graphProbeCandidates(nodes: readonly RouteNode[], chains: readonly RouteChain[]) {
	const graph = indexGraph(nodes, chains);
	const depths = inferenceDepths(nodes, graph.chains.flatMap(({ conclusion, premises }) =>
		premises.map((from) => ({ from, to: conclusion }))));
	return [...graph.ids].map((id) => {
		const parents = new Set(graph.parents.get(id));
		const children = new Set(graph.children.get(id));
		return { id, depth: depths.get(id) ?? 0, bridge: parents.size + children.size + (parents.size && children.size ? 2 : 0) };
	});
}

export function nextGraphProbe(
	candidates: ReturnType<typeof graphProbeCandidates>,
	answers: readonly { id: string; correct: boolean }[],
) {
	if (answers.length >= 5) return undefined;
	const depths = new Map(candidates.map(({ id, depth }) => [id, depth]));
	const asked = new Set(answers.map(({ id }) => id));
	let low = -Infinity, high = Infinity;
	for (const { id, correct } of answers) {
		const depth = depths.get(id);
		if (depth === undefined) continue;
		if (correct) low = Math.max(low, depth);
		else high = Math.min(high, depth);
	}
	const unused = candidates.filter(({ id }) => !asked.has(id));
	const bounded = unused.filter(({ depth }) => low < depth && depth < high);
	if (!bounded.length && answers.length >= 3) return undefined;
	const pool = bounded.length ? bounded : unused;
	if (!pool.length) return undefined;
	const range = pool.reduce<[number, number]>(([min, max], { depth }) => [Math.min(min, depth), Math.max(max, depth)], [Infinity, -Infinity]);
	const middle = (range[0] + range[1]) / 2;
	return pool.sort((a, b) => Math.abs(a.depth - middle) - Math.abs(b.depth - middle)
		|| b.bridge - a.bridge || a.id.localeCompare(b.id))[0];
}
