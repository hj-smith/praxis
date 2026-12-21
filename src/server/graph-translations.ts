import { normalizeContext } from "@earendil-works/pi-ai";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { z } from "zod";
import { piEngineForSpec, type ResolvedModelSpec } from "../agent/models.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import type { GraphNode } from "../core/contracts.ts";
import { emit } from "../core/events.ts";
import { getGraph } from "../core/graph.ts";
import {
	hasHanCharacters,
	localizeGraphNode,
	localizeGraphNodes,
	nameNeedsZhTranslation,
	nodeNeedsTranslation,
	nodeSourceHash,
	statementNeedsZhTranslation,
	type GraphNodeTranslation,
	type TargetTranslationLanguage,
} from "../core/graph-translations.ts";
import { readModelServices } from "../core/model-services.ts";
import type { ResolvedGraphLanguage, UserSettings } from "../core/settings.ts";
import { resolveGraphLanguage, resolveSlot } from "../core/settings-resolution.ts";
import { mergeLanguageTranslations, readLanguageTranslations } from "../store/graph-translations.ts";
import { isRuntimeProviderConfigured, resolveAuxiliaryModelCandidates } from "./dynamic-models.ts";
import { stores } from "./stores.ts";

export type GraphTranslationCompletionFn = (
	systemPrompt: string,
	content: string,
	signal: AbortSignal,
) => Promise<string>;

export interface GraphTranslationStatus {
	targetLang: ResolvedGraphLanguage;
	total: number;
	needsTranslation: number;
	translated: number;
	pending: number;
	running: boolean;
}

export interface GraphTranslationRunResult {
	targetLang: TargetTranslationLanguage;
	attempted: number;
	translated: number;
	failedBatches: number;
	pendingRemaining: number;
}

interface TranslationRuntimeState {
	inFlight: Map<TargetTranslationLanguage, Promise<GraphTranslationRunResult>>;
	lastAttempt: Map<TargetTranslationLanguage, number>;
}

const RUNTIME_STATE_KEY = Symbol.for("lh.graph-translations-runtime");
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_COOLDOWN_MS = 30_000;

function runtimeState(): TranslationRuntimeState {
	const g = globalThis as typeof globalThis & { [RUNTIME_STATE_KEY]?: TranslationRuntimeState };
	return (g[RUNTIME_STATE_KEY] ??= {
		inFlight: new Map(),
		lastAttempt: new Map(),
	});
}

export function resetGraphTranslationRuntimeForTests(): void {
	const state = runtimeState();
	state.inFlight.clear();
	state.lastAttempt.clear();
}

export function effectiveGraphLanguage(
	requestLocale?: string | null,
	acceptLanguage?: string | null,
): ResolvedGraphLanguage {
	const record = stores.settingsStore.readSettings();
	return resolveGraphLanguage(
		record?.graph?.propositionLanguage,
		record?.appearance?.language,
		requestLocale ?? acceptLanguage,
	);
}

export function localizeNodeForLanguage(node: GraphNode, targetLang: ResolvedGraphLanguage): GraphNode {
	if (targetLang === "source") return node;
	return localizeGraphNode(node, readLanguageTranslations(targetLang), targetLang);
}

export function localizeNodesForLanguage(nodes: readonly GraphNode[], targetLang: ResolvedGraphLanguage): GraphNode[] {
	if (targetLang === "source") return [...nodes];
	return localizeGraphNodes(nodes, readLanguageTranslations(targetLang), targetLang);
}

export function pendingTranslationNodes(
	nodes: readonly GraphNode[],
	targetLang: ResolvedGraphLanguage,
): GraphNode[] {
	if (targetLang === "source") return [];
	const cached = readLanguageTranslations(targetLang);
	return nodes.filter((node) => {
		if (!nodeNeedsTranslation(node, targetLang)) return false;
		const hit = cached[node.id];
		return !hit || hit.sourceHash !== nodeSourceHash(node);
	});
}

