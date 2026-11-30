import type { GraphChain, GraphNode, ProvenancePoint } from "./contracts.ts";
import { isSourceDeletionMutation, newGraphMutationId, type GraphMutationRecord } from "./graph-mutations.ts";
import type { GraphStore } from "./ports.ts";

export interface SourceTrashEntry {
	mutationId: string;
	at: string;
	sourceCount: number;
	sourceNames: string[];
	nodeCount: number;
	chainCount: number;
}

function sourceTrashRecords(mutations: readonly GraphMutationRecord[]) {
	const restored = new Set(mutations.filter((m) => m.kind === "restore").map((m) => m.restoredMutationId));
	return mutations.filter(isSourceDeletionMutation).filter((m) => !restored.has(m.id));
}

export function listSourceTrash(store: GraphStore): SourceTrashEntry[] {
	return sourceTrashRecords(store.readMutations!()).reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((m) => ({
		mutationId: m.id, at: m.at, sourceCount: m.sourceIds.length,
		sourceNames: m.sourceIds.slice(0, 3).map((id) => m.sourceLabels?.[id] ?? id),
		nodeCount: m.deletedNodes.length, chainCount: m.deletedChains.length,
	}));
}

export function findSourceTrash(store: GraphStore, mutationId: string) {
	return sourceTrashRecords(store.readMutations!()).find((m) => m.id === mutationId);
}

/** Pair against the original live ledger, so a replacement cannot match again. */
function replaceStrippedRows<T>(lines: T[], pairs: [T, T][]) {
	const slots = new Map<string, number[]>();
	for (const [index, line] of lines.entries()) {
		const key = JSON.stringify(line);
		const indices = slots.get(key) ?? [];
		indices.push(index);
		slots.set(key, indices);
	}
	return pairs.flatMap(([before, after], index) => {
		const slot = slots.get(JSON.stringify(after))?.shift();
		if (slot === undefined) return [{ before, after, index }];
		lines[slot] = before;
		return [];
	});
}

const removedPoints = (before: ProvenancePoint[], after: ProvenancePoint[]) => before.filter((p) =>
	!after.some((remaining) => remaining.chatId === p.chatId && remaining.messageId === p.messageId),
);

/** Append missing rows in their recorded order. A stripped former head has no
 * contribution to add if a different restore already put that node back. */
export function appendRestoredNodeRows(lines: GraphNode[], restored: GraphNode[], deletedHeads: ReadonlySet<string>) {
	const live = new Map<string, number>();
	for (const [index, line] of lines.entries()) if (!live.has(line.id)) live.set(line.id, index);
	const seen = new Set(lines.map((line) => JSON.stringify(line)));
	const heads = new Set(deletedHeads);
	let changed = false;
	for (const original of restored) {
		const wasHead = heads.delete(original.id);
		const headIndex = live.get(original.id);
		const key = JSON.stringify(original);
		if (seen.has(key)) continue;
		if (headIndex !== undefined) {
			if (wasHead && JSON.stringify(lines[headIndex]) === JSON.stringify({ ...original, provenance: [], aliases: [] })) {
				// The other restore recovered the definition to anchor link rows.
				lines[headIndex] = original;
			} else {
				if (!original.provenance.length && !original.aliases.length && (wasHead || !original.statement)) continue;
				lines.push(original);
			}
		} else {
			live.set(original.id, lines.length);
			lines.push(original);
		}
		seen.add(key);
		changed = true;
	}
	return changed;
}

const chainKey = (row: GraphChain) => `${[...row.premises].sort().join("+")}>${row.conclusion}`;

export function restoreSourceTrash(store: GraphStore, mutationId: string) {
	const record = findSourceTrash(store, mutationId);
	if (!record) return null;

	const nodes = store.readNodes();
	const chains = store.readChains();
	const previousNodes = new Set(nodes.map((n) => n.id));
	const previousChains = new Set(chains.map(chainKey));
	const liveNodes = new Set(previousNodes);
	const nodeMisses = replaceStrippedRows(nodes, record.strippedNodeLines);
	const headIndexes = new Set(record.strippedNodeHeadIndexes);
	const supplemental: GraphNode[] = [];
	const restoreHeadBefore = (line: GraphNode) => {
		const head = record.survivingNodeHeads?.[line.id];
		if (head && !liveNodes.has(line.id)) {
			nodes.push(head);
			liveNodes.add(line.id);
		}
	};
	for (const { before, after, index } of nodeMisses) {
		if (!headIndexes.has(index)) restoreHeadBefore(before);
		if (!liveNodes.has(before.id)) {
			nodes.push(before);
			liveNodes.add(before.id);
		} else {
			const provenance = removedPoints(before.provenance, after.provenance);
			const aliases = before.aliases.filter((alias) => !after.aliases.includes(alias));
			if (!headIndexes.has(index) && before.statement) aliases.unshift(before.statement);
			supplemental.push({ ...before, statement: "", aliases, provenance });
		}
	}
	appendRestoredNodeRows(nodes, supplemental, new Set());
	for (const line of record.deletedNodeLines) {
		restoreHeadBefore(line);
		liveNodes.add(line.id);
	}
	appendRestoredNodeRows(nodes, record.deletedNodeLines, new Set(record.deletedNodes.map((n) => n.id)));

	const chainMisses = replaceStrippedRows(chains, record.strippedChainLines);
	const liveChains = new Set(chains.map(chainKey));
	const chainRows = new Set(chains.map((line) => JSON.stringify(line)));
	const appendChain = (line: GraphChain) => {
		const key = JSON.stringify(line);
		if (chainRows.has(key)) return;
		chains.push(line);
		chainRows.add(key);
		liveChains.add(chainKey(line));
	};
	for (const { before, after } of chainMisses) {
		appendChain(liveChains.has(chainKey(before)) ? { ...before, provenance: removedPoints(before.provenance, after.provenance) } : before);
	}
	for (const line of record.deletedChainLines) appendChain(line);

	if (record.deletedNodeLines.length || record.strippedNodeLines.length || record.deletedChainLines.length || record.strippedChainLines.length) {
		store.rewriteLedgers({ nodes, chains });
	}
	for (const row of record.coverage) store.appendCoverage(row);
	for (const row of record.checkpoints) store.appendCheckpoint(row);
	for (const source of record.notesSources) store.upsertSource(source);
	if (Object.keys(record.positions).length) store.writePositions({ ...record.positions, ...store.readPositions() });

	const restoredNodeIds = [...new Set(nodes.filter((n) => !previousNodes.has(n.id)).map((n) => n.id))];
	const restoredChainIds: string[] = [];
	for (const chain of chains) {
		const key = chainKey(chain);
		if (previousChains.has(key)) continue;
		previousChains.add(key);
		restoredChainIds.push(chain.id);
	}
	return { record, restoredNodeIds, restoredChainIds };
}

export function recordSourceRestore(store: GraphStore, mutationId: string, restoredNodeIds: string[], restoredChainIds: string[]) {
	store.appendMutation!({
		id: newGraphMutationId(), kind: "restore", at: new Date().toISOString(),
		restoredMutationId: mutationId, restoredNodeIds, restoredChainIds,
	});
}

export function purgeSourceTrash(store: GraphStore, mutationId: string) {
	const mutations = store.readMutations!();
	if (!sourceTrashRecords(mutations).some((m) => m.id === mutationId)) return false;
	store.rewriteLedgers({ mutations: mutations.filter((m) => m.id !== mutationId) });
	return true;
}
