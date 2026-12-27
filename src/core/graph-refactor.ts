import { z } from "zod";
import type { GraphChain, GraphNode, NotesSource } from "./contracts.ts";
import { canonicalChainKey, newGraphMutationId, type GraphMutationRecord } from "./graph-mutations.ts";

const id = z.string().min(1);
const draft = z.object({ name: z.string().default(""), statement: z.string().default("") });
const pair = { from: id, to: id };
export const graphEdit = z.discriminatedUnion("kind", [
	draft.extend({ kind: z.literal("create") }),
	z.object({ kind: z.literal("edit"), id, name: z.string().optional(), statement: z.string().optional() }),
	z.object({ kind: z.literal("link-premise"), ...pair }),
	z.object({ kind: z.literal("bridge"), ...pair }),
	z.object({ kind: z.literal("unlink"), chainId: id, premise: id.optional() }),
	z.object({ kind: z.literal("merge"), ...pair }),
	z.object({ kind: z.literal("split"), id, children: z.array(draft).min(2) }),
]);
export const graphRefactorEdit = z.union([graphEdit, z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("cover"), from: id, coveredBy: z.array(id).min(2) }),
	z.object({ kind: z.literal("merge-sources"), ...pair, filePath: id,
		contentFp: z.string().regex(/^[a-f0-9]{64}$/) }),
])]);
export type GraphEdit = z.infer<typeof graphEdit>;
export type GraphRefactorEdit = z.infer<typeof graphRefactorEdit>;
export type GraphRows = { nodes: GraphNode[]; chains: GraphChain[]; sources?: NotesSource[] };
export type RowChange<T> = { id: string; before: T[]; after: T[] };
export type GraphRowChanges = { nodes: RowChange<GraphNode>[]; chains: RowChange<GraphChain>[]; sources?: RowChange<NotesSource>[] };

export function groupRows<T extends { id: string }>(rows: readonly T[]) {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const group = groups.get(row.id);
		if (group) group.push(row);
		else groups.set(row.id, [row]);
	}
	return groups;
}

function rowChanges<T extends { id: string }>(before: T[], after: T[]): RowChange<T>[] {
	const old = groupRows(before);
	const next = groupRows(after);
	return [...new Set([...old.keys(), ...next.keys()])].flatMap((id) => {
		const before = old.get(id) ?? [];
		const after = next.get(id) ?? [];
		return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ id, before, after }];
	});
}

export function graphRowChanges(before: GraphRows, after: GraphRows): GraphRowChanges {
	return { nodes: rowChanges(before.nodes, after.nodes), chains: rowChanges(before.chains, after.chains),
		...(before.sources && after.sources && { sources: rowChanges(before.sources, after.sources) }) };
}

export function applyRowChanges<T extends { id: string }>(rows: T[], changes: readonly RowChange<T>[]): T[] {
	if (!changes.length) return rows;
	const replacements = new Map(changes.map(({ id, after }) => [id, after]));
	const result = rows.flatMap((row) => {
		const replacement = replacements.get(row.id);
		if (!replacement) return [row];
		replacements.set(row.id, []);
		return replacement;
	});
	return result.concat(...replacements.values());
}

export type RefactoredNode = GraphNode & { mergedNodeIds?: string[] };
export function graphAliases(nodes: readonly RefactoredNode[]): Map<string, string> {
	const live = new Set(nodes.map(({ id }) => id));
	return new Map(nodes.flatMap((node) => (node.mergedNodeIds ?? [])
		.filter((id) => !live.has(id)).map((id) => [id, node.id] as const)));
}

export class GraphRefactorError extends Error {
	constructor(message: string, readonly status = 400) { super(message); }
}

export function sourceAliases(sources: readonly NotesSource[]): Map<string, string> {
	return new Map(sources.flatMap(({ id, mergedSourceIds }) => (mergedSourceIds ?? []).map((from) => [from, id])));
}

export function redirectProvenance<T extends GraphNode | GraphChain>(row: T, redirects: ReadonlyMap<string, string>): T {
	if (!row.provenance.some(({ chatId }) => redirects.has(chatId))) return row;
	const points = row.provenance.map((point) => ({ ...point, chatId: redirects.get(point.chatId) ?? point.chatId }));
	const provenance = [...new Map(points.map((point) => [JSON.stringify([point.chatId, point.messageId]), point])).values()];
	return { ...row, provenance };
}

