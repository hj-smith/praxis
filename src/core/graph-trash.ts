import type { GraphChain, GraphNode } from "./contracts.ts";
import { newGraphMutationId, type GraphMutationRecord } from "./graph-mutations.ts";
import type { GraphStore } from "./ports.ts";
import { GraphRefactorError, graphAliases, graphRowChanges, prepareGraphUndo, redirectProvenance, sourceAliases } from "./graph-refactor.ts";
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
	const restored = new Set(mutations.filter((m) => m.kind === "restore" || m.kind === "undo-refactor").map((m) => m.restoredMutationId));
	return mutations.filter((m) => !restored.has(m.id) && (
		m.kind === "delete-chain" || ((m.kind === "delete-node" || (m.kind === "refactor" && m.deletedNodes?.length))
			&& !m.deletedNodes?.some((node) => wordIds.has(node.id)))
	));
}

const membersOf = (chain: GraphChain) => [...chain.premises, chain.conclusion];
const keyOf = (chain: GraphChain) => `${[...chain.premises].sort().join("+")}>${chain.conclusion}`;

function retiredChains(record: GraphMutationRecord) {
	const retired = new Set(record.deletedNodes?.map(({ id }) => id));
	return (record.changes?.chains ?? []).flatMap(({ before }) => before.filter((chain) => membersOf(chain).some((id) => retired.has(id))));
}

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
		chainCount: new Set((m.kind === "refactor" ? retiredChains(m) : m.deletedChains ?? []).map(keyOf)).size,
	}));
}

function restoreMergedNodes(store: GraphStore, target: GraphMutationRecord, mutations: GraphMutationRecord[]) {
	const before = { nodes: store.readNodes(), chains: store.readChains(), sources: store.readSources() };
	let changes;
	let skippedChains = 0;
	try {
		changes = prepareGraphUndo(before, mutations, target.id).mutation.changes!;
	} catch (error) {
		if (!(error instanceof GraphRefactorError) || error.status !== 409) throw error;
		// A later merge or classroom may have used the survivor. Restore the
		// retired records alongside those edits and retain their newer chains.
		const retired = new Set(target.deletedNodes?.map(({ id }) => id));
		const live = new Set(before.nodes.map(({ id }) => id));
		const redirects = sourceAliases(before.sources);
		const nodes = [...before.nodes, ...target.changes!.nodes.flatMap(({ id, before }) =>
			retired.has(id) && !live.has(id) ? before.map((row) => redirectProvenance(row, redirects)) : [])];
		const aliases = graphAliases(nodes);
		const ids = new Set(nodes.map(({ id }) => id));
		const chains = [...before.chains];
		const chainIds = new Map(before.chains.map((chain) => [chain.id, keyOf(chain)]));
		const recovered = new Map<string, string>();
		for (const row of retiredChains(target)) {
			const conclusion = aliases.get(row.conclusion) ?? row.conclusion;
			const premises = [...new Set(row.premises.map((id) => aliases.get(id) ?? id))];
			if (premises.includes(conclusion) || [conclusion, ...premises].some((id) => !ids.has(id))) { skippedChains++; continue; }
			const key = keyOf({ ...row, conclusion, premises });
			const saved = chainIds.get(row.id);
			if (saved === key) continue;
			const id = recovered.get(row.id) ?? (saved ? `arg_${newGraphMutationId().slice(4)}` : row.id);
			recovered.set(row.id, id);
			chains.push(redirectProvenance({ ...row, id, conclusion, premises }, redirects));
		}
		changes = graphRowChanges(before, { nodes, chains });
	}
	const restoredNodeIds = changes.nodes.filter(({ before, after }) => !before.length && after.length).map(({ id }) => id);
	const restoredChainIds = changes.chains.filter(({ after }) => after.length).map(({ id }) => id);
	store.appendMutation!({ id: newGraphMutationId(), kind: "restore", at: new Date().toISOString(),
		restoredMutationId: target.id, restoredNodeIds, restoredChainIds, changes });
	return { restoredNodeIds, restoredChainIds, skippedChains };
}

export function restoreGraphTrash(store: GraphStore, mutationId: string, wordIds: ReadonlySet<string>) {
	const mutations = store.readMutations!();
	const trash = trashRecords(mutations, wordIds);
	const target = trash.find((m) => m.id === mutationId);
	if (!target) return null;
	if (target.kind === "refactor") return restoreMergedNodes(store, target, mutations);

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
	const target = trashRecords(mutations, wordIds).find((m) => m.id === mutationId);
	if (!target) return false;
	store.rewriteLedgers({ mutations: mutations.flatMap((m) => {
		if (m !== target) return [m];
		if (m.kind !== "refactor") return [];
		const { nodes, chains, sources } = m.changes!;
		return [{ id: m.id, at: m.at, kind: "structure-rows", changes: {
			nodes: nodes.map((row) => ({ ...row, before: [] })), chains: chains.map((row) => ({ ...row, before: [] })), sources,
		} }];
	}) });
	return true;
}
