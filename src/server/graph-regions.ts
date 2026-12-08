import { normalizeContext } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { piEngineForSpec, piModels, type ResolvedModelSpec } from "../agent/models.ts";
import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import type { GraphAnalogyBridge, GraphChain, GraphEdge, GraphNode, GraphRegionsPayload } from "../core/contracts.ts";
import { emit, subscribe } from "../core/events.ts";
import { deriveView, getGraph } from "../core/graph.ts";
import { findStructuralIsomorphisms } from "../core/graph-isomorphism.ts";
import {
	buildGraphRegions,
	continentByNodeId,
	filterValidAnalogies,
	sanitizeRegionLabel,
	type RegionLabelCache,
} from "../core/graph-regions.ts";
import { isTextChatModel, lightweightTextRank } from "../core/model-discovery.ts";
import { discoverableRuntimeModels, resolveEquivalentSpecs } from "./dynamic-models.ts";
import { currentServicePolicy, desktopAuxiliaryModel, purposeDefault } from "./model-service-runtime.ts";
import { sourceDisplayNames } from "./source-name.ts";
import { effectiveSettings, stores } from "./stores.ts";

export type RegionCompletionFn = (systemPrompt: string, content: string, signal: AbortSignal) => Promise<string>;

interface RegionNamingRuntimeState {
	inFlightFingerprint: string | null;
	lastAttempt: Map<string, number>;
	unhealthyModels: Map<string, number>;
	eventsWired: boolean;
	checkTimer?: ReturnType<typeof setTimeout>;
}

const REGION_NAMING_GLOBAL_KEY = Symbol.for("lh.graph-region-naming-state");
const NAMING_FAILURE_COOLDOWN_MS = 60_000;
const UNHEALTHY_MODEL_COOLDOWN_MS = 10 * 60_000;

function namingRuntimeState(): RegionNamingRuntimeState {
	const g = globalThis as typeof globalThis & { [REGION_NAMING_GLOBAL_KEY]?: RegionNamingRuntimeState };
	return (g[REGION_NAMING_GLOBAL_KEY] ??= {
		inFlightFingerprint: null,
		lastAttempt: new Map(),
		unhealthyModels: new Map(),
		eventsWired: false,
	});
}

function modelRouteKey(spec: Pick<ResolvedModelSpec, "provider" | "id">): string {
	return `${spec.provider}:${spec.id}`;
}

function isRouteUnhealthy(spec: Pick<ResolvedModelSpec, "provider" | "id">, now = Date.now()): boolean {
	const until = namingRuntimeState().unhealthyModels.get(modelRouteKey(spec));
	if (until === undefined) return false;
	if (now >= until) {
		namingRuntimeState().unhealthyModels.delete(modelRouteKey(spec));
		return false;
	}
	return true;
}

function markRouteUnhealthy(spec: Pick<ResolvedModelSpec, "provider" | "id">): void {
	namingRuntimeState().unhealthyModels.set(modelRouteKey(spec), Date.now() + UNHEALTHY_MODEL_COOLDOWN_MS);
}

function isUsableRegionTextModel(provider: string, id: string): boolean {
	if (!provider || !id) return false;
	if (!isTextChatModel({ id })) return false;
	const policy = currentServicePolicy(provider, id);
	if (policy.available === false) return false;
	return true;
}

/** Build an ordered, deduplicated list of candidate models from user settings and registered services.
 *  Never depends on a single hardcoded route so quota/429 failures transparently fail over,
 *  including across equivalent channel spellings (e.g. `channel-a/x` ↔ `channel-b/x`). */
