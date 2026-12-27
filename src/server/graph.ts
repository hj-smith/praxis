import { graphNotes } from "./graph-notes.ts";
import * as fs from "node:fs";
import { activeTeachingPropositions } from "../core/teaching-priorities.ts";
import { listChatsWithRecords } from "../store/chats.ts";
import { captureStore } from "../store/capture.ts";
import { companionReviewStore } from "../store/companion-review.ts";
import { readLearnerProfile } from "../store/learner-profile.ts";
import { graphLearningStore } from "../store/graph-learning.ts";
import { readableGraphSources, previousGraphLesson } from "./graph-learning.ts";
import { ANALOGIES_FILE, GRAPH_TRANSLATIONS_FILE, LEDGER_FILES, POSITIONS_FILE, REGIONS_FILE, SOURCES_FILE } from "../../config.ts";
import type { GraphHistoryView, GraphNodeDetail, GraphNodeOutline, GraphOverview } from "../../app/api/graph/contract.ts";
import { computeNodeLearnStates, createTerrainHistory, filterGraphAtTime, memoryAtTime, memoryBand, taughtNodeIds, type TerrainGraphSnapshot, type TerrainHistoryChat } from "../core/graph-terrain.ts";
import type { GraphCostSummary } from "../core/cost-summary.ts";
import { graphCostSummary } from "../core/cost-summary.ts";
import { deriveView, getGraph, graphSnapshot } from "../core/graph.ts";
import { attachImpToCommunities, birthSessionPartition } from "../core/session-clusters.ts";
import { MIN_CLUSTER_SIZE } from "../core/clusters.ts";
import type { GraphNode, GraphSnapshot } from "../core/contracts.ts";
import { createGraphHistory, type GraphHistoryChat } from "../core/graph-history.ts";
import { deriveEpistemicMap } from "../core/graph-mutations.ts";
import { graphAliases, lastGraphEdit, type LastGraphEdit } from "../core/graph-refactor.ts";
import { graphActivity } from "../core/graph-views.ts";
import { formatChainLine } from "../core/chains.ts";
import { sourceDisplayNames } from "./source-name.ts";
import {
	deleteNodeTraces,
	type NodeDeletionStats,
} from "../core/graph-deletion.ts";
import { listGraphTrash, purgeGraphTrash, restoreGraphTrash } from "../core/graph-trash.ts";
import { readNotebook } from "./language-notebook.ts";
import { deriveGraphRegions, graphRegionLocale, listGraphAnalogies } from "./graph-regions.ts";
import {
	effectiveGraphLanguage,
	localizeNodeForLanguage,
	localizeNodesForLanguage,
	scheduleGraphTranslation,
} from "./graph-translations.ts";
import { stores } from "./stores.ts";
import { callCost } from "./pricing.ts";
import type { ResolvedGraphLanguage } from "../core/settings.ts";

function localizedGraphStore(targetLang: ResolvedGraphLanguage) {
	if (targetLang === "source") return stores.graphStore;
	const rawNodes = getGraph(stores.graphStore).nodes;
	const localizedById = new Map(localizeNodesForLanguage(rawNodes, targetLang).map((node) => [node.id, node]));
	return {
		...stores.graphStore,
		readNodes: () => {
			const seen = new Set<string>();
			return stores.graphStore.readNodes().map((line) => {
				if (seen.has(line.id)) return line;
				seen.add(line.id);
				const loc = localizedById.get(line.id);
				return loc ? { ...line, name: loc.name, statement: loc.statement, aliases: [...loc.aliases] } : line;
			});
		},
	};
}

/**
 * Server-side graph entry for the home view (GET /api/graph). A PURE READ:
 * the extraction pipeline (the sole graph writer) is triggered by quiz
 * answers in sessions (turn-service), never from here — the home view
 * reflects whatever the pipeline has merged so far.
 */
