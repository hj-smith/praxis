import { normalizeContext } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { z } from "zod";
import { piEngineForSpec, type ResolvedModelSpec } from "../agent/models.ts";
import type { GraphAnalogyBridge, GraphChain, GraphEdge, GraphNode, GraphRegionsPayload } from "../core/contracts.ts";
import { emit, subscribe } from "../core/events.ts";
import { deriveView, getGraph } from "../core/graph.ts";
import { findStructuralIsomorphisms } from "../core/graph-isomorphism.ts";
import {
	buildGraphRegions,
	continentByNodeId,
	filterValidAnalogies,
	sanitizeRegionLabel,
	type BuildGraphRegionsInput,
	type RegionLabelCache,
} from "../core/graph-regions.ts";
import { resolveTaskModelCandidates } from "./dynamic-models.ts";
import { effectiveGraphLanguage, localizeNodesForLanguage } from "./graph-translations.ts";
import { sourceDisplayNames } from "./source-name.ts";
import { stores } from "./stores.ts";

export type RegionCompletionFn = (systemPrompt: string, content: string, signal: AbortSignal) => Promise<string>;

interface RegionNamingRuntimeState {
	inFlightFingerprint: string | null;
	lastAttempt: Map<string, number>;
	partitions: Map<RegionLocale, { key: string; regions: GraphRegionsPayload }>;
	locale?: RegionLocale;
	eventsWired: boolean;
	checkTimer?: ReturnType<typeof setTimeout>;
}

const REGION_NAMING_GLOBAL_KEY = Symbol.for("lh.graph-region-naming-state");
const NAMING_FAILURE_COOLDOWN_MS = 60_000;
type RegionLocale = "en" | "zh-CN";

function namingRuntimeState(): RegionNamingRuntimeState {
	const g = globalThis as typeof globalThis & { [REGION_NAMING_GLOBAL_KEY]?: RegionNamingRuntimeState };
	return (g[REGION_NAMING_GLOBAL_KEY] ??= {
		inFlightFingerprint: null,
		lastAttempt: new Map(),
		partitions: new Map(),
		eventsWired: false,
	});
}

export function graphRegionLocale(locale?: string | null, acceptLanguage?: string | null): RegionLocale {
	const record = stores.settingsStore.readSettings();
	const graphLang = record?.graph?.propositionLanguage ?? "auto";
	if (graphLang === "zh-CN" || graphLang === "en") return graphLang;
	const uiLang = record?.appearance?.language;
	if (uiLang === "zh-CN" || uiLang === "en") return uiLang;
	if (locale === "en") return "en";
	if (locale === "zh" || locale === "zh-CN") return "zh-CN";
	if (acceptLanguage) return acceptLanguage.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
	return namingRuntimeState().locale ?? "zh-CN";
}

export function resolveRegionModelCandidates(tier: "fast" | "reasoning"): Promise<ResolvedModelSpec[]> {
	return resolveTaskModelCandidates("auxiliary", stores.settingsStore.readSettings(), tier === "fast" ? "minimal" : "low");
}

async function regionModelCompletion(
	systemPrompt: string,
	content: string,
	signal: AbortSignal,
	tier: "fast" | "reasoning" = "fast",
): Promise<string> {
	const candidates = await resolveRegionModelCandidates(tier);
	if (candidates.length === 0) throw new Error("graph_region_model_unconfigured");

	let error: unknown;
	for (const slot of candidates) {
		signal.throwIfAborted();
		const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(tier === "fast" ? 20_000 : 35_000)]);
		try {
			const engine = piEngineForSpec(slot, false);
			const response = await engine.streamFn(
				engine.model,
				normalizeContext({
					systemPrompt,
					messages: [{ role: "user", content, timestamp: Date.now() }],
				}),
				{ signal: attemptSignal, maxTokens: tier === "fast" ? 4096 : 12000 },
			).result();
			if (response.stopReason !== "stop") {
				throw new Error(response.errorMessage ?? `graph_region_model_failed:${response.stopReason}`);
			}
			const text = response.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("")
				.trim();
			if (!text) throw new Error("graph_region_model_empty");
			return text;
		} catch (cause) {
			signal.throwIfAborted();
			error = cause;
		}
	}
	throw error;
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
	continents: z.record(z.string(), z.string()).optional().default({}),
	plates: z.record(z.string(), z.string()).optional().default({}),
});

