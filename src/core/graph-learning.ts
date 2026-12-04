import type { GraphChain } from "./contracts.ts";

export function graphNeighbors(chains: readonly Pick<GraphChain, "premises" | "conclusion">[], id: string) {
	const premises = new Set<string>();
	const conclusions = new Set<string>();
	for (const chain of chains) {
		if (chain.conclusion === id) for (const premise of chain.premises) premises.add(premise);
		if (chain.premises.includes(id)) conclusions.add(chain.conclusion);
	}
	premises.delete(id);
	conclusions.delete(id);
	return { premises: [...premises], conclusions: [...conclusions] };
}

export const FIRE_HOPS = 4;
export const FIRE_ROUTE_CREDIT = 0.45;

/** Propagate only the strongest credit at each hop, so overlap and cycles
 * cannot add credit. A seed cannot credit itself, even through a cycle. */
export function computeIndirectGlow(
	nodes: readonly { id: string }[],
	chains: readonly Pick<GraphChain, "premises" | "conclusion">[],
	direct: ReadonlyMap<string, number>,
) {
	const glow = new Map<string, number>();
	if (!direct.size) return glow;
	const ids = new Set(nodes.map(({ id }) => id));
	const parents = new Map<string, string[]>();
	for (const { premises, conclusion } of chains) {
		if (!ids.has(conclusion) || !premises.every((id) => ids.has(id))) continue;
		const all = parents.get(conclusion) ?? [];
		for (const id of premises) if (id !== conclusion) all.push(id);
		parents.set(conclusion, all);
	}
	let wave = direct;
	for (let hop = 0; hop < FIRE_HOPS && wave.size; hop++) {
		const next = new Map<string, number>();
		for (const [id, credit] of wave) for (const premise of parents.get(id) ?? []) {
			const inherited = Math.min(1, credit) * 0.72;
			if (inherited <= Math.max(glow.get(premise) ?? 0, direct.get(premise) ?? 0)) continue;
			glow.set(premise, inherited);
			next.set(premise, inherited);
		}
		wave = next;
	}
	return glow;
}

export function graphConfusions<T extends { id: string }>(
	nodes: readonly T[], pairs: readonly { a: string; b: string; count: number }[], id: string,
) {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const seen = new Set([id]);
	return [...pairs].sort((a, b) => b.count - a.count).flatMap(({ a, b }) => {
		const other = a === id ? b : b === id ? a : undefined;
		const node = other && byId.get(other);
		if (!node || seen.has(node.id)) return [];
		seen.add(node.id);
		return [node];
	});
}

export const graphPins = ["question", "core", "verify"] as const;
export type GraphPin = typeof graphPins[number];
export interface GraphNote { text: string; pins: GraphPin[] }
