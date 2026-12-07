import { normalizeContext } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { piEngineForSpec, piModels } from "../agent/models.ts";
import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import type { GraphAnalogyBridge, GraphChain, GraphEdge, GraphNode, GraphRegionsPayload } from "../core/contracts.ts";
import { emit } from "../core/events.ts";
import { deriveView, getGraph } from "../core/graph.ts";
import { findStructuralIsomorphisms } from "../core/graph-isomorphism.ts";
import {
	buildGraphRegions,
	continentByNodeId,
	filterValidAnalogies,
	type RegionLabelCache,
} from "../core/graph-regions.ts";
import { desktopAuxiliaryModel } from "./model-service-runtime.ts";
import { sourceDisplayNames } from "./source-name.ts";
import { effectiveSettings, stores } from "./stores.ts";

export type RegionCompletionFn = (systemPrompt: string, content: string, signal: AbortSignal) => Promise<string>;

function resolveRegionModelSlot(tier: "fast" | "reasoning") {
	const models = effectiveSettings().models;
	const primary = tier === "fast" ? (models.cheap ?? models.strong) : (models.strong ?? models.cheap);
	if (primary && !isExternalCliProvider(primary.provider)) return primary;

	const aux = desktopAuxiliaryModel();
	if (aux) return aux;
	const registry = piModels();
	if (process.env.LH_PUBLIC_DESKTOP_BUILD !== "1" && registry.getModel("custom", "auto/deepseek-v4.1-flash")) {
		return { provider: "custom" as const, id: "auto/deepseek-v4.1-flash", thinkingLevel: "minimal" as const };
	}
	return primary;
}

async function regionModelCompletion(
	systemPrompt: string,
	content: string,
	signal: AbortSignal,
	tier: "fast" | "reasoning" = "fast",
): Promise<string> {
	const slot = resolveRegionModelSlot(tier);
	if (!slot) throw new Error("graph_region_model_unconfigured");
	const engine = piEngineForSpec(
		{ ...slot, thinkingLevel: tier === "fast" ? "minimal" : "low" },
		false,
	);
	signal.throwIfAborted();
	const response = await engine.streamFn(
		engine.model,
		normalizeContext({
			systemPrompt,
			messages: [{ role: "user", content, timestamp: Date.now() }],
		}),
		{ signal, maxTokens: tier === "fast" ? 8192 : 12000 },
	).result();
	signal.throwIfAborted();
	if (response.stopReason !== "stop") {
		throw new Error(response.errorMessage ?? `graph_region_model_failed:${response.stopReason}`);
	}
	const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();
	if (!text) throw new Error("graph_region_model_empty");
	return text;
}

function extractJsonText(raw: string): string {
	const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
	const arrStart = cleaned.indexOf("[");
	const objStart = cleaned.indexOf("{");
	if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
		const end = cleaned.lastIndexOf("]");
		if (end > arrStart) return cleaned.slice(arrStart, end + 1);
	}
	if (objStart >= 0) {
		const end = cleaned.lastIndexOf("}");
		if (end > objStart) return cleaned.slice(objStart, end + 1);
	}
	return cleaned;
}

function readSourceContext(propositions: readonly GraphNode[]) {
	const organization = stores.sourceOrganizationStore.read();
	const sources = stores.graphStore.readSources();
	const sourcesById = new Map(sources.map((s) => [s.id, s]));
	const sessions: Record<string, string> = {};
	const fileSources: Record<string, string> = {};
	for (const node of propositions) {
		for (const pt of node.provenance) {
			if (sessions[pt.chatId] || fileSources[pt.chatId]) continue;
			const chat = stores.chatStore.getChat(pt.chatId);
			if (chat) sessions[pt.chatId] = chat.title;
			else if (sourcesById.has(pt.chatId)) fileSources[pt.chatId] = sourcesById.get(pt.chatId)!.filePath;
		}
	}
	const fileSourceNames = sourceDisplayNames(sources.filter(({ id }) => Object.hasOwn(fileSources, id)));
	return { organization, sessions, fileSources, fileSourceNames };
}

function degreeByNode(logicalEdges: readonly GraphEdge[]): Map<string, number> {
	const deg = new Map<string, number>();
	for (const e of logicalEdges) {
		deg.set(e.from, (deg.get(e.from) ?? 0) + 1);
		deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
	}
	return deg;
}

const regionNameResponseSchema = z.object({
	continents: z.record(z.string(), z.string().trim().min(1).max(40)).optional().default({}),
	plates: z.record(z.string(), z.string().trim().min(1).max(48)).optional().default({}),
});

let namingInFlight: string | null = null;
const namingAttempted = new Map<string, number>();
const NAMING_COOLDOWN_MS = 10 * 60_000;

