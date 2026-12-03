import { createProvider, type Api, type Model, type SimpleStreamOptions, type StreamFunction, type ThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "../../core/thinking-levels.ts";
import { ANTIGRAVITY_PROVIDER } from "../../core/contracts/antigravity.ts";

const STANDARD = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null } as const;
const EXTENDED = { ...STANDARD, xhigh: "xhigh" } as const;

const BASE = {
	api: "antigravity-cli",
	provider: ANTIGRAVITY_PROVIDER,
	baseUrl: "",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	// Required for Pi's model shape; the catalog suppresses these placeholders.
	contextWindow: 128_000,
	maxTokens: 8192,
} satisfies Omit<Model<Api>, "id" | "name" | "reasoning">;

export const ANTIGRAVITY_MODELS: readonly Model<Api>[] = [
	{ ...BASE, id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, thinkingLevelMap: EXTENDED },
	{ ...BASE, id: "gemini-4-carbon", name: "Gemini 4 Carbon", reasoning: true, thinkingLevelMap: STANDARD },
	{ ...BASE, id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true, thinkingLevelMap: EXTENDED },
	{ ...BASE, id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", reasoning: false },
	{ ...BASE, id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", reasoning: false },
	{ ...BASE, id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", reasoning: false },
	{ ...BASE, id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, thinkingLevelMap: STANDARD },
	{ ...BASE, id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, thinkingLevelMap: STANDARD },
];

export function antigravityModelArg(id: string, preferred?: ThinkingLevel): string {
	const model = ANTIGRAVITY_MODELS.find((model) => model.id === id);
	if (!model?.reasoning) return id;
	const effort = clampThinkingLevel(model, preferred ?? "medium");
	return `${id}-${effort}`;
}

export function createAntigravityProvider(stream: StreamFunction<Api, SimpleStreamOptions>) {
	return createProvider({
		id: ANTIGRAVITY_PROVIDER,
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_MODELS,
		api: { stream, streamSimple: stream },
	});
}
