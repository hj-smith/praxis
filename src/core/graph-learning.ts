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