export function deriveGraphRegions(
	graph: { nodes: GraphNode[]; chains: GraphChain[] },
	logicalEdges: readonly GraphEdge[],
	sessions: Readonly<Record<string, string>>,
	fileSources: Readonly<Record<string, string>>,
	fileSourceNames?: Readonly<Record<string, string>>,
	options?: { triggerBackgroundNaming?: boolean },
): GraphRegionsPayload {
	const organization = stores.sourceOrganizationStore.read();
	const cachedLabels = stores.graphStore.readRegionLabels?.() ?? undefined;
	const regions = buildGraphRegions({
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels,
	});
	if (options?.triggerBackgroundNaming && needsModelNaming(regions)) {
		scheduleBackgroundRegionNaming(regions.fingerprint);
	}
	return regions;
}

function needsModelNaming(regions: GraphRegionsPayload): boolean {
	return (
		regions.continents.some((c) => c.namedBy === "auto") ||
		regions.plates.some((p) => p.subdivided && p.namedBy === "auto")
	);
}

function scheduleBackgroundRegionNaming(fingerprint: string): void {
	if (namingInFlight === fingerprint) return;
	const lastAttempt = namingAttempted.get(fingerprint) ?? 0;
	if (Date.now() - lastAttempt < NAMING_COOLDOWN_MS) return;
	namingInFlight = fingerprint;
	namingAttempted.set(fingerprint, Date.now());
	void nameGraphRegionsNow(AbortSignal.timeout(90_000), true)
		.catch(() => { /* fallback automatic labels remain active */ })
		.finally(() => {
			if (namingInFlight === fingerprint) namingInFlight = null;
		});
}

/** Use the configured model to name auto-clustered continents and subdivided plates from their content. */
export async function nameGraphRegionsNow(
	signal: AbortSignal,
	zh = true,
	complete: RegionCompletionFn = (sys, user, sig) => regionModelCompletion(sys, user, sig, "fast"),
): Promise<GraphRegionsPayload> {
	const graph = getGraph(stores.graphStore);
	const view = deriveView(graph);
	const { organization, sessions, fileSources, fileSourceNames } = readSourceContext(graph.nodes);
	const existingCache = stores.graphStore.readRegionLabels?.() ?? { continents: {}, plates: {} };
	const regions = buildGraphRegions({
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges: view.logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels: existingCache,
	});

	const unnamedContinents = regions.continents.filter((c) => c.namedBy === "auto");
	const unnamedPlates = regions.plates.filter((p) => p.subdivided && p.namedBy === "auto");
	if (unnamedContinents.length === 0 && unnamedPlates.length === 0) return regions;

	const propById = new Map(graph.nodes.map((n) => [n.id, n]));
	const deg = degreeByNode(view.logicalEdges);
	const sampleNodes = (memberIds: readonly string[], limit: number) =>
		memberIds
			.filter((id) => !id.startsWith("arg_") && propById.has(id))
			.sort((a, b) => (deg.get(b) ?? 0) - (deg.get(a) ?? 0) || (a < b ? -1 : 1))
			.slice(0, limit)
			.map((id) => propById.get(id)!.name);

	const payload = {
		continents: unnamedContinents.map((c) => ({
			id: c.id,
			currentLabel: c.label,
			topics: c.topics,
			samplePropositions: sampleNodes(c.members, 14),
		})),
		plates: unnamedPlates.map((p) => ({
			id: p.id,
			continentId: p.continentId,
			currentLabel: p.label,
			topics: p.topics,
			samplePropositions: sampleNodes(p.members, 12),
		})),
	};

	const lang = zh ? "Simplified Chinese" : "English";
	const systemPrompt =
		`You name regions of a personal knowledge graph purely from the provided propositions and keywords. ` +
		`Write concise, natural, human-readable names in ${lang}: ` +
		`2-6 Chinese characters (or 2-4 English words) for each broad discipline continent, ` +
		`and 4-8 Chinese characters (or 2-5 English words) for each specific topic plate so sibling plates inside the same source are clearly distinguishable. ` +
		`Do not include file extensions, version numbers, or raw internal IDs. ` +
		`Return ONLY a JSON object: {"continents": {"<id>": "<name>"}, "plates": {"<id>": "<name>"}}.`;

	const raw = await complete(systemPrompt, JSON.stringify(payload), signal);
	const parsed = regionNameResponseSchema.parse(JSON.parse(extractJsonText(raw)));

	const nextCache: RegionLabelCache = {
		version: regions.version,
		fingerprint: regions.fingerprint,
		continents: { ...existingCache.continents },
		plates: { ...existingCache.plates },
	};
	for (const c of unnamedContinents) {
		const name = parsed.continents[c.id]?.trim();
		if (name) {
			nextCache.continents[c.id] = {
				label: name,
				namedBy: "model",
				sourceIds: c.sourceIds,
				members: c.members.filter((id) => !id.startsWith("arg_")),
			};
		}
	}
	for (const p of unnamedPlates) {
		const name = parsed.plates[p.id]?.trim();
		if (name) {
			nextCache.plates[p.id] = {
				label: name,
				namedBy: "model",
				members: p.members.filter((id) => !id.startsWith("arg_")),
			};
		}
	}
	stores.graphStore.writeRegionLabels?.(nextCache);
	emit("record-changed", { chatId: "graph" });
	return buildGraphRegions({
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges: view.logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels: nextCache,
	});
}

