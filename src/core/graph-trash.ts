import type { GraphChain, GraphNode } from "./contracts.ts";
import { newGraphMutationId, type GraphMutationRecord } from "./graph-mutations.ts";
import type { GraphStore } from "./ports.ts";
import { appendRestoredNodeRows } from "./source-trash.ts";

export interface GraphTrashEntry {
	mutationId: string;
	kind: "node" | "argument";
	at: string;
	/** For arguments: premises in chain order, then the conclusion. */
	nodes: Pick<GraphNode, "id" | "name" | "statement">[];
	chainCount: number;
}

function trashRecords(mutations: readonly GraphMutationRecord[], wordIds: ReadonlySet<string>) {
	const restored = new Set(mutations.filter((m) => m.kind === "restore").map((m) => m.restoredMutationId));
	return mutations.filter((m) => !restored.has(m.id) && (
		m.kind === "delete-chain" || (m.kind === "delete-node" && !m.deletedNodes?.some((node) => wordIds.has(node.id)))
	));
}

const membersOf = (chain: GraphChain) => [...chain.premises, chain.conclusion];
const keyOf = (chain: GraphChain) => `${[...chain.premises].sort().join("+")}>${chain.conclusion}`;

export function listGraphTrash(store: GraphStore, wordIds: ReadonlySet<string>): GraphTrashEntry[] {
	const mutations = store.readMutations!();
	const records = trashRecords(mutations, wordIds);
	const byId = new Map<string, GraphNode>();
	for (const m of mutations) for (const node of m.deletedNodes ?? []) byId.set(node.id, node);
	// The first live row defines the node's name and statement.
	const liveNodes = store.readNodes();
	for (let i = liveNodes.length - 1; i >= 0; i--) byId.set(liveNodes[i]!.id, liveNodes[i]!);
	return records.reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((m) => ({
		mutationId: m.id,
		kind: m.kind === "delete-chain" ? "argument" : "node",
		at: m.at,
		nodes: (m.kind === "delete-chain"
			? (m.deletedChains ?? []).flatMap(membersOf).map((id) => byId.get(id) ?? { id, name: id, statement: "" })
			: m.deletedNodes ?? []).map(({ id, name, statement }) => ({ id, name, statement })),
		chainCount: m.deletedChains?.length ?? 0,
	}));
}