export function prepareRefactor(before: GraphRows, edits: readonly GraphRefactorEdit[], at = new Date().toISOString()) {
	let { nodes, chains, sources } = before;
	let focus: string | undefined;
	const find = (id: string) => {
		const node = nodes.find((row) => row.id === id);
		if (!node) throw new GraphRefactorError("Node not found", 404);
		return node as RefactoredNode;
	};
	const mint = ({ name, statement }: { name: string; statement: string }, provenance: GraphNode["provenance"] = []) => ({
		id: `n_${newGraphMutationId().slice(4)}`, name, statement, aliases: [], createdAt: at, provenance,
	});
	const link = (from: string, to: string) => {
		const key = canonicalChainKey([from], to);
		if (!chains.some((chain) => canonicalChainKey(chain.premises, chain.conclusion) === key)) {
			chains = [...chains, { id: `arg_${newGraphMutationId().slice(4)}`, premises: [from], conclusion: to, createdAt: at, provenance: [] }];
		}
	};
	const retirements = new Set<string>();
	const unmappedChains: GraphChain[] = [];
	for (const edit of edits) {
		if (edit.kind === "create") {
			const added = mint(edit);
			nodes = [...nodes, added];
			focus = added.id;
		} else if (edit.kind === "edit") {
			const node = find(edit.id);
			const { name = node.name, statement = node.statement } = edit;
			nodes = nodes.map((row) => row === node ? { ...node, name, statement } : row);
			focus = node.id;
		} else if (edit.kind === "split") {
			const parent = find(edit.id);
			const provenance = nodes.filter(({ id }) => id === parent.id)
				.flatMap((node) => node.provenance.filter(({ chatId }) => chatId.startsWith("src_")));
			const children = edit.children.map((child) => mint(child, provenance));
			nodes = [...nodes, ...children];
			for (const child of children) link(child.id, parent.id);
			focus = parent.id;
		} else if (edit.kind === "unlink") {
			const chain = chains.find(({ id }) => id === edit.chainId);
			if (!chain) throw new GraphRefactorError("Reasoning chain not found", 404);
			if (edit.premise && !chain.premises.includes(edit.premise)) throw new GraphRefactorError("Premise not found", 404);
			const key = canonicalChainKey(chain.premises, chain.conclusion);
			chains = chains.flatMap((row) => {
				if (canonicalChainKey(row.premises, row.conclusion) !== key) return [row];
				const premises = edit.premise ? row.premises.filter((id) => id !== edit.premise) : [];
				return premises.length ? [{ ...row, premises }] : [];
			});
			focus = chain.conclusion;
		} else if (edit.kind === "merge-sources") {
			const from = sources?.find(({ id }) => id === edit.from);
			const to = sources?.find(({ id }) => id === edit.to);
			if (!from || !to) throw new GraphRefactorError("Source not found", 404);
			if (to.id === from.id) throw new GraphRefactorError("Choose two distinct sources");
			const preservedCoveredTextFp = to.contentFp === edit.contentFp ? to.coveredTextFp
				: from.contentFp === edit.contentFp ? from.coveredTextFp
				: undefined;
			const merged: NotesSource = {
				...to, filePath: edit.filePath, contentFp: edit.contentFp,
				...(preservedCoveredTextFp ? { coveredTextFp: preservedCoveredTextFp } : { coveredTextFp: undefined }),
				mergedSourceIds: [...new Set([...(to.mergedSourceIds ?? []), from.id, ...(from.mergedSourceIds ?? [])])],
				extractions: [...(to.extractions ?? []), ...(from.extractions ?? [])].sort((a, b) => a.startedAt - b.startedAt),
			};
			sources = sources!.filter(({ id }) => id !== from.id).map((row) => row === to ? merged : row);
			const redirects = sourceAliases([merged]);
			nodes = nodes.map((row) => redirectProvenance(row, redirects));
			chains = chains.map((row) => redirectProvenance(row, redirects));
		} else if (edit.kind === "cover") {
			const from = find(edit.from);
			const targets = [...new Set(edit.coveredBy)].map(find);
			if (targets.length < 2 || targets.includes(from)) throw new GraphRefactorError("Choose at least two other nodes");
			const moved = nodes.filter(({ id }) => id === from.id);
			const provenance = moved.flatMap((row) => row.provenance);
			nodes = nodes.filter(({ id }) => id !== from.id);
			for (const target of targets) {
				nodes.push({ ...target, aliases: [], provenance });
			}
			chains = chains.flatMap((row) => {
				if (row.conclusion === from.id) {
					unmappedChains.push(row);
					return [];
				}
				if (!row.premises.includes(from.id)) return [row];
				const premises = [...new Set(row.premises.flatMap((id) => id === from.id ? targets.map(({ id }) => id) : [id]))];
				return premises.includes(row.conclusion) ? [] : [{ ...row, premises }];
			});
			retirements.add(from.id);
			focus = targets[0]!.id;
		} else {
			const from = find(edit.from);
			const to = find(edit.to);
			if (from.id === to.id) throw new GraphRefactorError("Choose two distinct nodes");
			if (edit.kind === "merge") {
				retirements.add(from.id);
				const moved = nodes.filter(({ id }) => id === from.id);
				const mergedNodeIds = [...new Set([...(to.mergedNodeIds ?? []), from.id, ...(from.mergedNodeIds ?? [])])];
				const merged = { ...to, mergedNodeIds, aliases: [...new Set([...to.aliases, ...mergedNodeIds, from.name])].filter(Boolean) };
				nodes = nodes.filter(({ id }) => id !== from.id).map((row) => row === to ? merged : row);
				nodes.push(...moved.map((row) => ({ ...row, id: to.id })));
				chains = chains.flatMap((row) => {
					if (row.conclusion !== from.id && !row.premises.includes(from.id)) return [row];
					const conclusion = row.conclusion === from.id ? to.id : row.conclusion;
					const premises = [...new Set(row.premises.map((id) => id === from.id ? to.id : id))];
					return premises.includes(conclusion) ? [] : [{ ...row, premises, conclusion }];
				});
			} else link(from.id, to.id);
			focus = to.id;
		}
	}
	const changes = graphRowChanges(before, { nodes, chains, sources });
	const retired = changes.nodes.filter(({ id, after }) => retirements.has(id) && !after.length).map(({ before }) => before[0]!);
	const mutation: GraphMutationRecord = {
		id: newGraphMutationId(), kind: "refactor", at, changes,
		...(retired.length && { deletedNodes: retired }),
		...(unmappedChains.length && { deletedChains: unmappedChains }),
		note: edits.length === 1 ? edits[0]!.kind : "batch",
	};
	return { mutation, focus, ...(unmappedChains.length ? { unmappedChains } : {}) };
}

