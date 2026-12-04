import { z } from "zod";
import type { GraphChain, GraphNode } from "./contracts.ts";

const suggestion = z.object({
	kind: z.enum(["link-premise", "merge", "bridge"]),
	from: z.string(), to: z.string(), reason: z.string().trim().min(1).max(400),
});
export type GraphProposal = z.infer<typeof suggestion>;
const key = ({ kind, from, to }: GraphProposal) => JSON.stringify([kind, from, to]);

export function validateGraphProposals(value: unknown, candidates: readonly GraphProposal[]): GraphProposal[] {
	const parsed = z.array(suggestion).max(candidates.length).safeParse(value);
	if (!parsed.success) return [];
	const allowed = new Set(candidates.map(key));
	const seen = new Set<string>();
	return parsed.data.filter((proposal) => {
		const k = key(proposal);
		if (!allowed.has(k) || seen.has(k)) return false;
		seen.add(k);
		return true;
	});
}

function terms(text: string) {
	const normalized = text.normalize("NFKC").toLowerCase();
	const tokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
	return new Set(tokens.flatMap((word) => {
		if (!/\p{Script=Han}/u.test(word)) return word.length >= 3 ? [word] : [];
		const chars = [...word];
		return chars.slice(1).map((ch, i) => chars[i]! + ch);
	}));
}

export function graphProposals(nodes: readonly GraphNode[], chains: readonly GraphChain[], zh: boolean): GraphProposal[] {
	const connected = new Set(chains.flatMap(({ premises, conclusion }) => [...premises, conclusion]));
	const outgoing = new Map<string, Set<string>>();
	for (const { premises, conclusion } of chains) for (const id of premises) {
		if (!outgoing.has(id)) outgoing.set(id, new Set());
		outgoing.get(id)!.add(conclusion);
	}
	const features = nodes.map((node) => ({
		node, words: terms(node.name + " " + node.statement),
		heading: node.name.normalize("NFKC").trim().toLowerCase(),
		sources: new Set(node.provenance.map(({ chatId }) => chatId).filter((id) => id.startsWith("src_"))),
	}));
	type Match = { proposal: GraphProposal; score: number };
	const byKind = { merge: [] as Match[], "link-premise": [] as Match[], bridge: [] as Match[] };
	for (let i = 0; i < features.length; i++) for (let j = i + 1; j < features.length; j++) {
		const a = features[i]!;
		const b = features[j]!;
		// Scan the smaller term set; headings alone can be deliberately reused.
		const [lo, hi] = a.words.size < b.words.size ? [a.words, b.words] : [b.words, a.words];
		let shared = 0;
		for (const word of lo) if (hi.has(word)) shared++;
		const score = shared / Math.max(1, a.words.size + b.words.size - shared);
		const sameStatement = a.node.statement.trim().length > 0 && a.node.statement.trim() === b.node.statement.trim();
		const aIsolated = !connected.has(a.node.id);
		const bIsolated = !connected.has(b.node.id);
		const crossSource = a.sources.size > 0 && b.sources.size > 0 && [...a.sources].every((id) => !b.sources.has(id));
		let proposal: GraphProposal;
		if (sameStatement || (a.heading && a.heading === b.heading && score >= 0.5)) {
			proposal = { kind: "merge", from: b.node.id, to: a.node.id, reason: zh ? "命题文字高度重合，可以核对是否合为一条。" : "The statements overlap closely. Check whether they describe the same proposition." };
		} else if (shared >= 2 && score >= 0.08 && (aIsolated || bIsolated)) {
			const [from, to] = aIsolated && !bIsolated ? [a, b] : [b, a];
			proposal = { kind: "link-premise", from: from.node.id, to: to.node.id, reason: zh ? "有孤立命题与相邻主题共享术语，可以核对这条前提关系。" : "An isolated proposition shares terms with this topic. Check the proposed premise." };
		} else if (crossSource && shared >= 2 && score >= 0.08 && !outgoing.get(a.node.id)?.has(b.node.id) && !outgoing.get(b.node.id)?.has(a.node.id)) {
			proposal = { kind: "bridge", from: a.node.id, to: b.node.id, reason: zh ? "两份资料出现相同术语，可以核对它们之间的推理衔接。" : "Separate sources share terminology. Check the possible connection between them." };
		} else continue;
		const matches = byKind[proposal.kind];
		matches.push({ proposal, score: sameStatement ? 1 : score });
		matches.sort((left, right) => right.score - left.score);
		if (matches.length > 24) matches.pop();
	}
	// Keep merges disjoint and leave their endpoints out of links so all proposals form one valid batch.
	const merged = new Set<string>();
	const selected: GraphProposal[] = [];
	for (const { proposal } of byKind.merge) {
		if (merged.has(proposal.from) || merged.has(proposal.to)) continue;
		merged.add(proposal.from);
		merged.add(proposal.to);
		selected.push(proposal);
		if (selected.length === 3) break;
	}
	const linked = new Set<string>();
	for (const kind of ["link-premise", "bridge"] as const) {
		let count = 0;
		for (const { proposal } of byKind[kind]) {
			if (merged.has(proposal.from) || merged.has(proposal.to) || linked.has(proposal.from) || linked.has(proposal.to)) continue;
			linked.add(proposal.from);
			linked.add(proposal.to);
			selected.push(proposal);
			if (++count === 3) break;
		}
	}
	return selected;
}