export function graphView(locale?: string | null, acceptLanguage?: string | null): TerrainGraphSnapshot {
	const regionLocale = graphRegionLocale(locale, acceptLanguage);
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	if (targetLang !== "source") scheduleGraphTranslation(targetLang);
	const fileSourceNames = { ...sourceDisplayNames(stores.graphStore.readSources()), ...sourceNames() };
	const snapshot = graphSnapshot(
		{ ...stores, graphStore: localizedGraphStore(targetLang) },
		fileSourceNames,
		(_, nodes) => graphTerrain(listChatsWithRecords().chats, nodes),
	);
	const regions = deriveGraphRegions(
		{ nodes: snapshot.propositions, chains: snapshot.chains },
		snapshot.logicalEdges,
		snapshot.sessions,
		snapshot.fileSources,
		fileSourceNames,
		{ triggerBackgroundNaming: true, locale: regionLocale },
	);
	const analogies = listGraphAnalogies(snapshot.propositions, regions);
	return { ...snapshot, regions, analogies };
}

function sourceNames(): Record<string, string> {
	const organization = stores.sourceOrganizationStore.read();
	return Object.fromEntries(Object.entries(organization.placements).flatMap(([id, p]) => p.name === undefined ? [] : [[id, p.name]]));
}

function graphNodeOutline({ id, name, createdAt, provenance }: GraphNode): GraphNodeOutline {
	return { id, name, createdAt, sourceIds: [...new Set(provenance.map(({ chatId }) => chatId))] };
}

/** Classroom probes and practice reviews can both target nodes without graph provenance. */
function graphSources(nodes: readonly GraphNode[]) {
	const sources = stores.graphStore.readSources();
	const sourcesById = new Map(sources.map((source) => [source.id, source]));
	const sourceIds = new Set(nodes.flatMap((node) => node.provenance.map(({ chatId }) => chatId)));
	const sessions: Record<string, string> = {};
	const fileSources: Record<string, string> = {};
	const { summaries: listed, chats } = listChatsWithRecords();
	const records = new Map(chats.map((chat) => [chat.id, chat]));
	for (const id of sourceIds) {
		const chat = records.get(id);
		if (chat) sessions[id] = chat.title;
		else {
			const source = sourcesById.get(id);
			if (source) fileSources[id] = source.filePath;
		}
	}
	return { sessions, fileSources, records, listed, sources };
}

function graphTerrain(records: readonly TerrainHistoryChat[], nodes: readonly GraphNode[]) {
	const terrain = createTerrainHistory(records, nodes);
	terrain.events.push(...graphLearningStore.events(), ...companionReviewStore.events());
	const profile = readLearnerProfile();
	terrain.schedule = { requestRetention: profile.manual.requestRetention, weights: profile.fsrs.weights ?? undefined };
	const aliases = graphAliases(nodes);
	terrain.events = terrain.events.map((event) => {
		const id = aliases.get(event.nodeId);
		return id ? { ...event, nodeId: id } : event;
	});
	return terrain;
}

/** The initial canvas needs only one set of nodes and present-day memory.
 *  Full review events, the timeline, and epistemic derivation are demand reads. */