export function needsModelNaming(regions: GraphRegionsPayload): boolean {
	return (
		regions.continents.some((c) => c.namedBy !== "model" && c.namedBy !== "folder") ||
		regions.plates.some((p) => p.namedBy !== "model")
	);
}

function partitionFor(input: BuildGraphRegionsInput, locale: RegionLocale): GraphRegionsPayload {
	const partitions = namingRuntimeState().partitions;
	// The persisted fingerprint identifies membership, so it misses title, text and label edits.
	const key = JSON.stringify(input);
	const saved = partitions.get(locale);
	if (saved?.key === key) return saved.regions;
	const regions = buildGraphRegions(input);
	partitions.set(locale, { key, regions });
	return regions;
}

export function deriveGraphRegions(
	graph: { nodes: GraphNode[]; chains: GraphChain[] },
	logicalEdges: readonly GraphEdge[],
	sessions: Readonly<Record<string, string>>,
	fileSources: Readonly<Record<string, string>>,
	fileSourceNames?: Readonly<Record<string, string>>,
	options?: { triggerBackgroundNaming?: boolean; locale?: RegionLocale },
): GraphRegionsPayload {
	ensureRegionNamingEventHooks();
	const organization = stores.sourceOrganizationStore.read();
	const locale = options?.locale ?? graphRegionLocale();
	const cachedLabels = stores.graphStore.readRegionLabels(locale) ?? undefined;
	const input: BuildGraphRegionsInput = {
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels,
	};
	const regions = partitionFor(input, locale);
	if (options?.triggerBackgroundNaming) {
		namingRuntimeState().locale = locale;
		if (needsModelNaming(regions)) scheduleBackgroundRegionNaming(input, regions, locale);
	}
	return regions;
}

function scheduleBackgroundRegionNaming(input: BuildGraphRegionsInput, regions: GraphRegionsPayload, locale: RegionLocale): void {
	if (process.env.NODE_ENV === "test") return;
	const state = namingRuntimeState();
	const key = `${locale}:${regions.fingerprint}`;
	if (state.inFlightFingerprint === key) return;
	const lastAttempt = state.lastAttempt.get(key) ?? 0;
	if (Date.now() - lastAttempt < NAMING_FAILURE_COOLDOWN_MS) return;
	state.inFlightFingerprint = key;
	state.lastAttempt.set(key, Date.now());
	void yieldTurn()
		.then(() => nameRegions(input, regions, AbortSignal.timeout(120_000), locale))
		.then((updated) => {
			if (!needsModelNaming(updated)) state.lastAttempt.delete(key);
		})
		.catch((err) => {
			console.warn("[graph-regions] background naming failed:", err instanceof Error ? err.message : String(err));
		})
		.finally(() => {
			if (state.inFlightFingerprint === key) state.inFlightFingerprint = null;
		});
}

/** Check whether the current graph has any unnamed or changed regions and schedule background naming. */
export function scheduleRegionNamingCheck(): void {
	if (process.env.NODE_ENV === "test") return;
	const state = namingRuntimeState();
	if (state.checkTimer) clearTimeout(state.checkTimer);
	state.checkTimer = setTimeout(() => {
		state.checkTimer = undefined;
		try {
			const rawGraph = getGraph(stores.graphStore);
			if (rawGraph.nodes.length === 0) return;
			const locale = graphRegionLocale();
			const targetLang = effectiveGraphLanguage(locale);
			const graph = { ...rawGraph, nodes: localizeNodesForLanguage(rawGraph.nodes, targetLang) };
			const view = deriveView(graph);
			const { organization, sessions, fileSources, fileSourceNames } = readSourceContext(graph.nodes);
			const cachedLabels = stores.graphStore.readRegionLabels(locale) ?? undefined;
			const input: BuildGraphRegionsInput = {
				propositions: graph.nodes,
				chains: graph.chains,
				logicalEdges: view.logicalEdges,
				sessions,
				fileSources,
				fileSourceNames,
				organization,
				cachedLabels,
			};
			const regions = partitionFor(input, locale);
			if (needsModelNaming(regions)) {
				scheduleBackgroundRegionNaming(input, regions, locale);
			}
		} catch (err) {
			console.warn("[graph-regions] scheduled naming check failed:", err instanceof Error ? err.message : String(err));
		}
	}, 1_500);
	state.checkTimer.unref?.();
}

function ensureRegionNamingEventHooks(): void {
	if (process.env.NODE_ENV === "test") return;
	const state = namingRuntimeState();
	if (state.eventsWired) return;
	state.eventsWired = true;
	subscribe((event) => {
		if (event.type === "activity-changed" || event.type === "sources-changed" || event.type === "graph-changed") {
			scheduleRegionNamingCheck();
		}
	});
}