// ─── Cross-Continent Analogy Bridges (P3) ───────────────────────────────────

export function listGraphAnalogies(
	propositions?: readonly GraphNode[],
	regions?: GraphRegionsPayload,
): GraphAnalogyBridge[] {
	const stored = stores.graphStore.readAnalogies?.() ?? [];
	if (stored.length === 0) return [];
	const nodes = propositions ?? getGraph(stores.graphStore).nodes;
	const liveIds = new Set(nodes.map((n) => n.id));
	return filterValidAnalogies(stored, liveIds, regions);
}

const analogyCandidateSchema = z.object({
	from: z.string().min(1),
	to: z.string().min(1),
	title: z.string().trim().min(2).max(64),
	mapping: z.string().trim().min(8).max(400),
	evidence: z.string().trim().min(8).max(400),
});

export interface AnalogyDiscoveryResult {
	bridges: GraphAnalogyBridge[];
	saved: boolean;
}

/** Ask the model to discover genuine cross-continent structural analogies with explicit evidence.
 *  Strictly avoids surface keyword collisions and never creates reasoning chains. */
export async function discoverCrossContinentAnalogies(
	signal: AbortSignal,
	options?: {
		zh?: boolean;
		save?: boolean;
		complete?: RegionCompletionFn;
	},
): Promise<AnalogyDiscoveryResult> {
	const zh = options?.zh ?? true;
	const save = options?.save ?? false;
	const complete: RegionCompletionFn =
		options?.complete ?? ((sys, user, sig) => regionModelCompletion(sys, user, sig, "reasoning"));

	const graph = getGraph(stores.graphStore);
	const view = deriveView(graph);
	const { organization, sessions, fileSources, fileSourceNames } = readSourceContext(graph.nodes);
	const regions = buildGraphRegions({
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges: view.logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels: stores.graphStore.readRegionLabels?.() ?? undefined,
	});
	if (regions.continents.length < 2) return { bridges: [], saved: false };

	const propById = new Map(graph.nodes.map((n) => [n.id, n]));
	const contOf = continentByNodeId(regions);
	const deg = degreeByNode(view.logicalEdges);

	// 1. Structural isomorphism clues across different continents (domain-blind topology, low lexical Jaccard)
	const isoMatches = findStructuralIsomorphisms(graph.nodes, graph.chains, {
		maxLexicalJaccard: 0.25,
		minStructuralScore: 0.85,
		requireDistinctSources: true,
		limit: 8,
	}).filter((m) => {
		const ca = contOf.get(m.coneA.sinkNodeId)?.id;
		const cb = contOf.get(m.coneB.sinkNodeId)?.id;
		return ca !== undefined && cb !== undefined && ca !== cb;
	});

	// 2. Representative propositions per continent (ordered by structural degree + concise statement)
	const continentSummaries = regions.continents.map((cont) => {
		const candidates = cont.members
			.filter((id) => !id.startsWith("arg_") && propById.has(id))
			.sort((a, b) => (deg.get(b) ?? 0) - (deg.get(a) ?? 0) || (a < b ? -1 : 1))
			.slice(0, 18)
			.map((id) => {
				const node = propById.get(id)!;
				return {
					id: node.id,
					name: node.name,
					statement: node.statement.length > 120 ? `${node.statement.slice(0, 120)}…` : node.statement,
				};
			});
		return {
			continentId: cont.id,
			continentLabel: cont.label,
			propositions: candidates,
		};
	});

	const existing = listGraphAnalogies(graph.nodes, regions);
	const existingPairs = existing.map((b) => [b.from, b.to]);

	const lang = zh ? "Simplified Chinese" : "English";
	const systemPrompt =
		`You are identifying high-value cross-discipline structural analogies ("Analogy Bridges") between propositions from DIFFERENT continents of a personal knowledge graph. ` +
		`RULES:\n` +
		`1. Each bridge MUST connect one proposition id from continent A (from) and one proposition id from a DIFFERENT continent B (to).\n` +
		`2. Only propose GENUINE relational or mathematical structural isomorphisms (for example: shared differential/exponential dynamics, conservation/accounting identities, negative-feedback equilibrium, threshold/bottleneck gating, or coupled relaxation). ` +
		`3. NEVER propose surface keyword collisions (such as sharing generic words like "mechanism", "regulation", "transfer", "balance", or "constant" without matching causal/mathematical structure).\n` +
		`4. Explain the exact structural correspondence in "mapping" and cite the concrete shared mechanism/equation/causal pattern from both statements in "evidence".\n` +
		`5. Return at most 5 highest-value bridges (or [] if none are truly rigorous). Write title, mapping, and evidence in ${lang}.\n` +
		`Return ONLY a JSON array of objects: [{"from":"n_...","to":"n_...","title":"...","mapping":"...","evidence":"..."}].`;

	const userPayload = {
		continents: continentSummaries,
		structuralClues: isoMatches.slice(0, 5).map((m) => ({
			nodeA: { id: m.coneA.sinkNodeId, name: m.coneA.sinkName },
			nodeB: { id: m.coneB.sinkNodeId, name: m.coneB.sinkName },
			score: m.structuralScore,
			alignments: m.alignments.slice(0, 4).map((a) => `${a.nodeAName} ↔ ${a.nodeBName} (${a.roleLabel})`),
		})),
		existingPairs,
	};

	const raw = await complete(systemPrompt, JSON.stringify(userPayload), signal);
	const parsed = z.array(analogyCandidateSchema).max(8).safeParse(JSON.parse(extractJsonText(raw)));
	if (!parsed.success) return { bridges: [], saved: false };

	const liveIds = new Set(graph.nodes.map((n) => n.id));
	const now = new Date().toISOString();
	const rawBridges: GraphAnalogyBridge[] = parsed.data.map((item) => ({
		id: `br_${randomUUID().slice(0, 12)}`,
		from: item.from,
		to: item.to,
		title: item.title,
		mapping: item.mapping,
		evidence: item.evidence,
		source: "model",
		createdAt: now,
	}));
	const valid = filterValidAnalogies(rawBridges, liveIds, regions);

	if (save && valid.length > 0) {
		const merged = filterValidAnalogies([...existing, ...valid], liveIds, regions);
		stores.graphStore.writeAnalogies?.(merged);
		emit("record-changed", { chatId: "graph" });
		return { bridges: valid, saved: true };
	}
	return { bridges: valid, saved: false };
}