export function graphTranslationStatus(targetLang: ResolvedGraphLanguage = effectiveGraphLanguage()): GraphTranslationStatus {
	const { nodes } = getGraph(stores.graphStore);
	if (targetLang === "source") {
		return {
			targetLang,
			total: nodes.length,
			needsTranslation: 0,
			translated: 0,
			pending: 0,
			running: false,
		};
	}
	const cached = readLanguageTranslations(targetLang);
	let needsTranslation = 0;
	let translated = 0;
	for (const node of nodes) {
		if (!nodeNeedsTranslation(node, targetLang)) continue;
		needsTranslation++;
		const hit = cached[node.id];
		if (hit && hit.sourceHash === nodeSourceHash(node)) translated++;
	}
	return {
		targetLang,
		total: nodes.length,
		needsTranslation,
		translated,
		pending: needsTranslation - translated,
		running: runtimeState().inFlight.has(targetLang),
	};
}

/**
 * Build candidate lightweight models for background graph translation.
 * Prefers user-configured cheap slot, then translation/auxiliary defaults
 * and discoverable lightweight models (including Antigravity CLI such as
 * gemini-helium, OpenAI, and Claude channels), falling back to strong slot.
 */
export function resolveTranslationModelCandidates(settings: UserSettings | null = stores.settingsStore.readSettings()): ResolvedModelSpec[] {
	const services = readModelServices(settings);
	const out: ResolvedModelSpec[] = [];
	const seen = new Set<string>();
	const push = (spec: ResolvedModelSpec | null | undefined) => {
		if (!spec?.provider || !spec?.id) return;
		if (!isRuntimeProviderConfigured(spec.provider, services)) return;
		const key = `${spec.provider}:${spec.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ ...spec, thinkingLevel: spec.thinkingLevel ?? "minimal" });
	};

	push(resolveSlot(settings?.models?.cheap));
	push(services.defaults.translation);
	push(services.defaults.auxiliary);
	for (const candidate of resolveAuxiliaryModelCandidates({
		purpose: "translation",
		defaultThinkingLevel: "minimal",
		includeCli: true,
		settings,
	})) {
		push(candidate);
	}
	push(resolveSlot(settings?.models?.strong));
	return out;
}

async function translationModelCompletion(
	systemPrompt: string,
	content: string,
	signal: AbortSignal,
): Promise<string> {
	const candidates = resolveTranslationModelCandidates();
	if (candidates.length === 0) throw new Error("graph_translation_model_unconfigured");

	let lastError: unknown;
	for (const slot of candidates) {
		signal.throwIfAborted();
		const timeoutMs = slot.provider === ANTIGRAVITY_PROVIDER ? 90_000 : 45_000;
		const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		try {
			const engine = piEngineForSpec(slot, false);
			const response = await engine.streamFn(
				engine.model,
				normalizeContext({
					systemPrompt,
					messages: [{ role: "user", content, timestamp: Date.now() }],
				}),
				{
					signal: attemptSignal,
					maxTokens: 8192,
					...(slot.provider === ANTIGRAVITY_PROVIDER ? { metadata: { praxisPredictPrep: true } } : {}),
				},
			).result();
			if (response.stopReason !== "stop") {
				throw new Error(response.errorMessage ?? `graph_translation_model_failed:${response.stopReason}`);
			}
			const text = response.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("")
				.trim();
			if (!text) throw new Error("graph_translation_model_empty");
			return text;
		} catch (error) {
			signal.throwIfAborted();
			lastError = error;
		}
	}
	throw lastError;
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

const translatedItemSchema = z.object({
	id: z.string().min(1),
	name: z.string().trim().min(1),
	statement: z.string().trim().min(1),
});

function parseTranslationBatchResponse(raw: string): Array<z.infer<typeof translatedItemSchema>> {
	const parsed: unknown = JSON.parse(extractJsonText(raw));
	const list = Array.isArray(parsed)
		? parsed
		: (parsed && typeof parsed === "object" && Array.isArray((parsed as { translations?: unknown }).translations))
			? (parsed as { translations: unknown[] }).translations
			: null;
	if (!list) throw new Error("graph_translation_invalid_json_shape");
	const out: Array<z.infer<typeof translatedItemSchema>> = [];
	for (const item of list) {
		const verdict = translatedItemSchema.safeParse(item);
		if (verdict.success) out.push(verdict.data);
	}
	return out;
}

function buildTranslationPrompt(targetLang: TargetTranslationLanguage): string {
	if (targetLang === "zh-CN") {
		return [
			"你是科学知识图谱术语翻译器。将输入的知识节点列表翻译为自然、准确的简体中文。",
			"硬性要求：",
			"1. 节点的 name（简短标题）和 statement（完整科学陈述）都必须翻译为通顺准确的简体中文。",
			"2. 保留专业缩写、化学式、数学符号、模型名与人名原文（例如 VTNA、Co-salen、GIAO、NMR、TsOH、DFT、pH、LaTeX 公式），不要生硬音译或破坏公式。",
			"3. 严格保持每条记录的 id 不变，不要漏项，不要合并或新增节点。",
			'4. 只输出合法 JSON 数组，不要输出任何解释或额外文本：[{"id":"...","name":"...","statement":"..."}]。',
		].join("\n");
	}
	return [
		"You translate knowledge graph proposition nodes into natural, accurate English.",
		"Rules:",
		"1. Translate both name (concise title) and statement (complete scientific claim) into clear English.",
		"2. Preserve domain abbreviations, chemical formulas, mathematical symbols, LaTeX formulas, model names, and proper personal names verbatim (e.g., VTNA, Co-salen, GIAO, NMR, TsOH, DFT, pH).",
		"3. Keep every id unchanged; do not drop, merge, or invent nodes.",
		'4. Return ONLY a valid JSON array with no extra text: [{"id":"...","name":"...","statement":"..."}].',
	].join("\n");
}

function isValidTranslatedItem(
	node: GraphNode,
	item: { name: string; statement: string },
	targetLang: TargetTranslationLanguage,
): boolean {
	const name = item.name.trim();
	const statement = item.statement.trim();
	if (!name || !statement) return false;
	if (targetLang === "zh-CN") {
		if (nameNeedsZhTranslation(node.name) && !hasHanCharacters(name)) return false;
		if (statementNeedsZhTranslation(node.statement) && !hasHanCharacters(statement)) return false;
		return hasHanCharacters(name) || hasHanCharacters(statement);
	}
	// Target English: translated output must not still contain Chinese characters.
	return !hasHanCharacters(name) && !hasHanCharacters(statement);
}

/**
 * Translate pending foreign-language nodes in batches (default 25/batch).
 * Single-flight per target language; commits atomically after every batch
 * and emits "graph-changed" so open UI views refresh live.
 */
export function translatePendingGraphNodes(
	targetLang: TargetTranslationLanguage,
	options?: {
		batchSize?: number;
		complete?: GraphTranslationCompletionFn;
		signal?: AbortSignal;
		cooldownMs?: number;
		force?: boolean;
	},
): Promise<GraphTranslationRunResult> {
	const state = runtimeState();
	const existing = state.inFlight.get(targetLang);
	if (existing) return existing;

	const batchSize = Math.max(1, options?.batchSize ?? DEFAULT_BATCH_SIZE);
	const cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
	const complete = options?.complete ?? translationModelCompletion;

	const run = (async (): Promise<GraphTranslationRunResult> => {
		const { nodes } = getGraph(stores.graphStore);
		const pending = pendingTranslationNodes(nodes, targetLang);
		if (pending.length === 0) {
			return { targetLang, attempted: 0, translated: 0, failedBatches: 0, pendingRemaining: 0 };
		}

		state.lastAttempt.set(targetLang, Date.now());
		const systemPrompt = buildTranslationPrompt(targetLang);
		let translated = 0;
		let failedBatches = 0;
		let consecutiveFailures = 0;

		for (let i = 0; i < pending.length; i += batchSize) {
			options?.signal?.throwIfAborted();
			const batch = pending.slice(i, i + batchSize);
			const byId = new Map(batch.map((node) => [node.id, node]));
			const payload = batch.map((node) => ({ id: node.id, name: node.name, statement: node.statement }));
			try {
				const signal = options?.signal ?? AbortSignal.timeout(120_000);
				const raw = await complete(systemPrompt, JSON.stringify(payload), signal);
				const parsed = parseTranslationBatchResponse(raw);
				const now = new Date().toISOString();
				const updates: Record<string, GraphNodeTranslation> = {};
				for (const item of parsed) {
					const orig = byId.get(item.id);
					if (!orig) continue;
					if (!isValidTranslatedItem(orig, item, targetLang)) continue;
					updates[orig.id] = {
						name: item.name.trim(),
						statement: item.statement.trim(),
						sourceHash: nodeSourceHash(orig),
						updatedAt: now,
					};
				}
				const count = Object.keys(updates).length;
				if (count > 0) {
					mergeLanguageTranslations(targetLang, updates);
					emit("graph-changed", {});
					translated += count;
					consecutiveFailures = 0;
				} else {
					failedBatches++;
					consecutiveFailures++;
				}
			} catch (error) {
				if (options?.signal?.aborted) throw error;
				failedBatches++;
				consecutiveFailures++;
				console.warn(
					`[graph-translations] batch ${Math.floor(i / batchSize) + 1} (${targetLang}) failed:`,
					error instanceof Error ? error.message : String(error),
				);
				if (consecutiveFailures >= 2) break;
			}
		}

		const remaining = pendingTranslationNodes(getGraph(stores.graphStore).nodes, targetLang).length;
		if (remaining === 0 && failedBatches === 0) {
			state.lastAttempt.delete(targetLang);
		} else if (cooldownMs > 0) {
			state.lastAttempt.set(targetLang, Date.now());
		}

		return {
			targetLang,
			attempted: pending.length,
			translated,
			failedBatches,
			pendingRemaining: remaining,
		};
	})();

	state.inFlight.set(targetLang, run);
	void run.finally(() => {
		if (state.inFlight.get(targetLang) === run) state.inFlight.delete(targetLang);
	});
	return run;
}

/**
 * Non-blocking trigger for background graph translation with single-flight dedupe
 * and short cooldown to prevent failure retry loops on repeated /api/graph reads.
 */
export function scheduleGraphTranslation(
	targetLang: ResolvedGraphLanguage,
	options?: {
		force?: boolean;
		cooldownMs?: number;
		batchSize?: number;
		complete?: GraphTranslationCompletionFn;
		allowInTest?: boolean;
	},
): boolean {
	if (targetLang === "source") return false;
	if (process.env.NODE_ENV === "test" && !options?.complete && !options?.allowInTest) return false;

	const state = runtimeState();
	if (state.inFlight.has(targetLang)) return true;

	const cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
	if (!options?.force) {
		const last = state.lastAttempt.get(targetLang) ?? 0;
		if (Date.now() - last < cooldownMs) return false;
	}

	const { nodes } = getGraph(stores.graphStore);
	if (pendingTranslationNodes(nodes, targetLang).length === 0) return false;

	state.lastAttempt.set(targetLang, Date.now());
	void yieldTurn()
		.then(() =>
			translatePendingGraphNodes(targetLang, {
				batchSize: options?.batchSize,
				complete: options?.complete,
				cooldownMs,
				force: options?.force,
			}),
		)
		.catch((error) => {
			console.warn(
				`[graph-translations] background run (${targetLang}) failed:`,
				error instanceof Error ? error.message : String(error),
			);
		});
	return true;
}