export function resolveRegionModelCandidates(tier: "fast" | "reasoning"): ResolvedModelSpec[] {
	const settings = effectiveSettings();
	const rawSettings = stores.settingsStore.readSettings();
	const models = settings.models;
	const registry = piModels();
	const runtimePool = discoverableRuntimeModels({ includeCli: false, settings: rawSettings }).filter((m) => isTextChatModel(m));
	const out: ResolvedModelSpec[] = [];
	const seen = new Set<string>();

	const pushOne = (spec: ResolvedModelSpec | null | undefined) => {
		if (!spec?.provider || !spec?.id) return;
		if (!isUsableRegionTextModel(spec.provider, spec.id)) return;
		if (!registry.getProvider(spec.provider)) return;
		if (spec.provider === "custom" && !registry.getModel(spec.provider, spec.id)) return;
		const key = modelRouteKey(spec);
		if (seen.has(key)) return;
		seen.add(key);
		out.push({
			provider: spec.provider,
			id: spec.id,
			thinkingLevel: tier === "fast" ? "minimal" : "low",
		});
	};

	const pushWithEquivalents = (spec: ResolvedModelSpec | null | undefined) => {
		if (!spec?.provider || !spec?.id) return;
		const expanded = resolveEquivalentSpecs(spec, runtimePool, { includePreferredWhenMissing: true });
		for (const candidate of expanded) pushOne(candidate);
	};

	// 1. User's primary non-CLI configured slots & auxiliary slot
	const primarySlots = tier === "fast" ? [models.cheap, models.strong] : [models.strong, models.cheap];
	if (tier === "fast") {
		const auxiliary = purposeDefault("auxiliary");
		if (auxiliary && !isExternalCliProvider(auxiliary.provider)) pushWithEquivalents(auxiliary);
	}
	for (const slot of primarySlots) {
		if (slot && !isExternalCliProvider(slot.provider)) pushWithEquivalents(slot);
	}
	const aux = desktopAuxiliaryModel();
	if (aux && !isExternalCliProvider(aux.provider)) pushWithEquivalents(aux);

	// 2. User's non-CLI purpose defaults (text purposes only)
	const purposes: Array<Parameters<typeof purposeDefault>[0]> =
		tier === "fast"
			? ["auxiliary", "translation", "speechTidy", "language", "teaching"]
			: ["teaching", "language", "auxiliary", "translation", "speechTidy"];
	for (const purpose of purposes) {
		const spec = purposeDefault(purpose);
		if (spec && !isExternalCliProvider(spec.provider)) pushWithEquivalents(spec);
	}

	// 3. Enabled chat models from configured OpenAI/Anthropic services ranked by capability & availability
	const serviceModels = runtimePool
		.filter((m) => m.provider === "custom" || m.provider.startsWith("service-"))
		.map((m) => ({
			provider: m.provider,
			id: m.id,
			rank: lightweightTextRank(m),
		}))
		.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
	let addedFromServices = 0;
	for (const candidate of serviceModels) {
		if (addedFromServices >= 8) break;
		const before = out.length;
		pushOne(candidate);
		if (out.length > before) addedFromServices++;
	}

	// 4. Configured external CLI providers as reliable fallback
	if (rawSettings?.claudeCode?.enabled !== false) {
		const claudeId = tier === "fast" ? "haiku" : "sonnet";
		if (registry.getModel("claude-code", claudeId)) {
			pushOne({ provider: "claude-code", id: claudeId, thinkingLevel: "low" });
		}
	}
	for (const slot of primarySlots) {
		if (slot && isExternalCliProvider(slot.provider)) pushOne(slot);
	}

	// Prioritize healthy routes; if every route is currently in cooldown, still allow trying them.
	const healthy = out.filter((spec) => !isRouteUnhealthy(spec));
	return healthy.length > 0 ? healthy : out;
}

async function regionModelCompletion(
	systemPrompt: string,
	content: string,
	signal: AbortSignal,
	tier: "fast" | "reasoning" = "fast",
): Promise<string> {
	const candidates = resolveRegionModelCandidates(tier);
	if (candidates.length === 0) throw new Error("graph_region_model_unconfigured");

	const errors: string[] = [];
	for (const slot of candidates) {
		signal.throwIfAborted();
		const perAttemptMs = isExternalCliProvider(slot.provider)
			? 35_000
			: tier === "fast"
				? 20_000
				: 35_000;
		const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(perAttemptMs)]);
		try {
			const engine = piEngineForSpec(
				{ ...slot, thinkingLevel: tier === "fast" ? "minimal" : "low" },
				false,
			);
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
		} catch (error) {
			if (signal.aborted) throw error;
			const msg = error instanceof Error ? error.message : String(error);
			errors.push(`${slot.provider}/${slot.id}: ${msg}`);
			markRouteUnhealthy(slot);
			console.warn(`[graph-regions] candidate ${slot.provider}/${slot.id} failed, trying next:`, msg);
		}
	}
	throw new Error(`graph_region_all_models_failed: ${errors.slice(0, 4).join(" | ")}`);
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

export function needsModelNaming(regions: GraphRegionsPayload): boolean {
	return (
		regions.continents.some((c) => c.namedBy !== "model" && c.namedBy !== "folder") ||
		regions.plates.some((p) => p.namedBy !== "model")
	);
}