function sampleRegionPropositions(
	memberIds: readonly string[],
	propById: ReadonlyMap<string, GraphNode>,
	logicalEdges: readonly GraphEdge[],
	totalDeg: ReadonlyMap<string, number>,
	limit: number,
): Array<{ name: string; statement: string }> {
	const propIds = memberIds.filter((id) => !id.startsWith("arg_") && propById.has(id));
	const memberSet = new Set(propIds);
	const internalDeg = new Map<string, number>();
	for (const e of logicalEdges) {
		if (memberSet.has(e.from) && memberSet.has(e.to)) {
			internalDeg.set(e.from, (internalDeg.get(e.from) ?? 0) + 1);
			internalDeg.set(e.to, (internalDeg.get(e.to) ?? 0) + 1);
		}
	}
	return propIds
		.sort((a, b) =>
			(internalDeg.get(b) ?? 0) - (internalDeg.get(a) ?? 0)
			|| (totalDeg.get(b) ?? 0) - (totalDeg.get(a) ?? 0)
			|| (a < b ? -1 : 1),
		)
		.slice(0, limit)
		.map((id) => {
			const node = propById.get(id)!;
			return {
				name: node.name,
				statement: node.statement.length > 90 ? `${node.statement.slice(0, 90)}…` : node.statement,
			};
		});
}

/** Use the configured model to name EVERY continent (except explicit user folders) and EVERY plate
 *  from its propositions, persisting results in graph/regions.json so unchanged regions are never re-billed. */
export async function nameGraphRegionsNow(
	signal: AbortSignal,
	zh = graphRegionLocale() === "zh-CN",
	complete?: RegionCompletionFn,
	options?: { force?: boolean },
): Promise<GraphRegionsPayload> {
	const rawGraph = getGraph(stores.graphStore);
	const locale = zh ? "zh-CN" : "en";
	const targetLang = effectiveGraphLanguage(locale);
	const graph = { ...rawGraph, nodes: localizeNodesForLanguage(rawGraph.nodes, targetLang) };
	const view = deriveView(graph);
	const { organization, sessions, fileSources, fileSourceNames } = readSourceContext(graph.nodes);
	const input: BuildGraphRegionsInput = {
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges: view.logicalEdges,
		sessions,
		fileSources,
		fileSourceNames,
		organization,
		cachedLabels: stores.graphStore.readRegionLabels(locale) ?? undefined,
	};
	return nameRegions(input, partitionFor(input, locale), signal, locale, complete, options?.force);
}