export function addAnalogyBridge(input: {
	from: string;
	to: string;
	title: string;
	mapping: string;
	evidence: string;
	source?: GraphAnalogyBridge["source"];
}): GraphAnalogyBridge {
	const graph = getGraph(stores.graphStore);
	const view = deriveView(graph);
	const { organization, sessions, fileSources, fileSourceNames } = readSourceContext(graph.nodes);
	const regions = buildGraphRegions({
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges: view.logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels: stores.graphStore.readRegionLabels?.() ?? undefined,
	});
	const liveIds = new Set(graph.nodes.map((n) => n.id));
	if (!liveIds.has(input.from) || !liveIds.has(input.to) || input.from === input.to) {
		throw new Error("类比桥两端必须指向两个不同的现有知识点");
	}
	const contOf = continentByNodeId(regions);
	const ca = contOf.get(input.from);
	const cb = contOf.get(input.to);
	if (ca && cb && ca.id === cb.id) {
		throw new Error("类比桥用于连接两个不同学科大陆之间的知识点");
	}
	const bridge: GraphAnalogyBridge = {
		id: `br_${randomUUID().slice(0, 12)}`,
		from: input.from,
		to: input.to,
		fromContinentId: ca?.id,
		toContinentId: cb?.id,
		title: input.title.trim(),
		mapping: input.mapping.trim(),
		evidence: input.evidence.trim(),
		source: input.source ?? "user",
		createdAt: new Date().toISOString(),
	};
	const existing = stores.graphStore.readAnalogies?.() ?? [];
	const merged = filterValidAnalogies([bridge, ...existing], liveIds, regions);
	stores.graphStore.writeAnalogies?.(merged);
	emit("record-changed", { chatId: "graph" });
	return merged.find((b) =>
		(b.from === bridge.from && b.to === bridge.to) || (b.from === bridge.to && b.to === bridge.from),
	) ?? bridge;
}

export function deleteAnalogyBridge(id: string): boolean {
	const existing = stores.graphStore.readAnalogies?.() ?? [];
	const next = existing.filter((b) => b.id !== id);
	if (next.length === existing.length) return false;
	stores.graphStore.writeAnalogies?.(next);
	emit("record-changed", { chatId: "graph" });
	return true;
}