export function deriveGraphRegions(
	graph: { nodes: GraphNode[]; chains: GraphChain[] },
	logicalEdges: readonly GraphEdge[],
	sessions: Readonly<Record<string, string>>,
	fileSources: Readonly<Record<string, string>>,
	fileSourceNames?: Readonly<Record<string, string>>,
	options?: { triggerBackgroundNaming?: boolean },
): GraphRegionsPayload {
	ensureRegionNamingEventHooks();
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

function scheduleBackgroundRegionNaming(fingerprint: string): void {
	if (process.env.NODE_ENV === "test") return;
	const state = namingRuntimeState();
	if (state.inFlightFingerprint === fingerprint) return;
	const lastAttempt = state.lastAttempt.get(fingerprint) ?? 0;
	if (Date.now() - lastAttempt < NAMING_FAILURE_COOLDOWN_MS) return;
	state.inFlightFingerprint = fingerprint;
	state.lastAttempt.set(fingerprint, Date.now());
	void nameGraphRegionsNow(AbortSignal.timeout(120_000), true)
		.then((updated) => {
			if (!needsModelNaming(updated)) state.lastAttempt.delete(fingerprint);
		})
		.catch((err) => {
			console.warn("[graph-regions] background naming failed:", err instanceof Error ? err.message : String(err));
		})
		.finally(() => {
			if (state.inFlightFingerprint === fingerprint) state.inFlightFingerprint = null;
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
			const graph = getGraph(stores.graphStore);
			if (graph.nodes.length === 0) return;
			const view = deriveView(graph);
			const { organization, sessions, fileSources, fileSourceNames } = readSourceContext(graph.nodes);
			const cachedLabels = stores.graphStore.readRegionLabels?.() ?? undefined;
			const regions = buildGraphRegions({
				propositions: graph.nodes,
				chains: graph.chains,
				logicalEdges: view.logicalEdges,
				sessions,
				fileSources,
				fileSourceNames,
				organization,
				cachedLabels,
			});
			if (needsModelNaming(regions)) {
				scheduleBackgroundRegionNaming(regions.fingerprint);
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
		if (event.type === "activity-changed" || event.type === "sources-changed") {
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
	zh = true,
	complete: RegionCompletionFn = (sys, user, sig) => regionModelCompletion(sys, user, sig, "fast"),
	options?: { force?: boolean },
): Promise<GraphRegionsPayload> {
	const force = options?.force ?? false;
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

	const targetContinents = force
		? regions.continents.filter((c) => c.namedBy !== "folder")
		: regions.continents.filter((c) => c.namedBy !== "model" && c.namedBy !== "folder");
	const targetPlates = force
		? regions.plates
		: regions.plates.filter((p) => p.namedBy !== "model");
	if (targetContinents.length === 0 && targetPlates.length === 0) return regions;

	const propById = new Map(graph.nodes.map((n) => [n.id, n]));
	const deg = degreeByNode(view.logicalEdges);
	const sourceLabelById = new Map(regions.sources.map((s) => [s.id, s.label]));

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
		continents: { ...existingCache.continents },
		plates: { ...existingCache.plates },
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
				samplePropositions: sampleRegionPropositions(c.members, propById, view.logicalEdges, deg, 16),
			})),
			plates: platesToName.map((p) => ({
				id: p.id,
				continentId: p.continentId,
				propositionCount: p.members.filter((id) => !id.startsWith("arg_")).length,
				sourceHint: sourceLabelById.get(p.sourceId) ?? undefined,
				samplePropositions: sampleRegionPropositions(p.members, propById, view.logicalEdges, deg, 14),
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

	// One targeted retry if the model omitted or produced an invalid label for any region
	const missingContinents = targetContinents.filter(
		(c) => !sanitizeRegionLabel(nextCache.continents[c.id]?.label ?? "") || nextCache.continents[c.id]?.namedBy !== "model",
	);
	const missingPlates = targetPlates.filter(
		(p) => !sanitizeRegionLabel(nextCache.plates[p.id]?.label ?? "") || nextCache.plates[p.id]?.namedBy !== "model",
	);
	if ((missingContinents.length > 0 || missingPlates.length > 0) && !signal.aborted) {
		try {
			await runNamingPass(missingContinents, missingPlates);
		} catch (err) {
			console.warn("[graph-regions] missing-region retry pass failed:", err instanceof Error ? err.message : String(err));
		}
	}

	stores.graphStore.writeRegionLabels?.(nextCache);
	namingRuntimeState().lastAttempt.delete(regions.fingerprint);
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