async function nameRegions(
	input: BuildGraphRegionsInput,
	regions: GraphRegionsPayload,
	signal: AbortSignal,
	locale: RegionLocale,
	complete: RegionCompletionFn = (sys, user, sig) => regionModelCompletion(sys, user, sig, "fast"),
	force = false,
): Promise<GraphRegionsPayload> {
	const { propositions, logicalEdges, cachedLabels } = input;
	const targetContinents = force
		? regions.continents.filter((c) => c.namedBy !== "folder")
		: regions.continents.filter((c) => c.namedBy !== "model" && c.namedBy !== "folder");
	const targetPlates = force
		? regions.plates
		: regions.plates.filter((p) => p.namedBy !== "model");
	if (targetContinents.length === 0 && targetPlates.length === 0) return regions;

	const propById = new Map(propositions.map((n) => [n.id, n]));
	const deg = degreeByNode(logicalEdges);
	const sourceLabelById = new Map(regions.sources.map((s) => [s.id, s.label]));

	const zh = locale === "zh-CN";
	const lang = zh ? "Simplified Chinese" : "English";
	const systemPrompt = zh
		? `你为个人知识图谱的每一个「学科大陆」和「主题板块」起简短可读的简体中文名称（完全根据所给知识点内容归纳）。\n` +
			`硬性规则：\n` +
			`1. 每个学科大陆名：2–6 个汉字，像大学课程或学科名，能概括该大陆下全部主题。\n` +
			`2. 每个主题板块名：2–8 个汉字，像教材章节名，能准确概括该板块的核心主题，且同一大陆下的相邻板块名称必须彼此清晰区分、不重复。\n` +
			`3. 严禁用「·」「/」「|」「-」拼接生硬词对，严禁出现文件扩展名、版本号或内部编号，尽量全部用自然可读的简体中文术语（仅在通用学科缩写如 NMR 极有必要时可带入且总字数仍须 2–8 字）。\n` +
			`4. 输入中的每一个 continent id 和每一个 plate id 都必须在输出 JSON 中给出对应名称，一个都不能漏。\n` +
			`只返回合法 JSON 对象，不要任何解释或代码块以外文字：{"continents": {"<id>": "<名称>"}, "plates": {"<id>": "<名称>"}}。`
		: `You name EVERY continent and EVERY plate of a personal knowledge graph purely from its propositions. ` +
			`Write concise, natural, textbook-style names in ${lang}: ` +
			`2-4 words for each broad discipline continent, and 2-5 words for each specific topic plate so sibling plates inside the same continent are clearly distinguishable. ` +
			`Never join keyword pairs with "·", "/", "|", or "-", and never include file extensions, version numbers, or internal IDs. ` +
			`Every requested continent id and plate id MUST be present in the output. ` +
			`Return ONLY a JSON object: {"continents": {"<id>": "<name>"}, "plates": {"<id>": "<name>"}}.`;

	const nextCache: RegionLabelCache = {
		version: regions.version,
		fingerprint: regions.fingerprint,
		continents: { ...cachedLabels?.continents },
		plates: { ...cachedLabels?.plates },
	};

	const runNamingPass = async (
		continentsToName: typeof targetContinents,
		platesToName: typeof targetPlates,
	) => {
		const payload = {
			continents: continentsToName.map((c) => ({
				id: c.id,
				propositionCount: c.members.filter((id) => !id.startsWith("arg_")).length,
				plateCount: c.plateIds.length,
				sourceHints: c.sourceIds.map((sid) => sourceLabelById.get(sid)).filter(Boolean),
				samplePropositions: sampleRegionPropositions(c.members, propById, logicalEdges, deg, 16),
			})),
			plates: platesToName.map((p) => ({
				id: p.id,
				continentId: p.continentId,
				propositionCount: p.members.filter((id) => !id.startsWith("arg_")).length,
				sourceHint: sourceLabelById.get(p.sourceId) ?? undefined,
				samplePropositions: sampleRegionPropositions(p.members, propById, logicalEdges, deg, 14),
			})),
		};
		const raw = await complete(systemPrompt, JSON.stringify(payload), signal);
		const parsed = regionNameResponseSchema.parse(JSON.parse(extractJsonText(raw)));
		for (const c of continentsToName) {
			const clean = sanitizeRegionLabel(parsed.continents[c.id] ?? "");
			if (clean) {
				nextCache.continents[c.id] = {
					label: clean,
					namedBy: "model",
					sourceIds: c.sourceIds,
					members: c.members.filter((id) => !id.startsWith("arg_")),
				};
			}
		}
		for (const p of platesToName) {
			const clean = sanitizeRegionLabel(parsed.plates[p.id] ?? "");
			if (clean) {
				nextCache.plates[p.id] = {
					label: clean,
					namedBy: "model",
					members: p.members.filter((id) => !id.startsWith("arg_")),
				};
			}
		}
	};

	await runNamingPass(targetContinents, targetPlates);

	const missingContinents = targetContinents.filter(
		(c) => !sanitizeRegionLabel(nextCache.continents[c.id]?.label ?? "") || nextCache.continents[c.id]?.namedBy !== "model",
	);
	const missingPlates = targetPlates.filter(
		(p) => !sanitizeRegionLabel(nextCache.plates[p.id]?.label ?? "") || nextCache.plates[p.id]?.namedBy !== "model",
	);

	stores.graphStore.writeRegionLabels(nextCache, locale);
	if (missingContinents.length === 0 && missingPlates.length === 0) {
		namingRuntimeState().lastAttempt.delete(`${locale}:${regions.fingerprint}`);
	} else {
		console.warn(
			"[graph-regions] some regions still lack model labels (keeping cooldown; retry on demand):",
			{ continents: missingContinents.map((c) => c.id), plates: missingPlates.map((p) => p.id) },
		);
	}
	emit("record-changed", { chatId: "graph" });
	return partitionFor({ ...input, cachedLabels: nextCache }, locale);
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
	title: z.string().trim().min(1),
	mapping: z.string().trim().min(1),
	evidence: z.string().trim().min(1),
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
	const zh = options?.zh ?? (graphRegionLocale() === "zh-CN");
	const save = options?.save ?? false;
	const complete: RegionCompletionFn =
		options?.complete ?? ((sys, user, sig) => regionModelCompletion(sys, user, sig, "reasoning"));

	const rawGraph = getGraph(stores.graphStore);
	const targetLang = effectiveGraphLanguage(zh ? "zh-CN" : "en");
	const graph = { ...rawGraph, nodes: localizeNodesForLanguage(rawGraph.nodes, targetLang) };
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
		cachedLabels: stores.graphStore.readRegionLabels(zh ? "zh-CN" : "en") ?? undefined,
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
	const items = z.array(z.unknown()).parse(JSON.parse(extractJsonText(raw)));
	const now = new Date().toISOString();
	const candidates = items.flatMap((item): GraphAnalogyBridge[] => {
		const parsed = analogyCandidateSchema.safeParse(item);
		if (!parsed.success) return [];
		const { from, to } = parsed.data;
		const fromContinentId = contOf.get(from)?.id;
		const toContinentId = contOf.get(to)?.id;
		if (!propById.has(from) || !propById.has(to) || !fromContinentId || !toContinentId || fromContinentId === toContinentId) return [];
		return [{
			...parsed.data, fromContinentId, toContinentId,
			id: `br_${randomUUID().slice(0, 12)}`, source: "model", createdAt: now,
		}];
	});
	if (items.length && !candidates.length) {
		throw new Error(zh ? "模型返回的类比桥没有可用的跨大陆端点、说明和证据。" : "The model returned no usable cross-continent endpoints, mappings and evidence.");
	}

	// Re-read after model completion so edits made while it ran survive unchanged.
	const current = stores.graphStore.readAnalogies();
	const trash = stores.graphStore.readAnalogyTrash();
	const pairOf = ({ from, to }: GraphAnalogyBridge) => from < to ? `${from}\0${to}` : `${to}\0${from}`;
	const seen = new Set([...current, ...trash].map(pairOf));
	const liveIds = new Set(getGraph(stores.graphStore).nodes.map((node) => node.id));
	const bridges = candidates.filter((bridge) => {
		const key = pairOf(bridge);
		if (seen.has(key) || !liveIds.has(bridge.from) || !liveIds.has(bridge.to)) return false;
		seen.add(key);
		return true;
	});
	if (!save || !bridges.length) return { bridges, saved: false };
	stores.graphStore.writeAnalogies([...current, ...bridges], trash);
	emit("record-changed", { chatId: "graph" });
	return { bridges, saved: true };
}