export function graphOverview(locale?: string | null, acceptLanguage?: string | null): GraphOverview {
	const regionLocale = graphRegionLocale(locale, acceptLanguage);
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	if (targetLang !== "source") scheduleGraphTranslation(targetLang);
	const names = sourceNames();
	const rawGraph = getGraph(stores.graphStore);
	const graph = { ...rawGraph, nodes: localizeNodesForLanguage(rawGraph.nodes, targetLang) };
	const { nodes, ...geometry } = deriveView(graph);
	const { sessions, fileSources, records, listed, sources } = graphSources(nodes);
	const fileSourceNames = sourceDisplayNames(sources.filter(({ id }) => Object.hasOwn(fileSources, id)));
	const clusters = birthSessionPartition(graph.nodes)
		.filter(({ members }) => members.length >= MIN_CLUSTER_SIZE)
		.map(({ id, members }) => {
			const file = fileSources[id];
			return { id, members, label: sessions[id] ?? (file === undefined ? null : names[id] ?? fileSourceNames[id] ?? null) };
		});
	attachImpToCommunities(clusters, graph.nodes, graph.chains);
	const terrain = graphTerrain([...records.values()], graph.nodes);
	const at = Date.now();
	const memories: GraphOverview["memories"] = {};
	const needsTeaching = activeTeachingPropositions(captureStore.readPriorities().needsTeaching);
	for (const [id, item] of memoryAtTime(graph.nodes, terrain, at, true)) {
		if (item.reps > 0) {
			const { reps, due, retrievability, state, routing, stability, lastReview, verified, lastAnswerCorrect } = item;
			memories[id] = { reps, due, retrievability, state, routing: needsTeaching.has(id) ? "teaching" : routing,
				stability, lastReview, verified, lastAnswerCorrect, band: memoryBand(item, at) };
		}
	}
	const positions = stores.graphStore.readPositions();
	const aliases = graphAliases(graph.nodes);
	const selfKnownIds = graphLearningStore.knownIds();
	const states = computeNodeLearnStates(graph.nodes, graph.chains, new Map(Object.entries(memories)),
		new Set([...taughtNodeIds(graph.nodes, terrain.sessions, at), ...selfKnownIds]), at);
	const learningStates = Object.fromEntries([...states].map(([id, { brightness, dueRing, masteredGold, mastery }]) =>
		[id, { brightness, dueRing, masteredGold, mastery }]));
	const regions = deriveGraphRegions(
		graph,
		geometry.logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		{ triggerBackgroundNaming: true, locale: regionLocale },
	);
	const analogies = listGraphAnalogies(graph.nodes, regions);
	return {
		...geometry, nodes: nodes.map(graphNodeOutline),
		chains: graph.chains.map((chain) => ({ ...chain, provenance: [] })),
		sessions, fileSources, fileSourceNames, clusters, regions, analogies, at, memories, learningStates, terrainSessions: terrain.sessions, selfKnownIds, nodePins: graphNotes.pins(),
		activity: graphActivity(graph.nodes, terrain, at),
		fsrsWeights: terrain.schedule?.weights,
		...(aliases.size > 0 && { aliases: Object.fromEntries(aliases) }),
		latestFileSourceId: sources.filter(({ id }) => Object.hasOwn(fileSources, id))
			.sort((a, b) => b.importedAt.localeCompare(a.importedAt))[0]?.id,
		hasHistory: nodes.length > 0 || listed.length > 0 || sources.length > 0 ||
			(stores.graphStore.readMutations?.().length ?? 0) > 0 || (stores.graphStore.readEpistemic?.().length ?? 0) > 0,
		...(Object.keys(positions).length > 0 ? { positions } : {}),
	};
}

export function graphHistoryView(locale?: string | null, acceptLanguage?: string | null): GraphHistoryView {
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const nodeLines = localizedGraphStore(targetLang).readNodes();
	const chainLines = stores.graphStore.readChains();
	const graph = getGraph({ readNodes: () => nodeLines, readChains: () => chainLines });
	const { records, listed, sources } = graphSources(deriveView(graph).nodes);
	const chats = new Map<string, GraphHistoryChat>(listed.map((chat) => [chat.id, chat]));
	for (const [id, record] of records) chats.set(id, record);
	const mutations = stores.graphStore.readMutations?.() ?? [];
	const epistemicLines = stores.graphStore.readEpistemic?.() ?? [];
	const terrain = graphTerrain([...records.values()], graph.nodes);
	const localizeOutline = (node: GraphNode) => graphNodeOutline(localizeNodeForLanguage(node, targetLang));
	return {
		terrain,
		timeline: createGraphHistory({ nodeLines, chainLines, nodes: graph.nodes, chats: [...chats.values()], sources,
			mutations, epistemicLines, recordedReviews: terrain.events }),
		mutations: mutations.filter(({ kind }) => kind !== "structure-rows")
			.map(({ id, kind, at, addedNodeIds, addedChainIds, restoredNodeIds, restoredChainIds, deletedNodes, deletedChains, changes }) => ({
			id, kind, at, addedNodeIds, addedChainIds, restoredNodeIds, restoredChainIds,
			deletedNodes: deletedNodes?.map(localizeOutline),
			deletedChains,
			...(changes && { changes: {
				nodes: changes.nodes.map(({ id, before, after }) => ({ id, before: before.map(localizeOutline), after: after.map(localizeOutline) })),
				chains: changes.chains,
			} }),
		})),
	};
}