export function restoreGraphTrash(store: GraphStore, mutationId: string, wordIds: ReadonlySet<string>) {
	const mutations = store.readMutations!();
	const trash = trashRecords(mutations, wordIds);
	const target = trash.find((m) => m.id === mutationId);
	if (!target) return null;

	const nodeLines = store.readNodes();
	let nodeLinesChanged = false;
	const live = new Set(nodeLines.map((node) => node.id));
	const liveChains = new Map(store.readChains().map((chain) => [keyOf(chain), chain.id]));
	const positions = store.readPositions();
	let positionsChanged = false;
	const restorePosition = (m: GraphMutationRecord, id: string) => {
		const position = m.positions?.[id];
		if (position && positions[id] === undefined) {
			positions[id] = position;
			positionsChanged = true;
		}
	};
	const at = new Date().toISOString();
	const restoredNodeIds: string[] = [];
	const restoredChainIds: string[] = [];
	const needed = new Set((target.deletedChains ?? []).flatMap(membersOf).filter((id) => !live.has(id)));
	const nodeRecords = target.kind === "delete-chain"
		? trash.filter((m) => m.kind === "delete-node" && m.deletedNodes?.some((node) => needed.has(node.id)))
		: [target];
	const restoredNodesByRecord = new Map<string, string[]>();
	for (const m of nodeRecords) {
		const ids: string[] = [];
		const nodes = m.deletedNodes ?? [];
		if (appendRestoredNodeRows(nodeLines, m.deletedNodeLines ?? nodes, new Set(nodes.map((node) => node.id)))) nodeLinesChanged = true;
		for (const node of nodes) {
			if (!live.has(node.id)) {
				live.add(node.id);
				ids.push(node.id);
				restoredNodeIds.push(node.id);
			}
			restorePosition(m, node.id);
		}
		restoredNodesByRecord.set(m.id, ids);
	}

	if (nodeLinesChanged) store.rewriteLedgers({ nodes: nodeLines });

	// A restored node's deletion row can still hold a chain waiting for
	// another endpoint. Once that chain has returned, its old snapshot is spent.
	const pending = new Map<string, { chain: GraphChain; mutation: GraphMutationRecord }>();
	const graphTrashIds = new Set(trash.map((m) => m.id));
	for (const m of mutations) {
		if (m.kind === "restore") for (const id of m.restoredChainIds ?? []) pending.delete(id);
		if (m.kind === "delete-node" || (m.kind === "delete-chain" && graphTrashIds.has(m.id))) {
			for (const chain of m.deletedChains ?? []) pending.set(chain.id, { chain, mutation: m });
		}
	}
	const candidates = new Map<string, { chain: GraphChain; mutation: GraphMutationRecord }>();
	for (const m of [target, ...nodeRecords]) {
		for (const chain of m.deletedChains ?? []) candidates.set(keyOf(chain), { chain, mutation: m });
	}
	const restoredNodes = new Set(restoredNodeIds);
	for (const item of pending.values()) {
		const key = keyOf(item.chain);
		if (!candidates.has(key) && membersOf(item.chain).some((id) => restoredNodes.has(id))) candidates.set(key, item);
	}
	const trashedNodes = new Set(trash.flatMap((m) => (m.deletedNodes ?? []).map((node) => node.id)));
	const recoveredArguments = new Set<GraphMutationRecord>();
	let skippedChains = 0;
	for (const [key, { chain, mutation }] of candidates) {
		const liveId = liveChains.get(key);
		if (liveId !== undefined) {
			if (liveId === chain.id) restorePosition(mutation, chain.id);
			continue;
		}
		const missing = membersOf(chain).filter((id) => !live.has(id));
		if (missing.length > 0) {
			if (missing.some((id) => !trashedNodes.has(id) && !wordIds.has(id))) skippedChains++;
			continue;
		}
		const lines = mutation.deletedChainLines?.filter((line) => keyOf(line) === key) ?? [];
		for (const line of lines.length > 0 ? lines : [chain]) store.appendChain(line);
		liveChains.set(key, chain.id);
		restoredChainIds.push(chain.id);
		restorePosition(mutation, chain.id);
		if (mutation.kind === "delete-chain") recoveredArguments.add(mutation);
	}
	if (positionsChanged) store.writePositions(positions);

	const completeArgument = (m: GraphMutationRecord) => (m.deletedChains ?? []).every((chain) => liveChains.has(keyOf(chain)));
	const restoredRecords = [...nodeRecords, ...[...recoveredArguments].filter((m) => m !== target && completeArgument(m))];
	// A failed argument remains in the bin. Its restored members still get their own records.
	if (target.kind === "delete-chain" && completeArgument(target)) restoredRecords.push(target);
	for (const [index, m] of restoredRecords.entries()) {
		store.appendMutation!({
			id: newGraphMutationId(), kind: "restore", at, restoredMutationId: m.id,
			restoredNodeIds: restoredNodesByRecord.get(m.id),
			...(index === restoredRecords.length - 1 ? { restoredChainIds } : {}),
		});
	}
	return { restoredNodeIds, restoredChainIds, skippedChains };
}

export function purgeGraphTrash(store: GraphStore, mutationId: string, wordIds: ReadonlySet<string>): boolean {
	const mutations = store.readMutations!();
	if (!trashRecords(mutations, wordIds).some((m) => m.id === mutationId)) return false;
	store.rewriteLedgers({ mutations: mutations.filter((m) => m.id !== mutationId) });
	return true;
}