export function addAnalogyBridge(input: {
	from: string;
	to: string;
	title: string;
	mapping: string;
	evidence: string;
	source?: GraphAnalogyBridge["source"];
}): GraphAnalogyBridge {
	const liveIds = new Set(getGraph(stores.graphStore).nodes.map((node) => node.id));
	if (!liveIds.has(input.from) || !liveIds.has(input.to) || input.from === input.to) {
		throw new Error("类比桥两端必须指向两个不同的现有知识点");
	}
	const bridge: GraphAnalogyBridge = {
		id: `br_${randomUUID().slice(0, 12)}`,
		from: input.from,
		to: input.to,
		title: input.title,
		mapping: input.mapping,
		evidence: input.evidence,
		source: input.source ?? "user",
		createdAt: new Date().toISOString(),
	};
	stores.graphStore.writeAnalogies([bridge, ...stores.graphStore.readAnalogies()]);
	emit("record-changed", { chatId: "graph" });
	return bridge;
}

export function listTrashedAnalogies() {
	return stores.graphStore.readAnalogyTrash();
}

export function deleteAnalogyBridge(id: string): boolean {
	const existing = stores.graphStore.readAnalogies();
	const bridge = existing.find((item) => item.id === id);
	if (!bridge) return false;
	stores.graphStore.writeAnalogies(existing.filter((item) => item.id !== id), [
		{ ...bridge, trashedAt: new Date().toISOString() }, ...listTrashedAnalogies(),
	]);
	emit("record-changed", { chatId: "graph" });
	return true;
}

export function restoreAnalogyBridge(id: string): GraphAnalogyBridge | undefined {
	const trash = listTrashedAnalogies();
	const entry = trash.find((item) => item.id === id);
	if (!entry) return undefined;
	const { trashedAt, ...bridge } = entry;
	stores.graphStore.writeAnalogies([bridge, ...stores.graphStore.readAnalogies()], trash.filter((item) => item.id !== id));
	emit("record-changed", { chatId: "graph" });
	return bridge;
}