export function graphHistoryFrame(at: number, locale?: string | null, acceptLanguage?: string | null) {
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const graph = getGraph(localizedGraphStore(targetLang));
	const historical = filterGraphAtTime(graph.nodes, graph.chains, at, stores.graphStore.readMutations?.());
	const { logicalEdges } = deriveView(historical);
	const { records } = graphSources(historical.nodes);
	const memories = memoryAtTime(historical.nodes, graphTerrain([...records.values()], historical.nodes), at, true);
	const positions = stores.graphStore.readPositions();
	return {
		propositions: historical.nodes.map((node) => {
			const memory = memories.get(node.id);
			return {
				...graphNodeOutline(node), statement: node.statement, position: positions[node.id],
				retrievability: memory?.retrievability ?? 0, memoryBand: memoryBand(memory, at),
			};
		}),
		logicalEdges,
	};
}

export function graphSearch(query: string, locale?: string | null, acceptLanguage?: string | null): string[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const rawGraph = getGraph(stores.graphStore);
	const nodes = localizeNodesForLanguage(rawGraph.nodes, targetLang);
	const matches = (node: GraphNode) =>
		node.name.toLowerCase().includes(q)
		|| node.statement.toLowerCase().includes(q)
		|| node.aliases.some((alias) => alias.toLowerCase().includes(q));
	const ids = new Set(nodes.filter(matches).map(({ id }) => id));
	for (const mutation of stores.graphStore.readMutations?.() ?? []) {
		for (const node of mutation.deletedNodes ?? []) {
			const loc = localizeNodeForLanguage(node, targetLang);
			if (matches(loc)) ids.add(loc.id);
		}
	}
	return [...ids];
}

/** The chain table intentionally browses full statements and aliases. */
export function graphChainTable(locale?: string | null, acceptLanguage?: string | null): Pick<GraphSnapshot, "propositions" | "chains"> & { lastEdit?: LastGraphEdit } {
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const { nodes, chains } = getGraph(stores.graphStore);
	return { propositions: localizeNodesForLanguage(nodes, targetLang), chains, lastEdit: lastGraphEdit(stores.graphStore.readMutations?.() ?? []) };
}

export function graphNodeDetail(id: string, locale?: string | null, acceptLanguage?: string | null): GraphNodeDetail | null {
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const rawGraph = getGraph(stores.graphStore);
	const graph = { ...rawGraph, nodes: localizeNodesForLanguage(rawGraph.nodes, targetLang) };
	id = graphAliases(graph.nodes).get(id) ?? id;
	const view = deriveView(graph);
	const live = view.nodes.find((node) => node.id === id);
	let node = live;
	if (!node) {
		const mutations = (stores.graphStore.readMutations?.() ?? []).toReversed();
		const names = new Map(graph.nodes.map((entry) => [entry.id, entry]));
		for (const mutation of mutations) {
			for (const deleted of mutation.deletedNodes ?? []) {
				if (!names.has(deleted.id)) names.set(deleted.id, localizeNodeForLanguage(deleted, targetLang));
			}
		}
		node = names.get(id);
		if (!node) {
			const chain = mutations.flatMap((mutation) => mutation.deletedChains ?? []).find((entry) => entry.id === id && entry.premises.length > 1);
			if (!chain) return null;
			node = { id, name: "⟹", statement: formatChainLine(chain, Object.fromEntries(names)), aliases: [],
				createdAt: chain.createdAt, provenance: chain.provenance };
		}
	}
	const { records, fileSources } = graphSources(view.nodes);
	const reviewEvents = graphTerrain([...records.values()], graph.nodes).events.filter((event) => event.nodeId === id);
	const epistemic = live && !id.startsWith("arg_")
		? deriveEpistemicMap(graph.nodes, stores.graphStore.readEpistemic?.(), graph.chains)[id]
		: undefined;
	return { node, reviewEvents, epistemic,
		readableSourceIds: readableGraphSources(node, fileSources),
		previousLessonId: live ? previousGraphLesson(id) : undefined,
	};
}

