import { createProvider, type Api, type Model, type SimpleStreamOptions, type StreamFunction, type ThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "../../core/thinking-levels.ts";
import { ANTIGRAVITY_PROVIDER } from "../../core/contracts/antigravity.ts";

const STANDARD = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } as const;
const EXTENDED = { ...STANDARD, xhigh: "xhigh" } as const;

const BASE = {
	api: "antigravity-cli",
	provider: ANTIGRAVITY_PROVIDER,
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	// Default 1M context window and 64k max output for Antigravity CLI models; users can override per model in Settings -> Model Services.
	contextWindow: 1_000_000,
	maxTokens: 65_536,
} satisfies Omit<Model<Api>, "id" | "name" | "reasoning">;

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/i;

/** Known capability hints for common Antigravity models; unknown/dynamic IDs
 *  are still accepted and resolved cleanly rather than rejected. */
export const ANTIGRAVITY_MODELS: readonly Model<Api>[] = [
	{ ...BASE, id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, thinkingLevelMap: EXTENDED },
	{ ...BASE, id: "gemini-4-carbon", name: "Gemini 4 Carbon", reasoning: true, thinkingLevelMap: STANDARD },
	{ ...BASE, id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true, thinkingLevelMap: EXTENDED },
	{ ...BASE, id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", reasoning: false },
	{ ...BASE, id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", reasoning: false },
	{ ...BASE, id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", reasoning: false },
	{ ...BASE, id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, maxTokens: 128_000, thinkingLevelMap: STANDARD },
	{ ...BASE, id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, maxTokens: 128_000, thinkingLevelMap: STANDARD },
];

const DYNAMIC_KEY = Symbol.for("lh.antigravity.dynamic-models");
const dynamicGlobal = globalThis as typeof globalThis & { [DYNAMIC_KEY]?: Model<Api>[] };

export function buildAntigravityModel(
	id: string,
	name?: string,
	options?: { reasoning?: boolean; extendedThinking?: boolean },
): Model<Api> {
	const existing = ANTIGRAVITY_MODELS.find((m) => m.id === id);
	if (existing && options === undefined) {
		return name && name !== existing.name ? { ...existing, name } : existing;
	}
	const reasoning = options?.reasoning ?? !/orchestrator/i.test(id);
	const thinkingLevelMap = reasoning ? (options?.extendedThinking ? EXTENDED : STANDARD) : undefined;
	return {
		...BASE,
		id,
		name: name || id,
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
	};
}

/** Merge dynamically discovered Antigravity CLI models (`agy models`) into the
 *  runtime list so newly added models work without editing source code. */
export function setAntigravityDynamicModels(models: readonly { id: string; label?: string; reasoning?: boolean; extendedThinking?: boolean }[]): void {
	const seen = new Set<string>();
	const next: Model<Api>[] = [];
	for (const entry of models) {
		const id = entry.id.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		next.push(buildAntigravityModel(id, entry.label, entry.reasoning !== undefined || entry.extendedThinking !== undefined
			? { reasoning: entry.reasoning, extendedThinking: entry.extendedThinking }
			: undefined));
	}
	dynamicGlobal[DYNAMIC_KEY] = next;
}

export function getAntigravityModels(): readonly Model<Api>[] {
	const dynamic = dynamicGlobal[DYNAMIC_KEY];
	if (!dynamic?.length) return ANTIGRAVITY_MODELS;
	const merged = new Map<string, Model<Api>>();
	for (const model of ANTIGRAVITY_MODELS) merged.set(model.id, model);
	for (const model of dynamic) merged.set(model.id, model);
	return [...merged.values()];
}

export function resolveAntigravityModel(id: string): Model<Api> {
	return getAntigravityModels().find((model) => model.id === id) ?? buildAntigravityModel(id);
}

export function antigravityModelArg(id: string, preferred?: ThinkingLevel): string {
	if (EFFORT_SUFFIX_RE.test(id)) return id;
	const known = getAntigravityModels().find((model) => model.id === id);
	if (known) {
		if (!known.reasoning) return id;
		const effort = clampThinkingLevel(known, preferred ?? "medium");
		return `${id}-${effort}`;
	}
	// Unknown/dynamic model ID: pass through as-is when no thinking preference
	// is specified; when a thinking preference is given on a non-orchestrator
	// model, clamp to standard effort levels.
	if (!preferred) return id;
	const dynamicModel = buildAntigravityModel(id);
	if (!dynamicModel.reasoning) return id;
	const effort = clampThinkingLevel(dynamicModel, preferred);
	return `${id}-${effort}`;
}

export function createAntigravityProvider(stream: StreamFunction<Api, SimpleStreamOptions>) {
	const base = createProvider({
		id: ANTIGRAVITY_PROVIDER,
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_MODELS,
		api: { stream, streamSimple: stream },
	});
	return {
		...base,
		getModels: () => [...getAntigravityModels()],
		getAllModels: () => [...getAntigravityModels()],
	};
}