function latestRefactor(ledger: readonly GraphMutationRecord[], mutationId?: string) {
	const undone = new Set(ledger.filter(({ kind }) => kind === "undo-refactor" || kind === "restore").map(({ restoredMutationId }) => restoredMutationId));
	return ledger.findLast(({ id, kind }) => kind === "refactor" && !undone.has(id) && (!mutationId || mutationId === id));
}

export type LastGraphEdit = { id: string; kind: GraphEdit["kind"] | "batch"; at: string; nodeId?: string };

/** The step the edit panel can still undo after a reload. Source clean-ups are not panel edits. */
export function lastGraphEdit(ledger: readonly GraphMutationRecord[]): LastGraphEdit | undefined {
	const target = latestRefactor(ledger);
	if (!target?.changes) return undefined;
	const kind = target.note;
	if (kind !== "batch" && kind !== "create" && kind !== "edit" && kind !== "merge" && kind !== "split"
		&& kind !== "link-premise" && kind !== "bridge" && kind !== "unlink") return undefined;
	const { nodes, chains } = target.changes;
	const nodeId = kind === "batch" ? undefined
		: kind === "create" || kind === "edit" || kind === "merge" ? nodes.find(({ after }) => after.length)?.id
		: (chains[0]?.after[0] ?? chains[0]?.before[0])?.conclusion;
	return { id: target.id, kind, at: target.at, nodeId };
}

export function prepareGraphUndo(rows: GraphRows, ledger: GraphMutationRecord[], mutationId?: string, at = new Date().toISOString()) {
	const target = latestRefactor(ledger, mutationId);
	if (!target?.changes) throw new GraphRefactorError("No structure change to undo", 404);
	function reverse<T extends { id: string }>(current: T[], changes: RowChange<T>[]) {
		const groups = groupRows(current);
		return changes.map(({ id, before, after }) => {
			if (JSON.stringify(groups.get(id) ?? []) !== JSON.stringify(after)) {
				throw new GraphRefactorError("A later edit touches this change. Undo that edit first.", 409);
			}
			return { id, before: after, after: before };
		});
	}
	const changes = { nodes: reverse(rows.nodes, target.changes.nodes), chains: reverse(rows.chains, target.changes.chains),
		...(target.changes.sources?.length && { sources: reverse(rows.sources ?? [], target.changes.sources) }) };
	const finalIds = new Set(applyRowChanges(rows.nodes, changes.nodes).map(({ id }) => id));
	const removed = new Set(changes.nodes.filter(({ after }) => after.length === 0).map(({ id }) => id));
	const invalid = applyRowChanges(rows.chains, changes.chains).some((chain) =>
		[chain.conclusion, ...chain.premises].some((id) => removed.has(id)));
	if (invalid || changes.chains.some(({ after }) => after.some((chain) =>
		[chain.conclusion, ...chain.premises].some((id) => !finalIds.has(id))))) {
		throw new GraphRefactorError("A later edit touches this reasoning chain. Undo that edit first.", 409);
	}
	const mutation: GraphMutationRecord = { id: newGraphMutationId(), kind: "undo-refactor", at, changes, restoredMutationId: target.id };
	return { mutation, focus: changes.nodes.find(({ after }) => after.length > 0)?.id };
}