/** The graph view's cost surface (GET /api/graph/costs — the 2026-09 cost
 *  pill): fold every usage channel into stage totals + recent runs. A pure
 *  read over the chat records (chat-front-door runs), the notes sources
 *  (notes-front-door runs), and the naming ledger (graph-global runs);
 *  dollars are inferred by the pure core fold (core/cost-summary.ts +
 *  prices.ts) — nothing here stores or caches money. */
export function graphCosts(): GraphCostSummary {
	const chats = stores.chatStore
		.listChats()
		.flatMap((summary) => {
			const record = stores.chatStore.getChat(summary.id);
			return record?.extractions?.length
				? [{ title: record.title ?? summary.id, extractions: record.extractions }]
				: [];
		});
	const names = sourceNames();
	const rawSources = stores.graphStore
		.readSources()
		.filter((s) => s.extractions?.length);
	const displayNames = sourceDisplayNames(rawSources);
	const sources = rawSources.map((s) => ({
		filePath: names[s.id] ?? displayNames[s.id] ?? s.filePath,
		extractions: s.extractions!,
	}));
	return graphCostSummary({ chats, sources }, callCost);
}

/** The graph's version stamp (session-deletion wave 6): the max mtime
 * across every graph data file — ledgers, positions. Moves on ANY
 * graph write (merge append, settle, or a deletion's atomic rewrite),
 * never moves on reads, and needs no bookkeeping of its own: the fs
 * IS the counter. Consumers poll it (the activity feed
 *  carries it; the DELETE response returns it) to know clusters/layout
 *  must refetch — the "graph changed underneath me" signal. */
export function graphRevision(): number {
	let revision = 0;
	for (const file of [
		LEDGER_FILES.nodes,
		LEDGER_FILES.chains,
		LEDGER_FILES.sessions,
		LEDGER_FILES.coverage,
		LEDGER_FILES.mutations,
		LEDGER_FILES.epistemic,
		SOURCES_FILE,
		POSITIONS_FILE,
		REGIONS_FILE,
		ANALOGIES_FILE,
		GRAPH_TRANSLATIONS_FILE,
	]) {
		try {
			revision = Math.max(revision, fs.statSync(file).mtimeMs);
		} catch {
			/* absent — nothing has ever written it */
		}
	}
	return revision;
}

// ─── single-node deletion (node interlude, owner-locked full-death) ──────────

/** What deleteGraphNode did — the route maps it straight to HTTP. */
export type NodeDeleteOutcome =
	| { ok: false; status: 404; code: "not_found"; error: string }
	| { ok: true; stats: NodeDeletionStats; graphRevision: number };

/** Synchronous with respect to extraction merges. A merge ignores links to absent nodes. */
export function deleteGraphNode(nodeId: string): NodeDeleteOutcome {
	const stats = deleteNodeTraces(stores.graphStore, nodeId);
	if (stats === null) {
		return { ok: false, status: 404, code: "not_found", error: "No such node" };
	}
	return { ok: true, stats, graphRevision: graphRevision() };
}

function notebookIds(): Set<string> {
	return new Set(readNotebook().entries.map((entry) => entry.id));
}

export function graphTrash() {
	return { entries: listGraphTrash(stores.graphStore, notebookIds()) };
}

export function restoreGraphTrashEntry(id: string) {
	const receipt = restoreGraphTrash(stores.graphStore, id, notebookIds());
	return receipt && { ...receipt, graphRevision: graphRevision() };
}

export function purgeGraphTrashEntry(id: string) {
	return purgeGraphTrash(stores.graphStore, id, notebookIds()) ? { graphRevision: graphRevision() } : null;
}

