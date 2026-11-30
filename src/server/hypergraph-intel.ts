import "./keys.ts";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { GraphChain, GraphNode } from "../core/contracts.ts";
import type { GraphStore, SettingsStore } from "../core/ports.ts";
import { getGraph } from "../core/graph.ts";
import {
	deriveEpistemicMap,
	isEpistemicStatus,
	type EpistemicRecord,
	type EpistemicStatus,
} from "../core/graph-mutations.ts";
import {
	findStructuralIsomorphisms,
	matchBuiltinMentalModels,
	type BuiltinMentalModelMatch,
	type IsomorphismOptions,
	type StructuralIsomorphismMatch,
} from "../core/graph-isomorphism.ts";
import {
	propagatePerturbation,
	type PerturbationResult,
} from "../core/graph-counterfactual.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { APP_IDENTITY, piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { graphRevision } from "./graph.ts";
import { stores } from "./stores.ts";

export class HypergraphIntelError extends Error {
	constructor(
		public readonly status: 400 | 404 | 409 | 502 | 503,
		message: string,
	) {
		super(message);
	}
}

export interface EpistemicNodeUpdateRequest {
	status: EpistemicStatus;
	conflictWith?: string[];
	scopeConditions?: string[];
	rejectedFallacies?: string[];
	refinedStatement?: string;
	reason?: string;
	verifiedBy?: string;
}

export interface IsomorphismQueryInput extends IsomorphismOptions {
	nodes?: GraphNode[];
	chains?: GraphChain[];
	synthesize?: boolean;
}

export interface IsomorphismApiResponse {
	ok: true;
	isomorphisms: StructuralIsomorphismMatch[];
	mentalModels: BuiltinMentalModelMatch[];
	synthesis: string;
	synthesizedByModel: boolean;
}

export interface CounterfactualQueryInput {
	targetNodeId: string;
	assumptionText: string;
	nodes?: GraphNode[];
	chains?: GraphChain[];
	synthesize?: boolean;
}

export interface CounterfactualApiResponse extends PerturbationResult {
	ok: true;
	narrative: string;
	synthesizedByModel: boolean;
}

export interface HypergraphIntelLlmPort {
	synthesizeIsomorphism?: (input: {
		isomorphisms: StructuralIsomorphismMatch[];
		mentalModels: BuiltinMentalModelMatch[];
	}) => Promise<{ synthesis: string } | null>;
	synthesizeCounterfactual?: (
		perturbation: PerturbationResult,
	) => Promise<{ narrative: string; suggestedPrompts?: string[] } | null>;
}

export interface HypergraphIntelDeps {
	graphStore: Pick<
		GraphStore,
		"readNodes" | "readChains" | "readEpistemic" | "appendEpistemic"
	>;
	settingsStore: Pick<SettingsStore, "readSettings">;
	llm?: HypergraphIntelLlmPort;
	revision?: () => number;
	now?: () => string;
}

const isomorphismLlmSchema = Type.Object({
	synthesis: Type.String({ minLength: 1 }),
});

const counterfactualLlmSchema = Type.Object({
	narrative: Type.String({ minLength: 1 }),
	suggestedPrompts: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

function parseJsonBlock(raw: string): unknown {
	const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
	try {
		return JSON.parse(cleaned);
	} catch (error) {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start >= 0 && end > start) {
			return JSON.parse(cleaned.slice(start, end + 1));
		}
		throw error;
	}
}

async function runStrongJsonPrompt(
	engine: PiEngine,
	systemPrompt: string,
	userPrompt: string,
): Promise<unknown> {
	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: [],
			messages: [],
		},
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});
	await agent.prompt({
		role: "user",
		timestamp: Date.now(),
		content: userPrompt,
	});
	const message = agent.state.messages.findLast((m) => m.role === "assistant");
	if (!message || message.role !== "assistant") {
		throw new Error("Model returned no assistant message");
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		const reason = message.errorMessage || "Model generation aborted or errored";
		throw Object.assign(new Error(reason), { status: Number(/^(?:HTTP\s+)?([45]\d{2})\b/i.exec(reason)?.[1] ?? 502) });
	}
	const text = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	return parseJsonBlock(text);
}

function createStrongSlotLlm(
	settingsStore: Pick<SettingsStore, "readSettings">,
): HypergraphIntelLlmPort {
	const resolveStrongEngine = (): PiEngine | null => {
		const settings = settingsStore.readSettings();
		const strong = resolveSlot(settings?.models?.strong);
		if (!strong) return null;
		return piEngineForSpec(
			strong,
			false,
			undefined,
			() => settingsStore.readSettings()?.models?.strong?.cacheRetention,
		);
	};

	return {
		async synthesizeIsomorphism({ isomorphisms, mentalModels }) {
			const engine = resolveStrongEngine();
			if (!engine) throw new HypergraphIntelError(503, "Hypergraph synthesis requires a configured strong model");
			const topIso = isomorphisms[0];
			const topModel = mentalModels[0];
			const parsed = await runStrongJsonPrompt(
				engine,
				[
					"You are a cross-disciplinary structural epistemologist.",
					"Explain the deep mechanistic invariance linking the matched hypergraph reasoning sub-cones or archetype in 2–4 crisp sentences, without superficial metaphors.",
					'Output ONLY JSON: {"synthesis":"..."}',
				].join("\n\n"),
				JSON.stringify({
					topIsomorphism: topIso
						? {
								sinkA: topIso.coneA.sinkName,
								sinkB: topIso.coneB.sinkName,
								alignments: topIso.alignments,
								bridgeSummary: topIso.bridgeSummary,
						  }
						: null,
					topMentalModel: topModel
						? {
								archetype: topModel.archetype.fullLabel,
								sink: topModel.cone.sinkName,
								roleBindings: topModel.roleBindings,
						  }
						: null,
				}),
			);
			if (Value.Check(isomorphismLlmSchema, parsed)) {
				return { synthesis: parsed.synthesis.trim() };
			}
			throw new HypergraphIntelError(502, "The model returned an invalid isomorphism synthesis");
		},

		async synthesizeCounterfactual(perturbation) {
			const engine = resolveStrongEngine();
			if (!engine) throw new HypergraphIntelError(503, "Hypergraph synthesis requires a configured strong model");
			const parsed = await runStrongJsonPrompt(
				engine,
				[
					"You are a causal hypergraph perturbation analyst.",
					"Summarize how the counterfactual assumption ripples across waves, contrasting destabilized conclusions with reconfigured multi-premise conclusions where intact co-premises open invention opportunities.",
					'Output ONLY JSON: {"narrative":"...","suggestedPrompts":["...","..."]}',
				].join("\n\n"),
				JSON.stringify({
					targetNodeName: perturbation.targetNodeName,
					assumptionText: perturbation.assumptionText,
					summary: perturbation.summary,
					impacts: perturbation.impacts.slice(0, 8),
					inventionOpportunities: perturbation.inventionOpportunities.slice(0, 4),
				}),
			);
			if (Value.Check(counterfactualLlmSchema, parsed)) {
				return {
					narrative: parsed.narrative.trim(),
					...(parsed.suggestedPrompts?.length
						? { suggestedPrompts: parsed.suggestedPrompts.map((s) => s.trim()).filter(Boolean) }
						: {}),
				};
			}
			throw new HypergraphIntelError(502, "The model returned an invalid counterfactual synthesis");
		},
	};
}

function deterministicIsomorphismSynthesis(
	isomorphisms: readonly StructuralIsomorphismMatch[],
	mentalModels: readonly BuiltinMentalModelMatch[],
): string {
	const parts: string[] = [];
	if (isomorphisms.length > 0) {
		parts.push(isomorphisms[0]!.bridgeSummary);
	}
	if (mentalModels.length > 0) {
		parts.push(mentalModels[0]!.analogySummary);
	}
	if (parts.length === 0) {
		return "No multi-step reasoning sub-cones matched cross-domain isomorphism or built-in structural archetypes yet.";
	}
	return parts.join(" ");
}

function deterministicCounterfactualNarrative(result: PerturbationResult): string {
	const zh = /[\u4e00-\u9fff]/.test(`${result.targetNodeName} ${result.assumptionText}`);
	if (zh) {
		return `反事实推演「${result.assumptionText}」从「${result.targetNodeName}」（第 0 波）出发，共传播 ${result.summary.maxWave} 波：${result.summary.destabilized} 个下游结论直接失稳动摇，${result.summary.reconfigured} 个合取结论因共前提完好存活而进入可重构创新态，另有 ${result.unaffectedCount} 个命题保持独立不受影响。`;
	}
	return `Counterfactual perturbation "${result.assumptionText}" seeded at "${result.targetNodeName}" (wave 0) propagated across ${result.summary.maxWave} wave(s): ${result.summary.destabilized} downstream conclusion(s) destabilized, ${result.summary.reconfigured} multi-premise conclusion(s) reconfigured with surviving co-premises, and ${result.unaffectedCount} proposition(s) remained unaffected.`;
}

export function createHypergraphIntelService(deps: HypergraphIntelDeps) {
	const llm = deps.llm ?? createStrongSlotLlm(deps.settingsStore);
	const clock = deps.now ?? (() => new Date().toISOString());
	const getRev = deps.revision ?? graphRevision;

	return {
		getNodeEpistemic(nodeId: string) {
			const cleanId = nodeId.trim();
			if (!cleanId) {
				throw new HypergraphIntelError(400, "Proposition node ID is required");
			}
			const graph = getGraph(deps.graphStore);
			const node = graph.nodes.find((n) => n.id === cleanId);
			if (!node) {
				throw new HypergraphIntelError(404, `Proposition node "${cleanId}" not found`);
			}
			const lines = deps.graphStore.readEpistemic?.() ?? [];
			const epistemic = deriveEpistemicMap(graph.nodes, lines, graph.chains);
			const history = lines.filter((r) => r.nodeId === cleanId);
			return {
				ok: true as const,
				nodeId: cleanId,
				record: epistemic[cleanId]!,
				epistemic,
				history,
				graphRevision: getRev(),
			};
		},

		updateNodeEpistemic(nodeId: string, update: EpistemicNodeUpdateRequest) {
			const cleanId = nodeId.trim();
			if (!cleanId) {
				throw new HypergraphIntelError(400, "Proposition node ID is required");
			}
			if (!isEpistemicStatus(update.status)) {
				throw new HypergraphIntelError(
					400,
					'Invalid epistemic status; expected "unverified", "verified", or "disputed"',
				);
			}
			const graph = getGraph(deps.graphStore);
			const node = graph.nodes.find((n) => n.id === cleanId);
			if (!node) {
				throw new HypergraphIntelError(404, `Proposition node "${cleanId}" not found`);
			}

			const validNodeIds = new Set(graph.nodes.map((n) => n.id));
			const conflictWith = Array.isArray(update.conflictWith)
				? [...new Set(update.conflictWith.filter((id): id is string => typeof id === "string" && id !== cleanId && validNodeIds.has(id)))]
				: undefined;
			const scopeConditions = Array.isArray(update.scopeConditions)
				? [...new Set(update.scopeConditions.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))]
				: undefined;
			const rejectedFallacies = Array.isArray(update.rejectedFallacies)
				? [...new Set(update.rejectedFallacies.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))]
				: undefined;

			const record: EpistemicRecord = {
				nodeId: cleanId,
				status: update.status,
				...(conflictWith !== undefined ? { conflictWith } : {}),
				...(scopeConditions && scopeConditions.length > 0 ? { scopeConditions } : {}),
				...(rejectedFallacies && rejectedFallacies.length > 0 ? { rejectedFallacies } : {}),
				...(typeof update.refinedStatement === "string" && update.refinedStatement.trim()
					? { refinedStatement: update.refinedStatement.trim() }
					: {}),
				...(typeof update.reason === "string" && update.reason.trim()
					? { reason: update.reason.trim() }
					: {}),
				verifiedBy:
					typeof update.verifiedBy === "string" && update.verifiedBy.trim()
						? update.verifiedBy.trim()
						: "user",
				updatedAt: clock(),
			};

			deps.graphStore.appendEpistemic?.(record);

			const lines = deps.graphStore.readEpistemic?.() ?? [record];
			const epistemic = deriveEpistemicMap(graph.nodes, lines, graph.chains);

			return {
				ok: true as const,
				nodeId: cleanId,
				appended: record,
				record: epistemic[cleanId]!,
				epistemic,
				graphRevision: getRev(),
			};
		},

		async analyzeIsomorphisms(input: IsomorphismQueryInput = {}): Promise<IsomorphismApiResponse> {
			const baseGraph =
				input.nodes !== undefined
					? { nodes: input.nodes, chains: input.chains ?? [] }
					: getGraph(deps.graphStore);

			const propositions = baseGraph.nodes.filter((n) => !n.id.startsWith("arg_"));
			const isomorphisms = findStructuralIsomorphisms(propositions, baseGraph.chains, input);
			const mentalModels = matchBuiltinMentalModels(propositions, baseGraph.chains, {
				focusNodeId: input.focusNodeId,
				limit: input.limit,
			});

			let synthesis = deterministicIsomorphismSynthesis(isomorphisms, mentalModels);
			let synthesizedByModel = false;

			if (input.synthesize !== false && (isomorphisms.length > 0 || mentalModels.length > 0)) {
				const modelOut = await llm.synthesizeIsomorphism?.({ isomorphisms, mentalModels });
				if (!modelOut?.synthesis.trim()) throw new HypergraphIntelError(502, "The model did not return an isomorphism synthesis");
				synthesis = modelOut.synthesis;
				synthesizedByModel = true;
			}

			return {
				ok: true,
				isomorphisms,
				mentalModels,
				synthesis,
				synthesizedByModel,
			};
		},

		async analyzeCounterfactual(input: CounterfactualQueryInput): Promise<CounterfactualApiResponse> {
			const targetNodeId = input.targetNodeId?.trim();
			const assumptionText = input.assumptionText?.trim();
			if (!targetNodeId) {
				throw new HypergraphIntelError(400, "targetNodeId is required");
			}
			if (!assumptionText) {
				throw new HypergraphIntelError(400, "assumptionText is required");
			}

			const baseGraph =
				input.nodes !== undefined
					? { nodes: input.nodes, chains: input.chains ?? [] }
					: getGraph(deps.graphStore);

			const propositions = baseGraph.nodes.filter((n) => !n.id.startsWith("arg_"));
			if (!propositions.some((n) => n.id === targetNodeId)) {
				throw new HypergraphIntelError(404, `Proposition node "${targetNodeId}" not found`);
			}

			const perturbation = propagatePerturbation(
				targetNodeId,
				assumptionText,
				propositions,
				baseGraph.chains,
			);

			let narrative = deterministicCounterfactualNarrative(perturbation);
			let suggestedPrompts = perturbation.suggestedPrompts;
			let synthesizedByModel = false;

			if (input.synthesize !== false) {
				const modelOut = await llm.synthesizeCounterfactual?.(perturbation);
				if (!modelOut?.narrative.trim()) throw new HypergraphIntelError(502, "The model did not return a counterfactual synthesis");
				narrative = modelOut.narrative;
				suggestedPrompts = modelOut.suggestedPrompts ?? perturbation.suggestedPrompts;
				synthesizedByModel = true;
			}

			return {
				ok: true,
				...perturbation,
				suggestedPrompts,
				narrative,
				synthesizedByModel,
			};
		},
	};
}

export const hypergraphIntelService = createHypergraphIntelService({
	graphStore: stores.graphStore,
	settingsStore: stores.settingsStore,
});

// ─── Thin HTTP Route Responders ─────────────────────────────────────────────

export async function epistemicNodeResponse(
	nodeId: string,
	req: Request,
	service: ReturnType<typeof createHypergraphIntelService> = hypergraphIntelService,
): Promise<Response> {
	try {
		if (req.method === "GET") {
			return Response.json(service.getNodeEpistemic(nodeId));
		}
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return Response.json({ error: "Invalid JSON body" }, { status: 400 });
		}
		if (typeof body !== "object" || body === null || Array.isArray(body)) {
			return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
		}
		return Response.json(
			service.updateNodeEpistemic(nodeId, body as EpistemicNodeUpdateRequest),
		);
	} catch (error) {
		if (error instanceof HypergraphIntelError) {
			return Response.json({ error: error.message }, { status: error.status });
		}
		return Response.json(
			{ error: error instanceof Error ? error.message : "Epistemic service error" },
			{ status: 500 },
		);
	}
}

export async function isomorphismResponse(
	req: Request,
	service: ReturnType<typeof createHypergraphIntelService> = hypergraphIntelService,
): Promise<Response> {
	try {
		let query: IsomorphismQueryInput = {};
		if (req.method === "GET") {
			const url = new URL(req.url);
			const focusNodeId = url.searchParams.get("focusNodeId") ?? url.searchParams.get("nodeId");
			const maxJaccard = url.searchParams.get("maxLexicalJaccard");
			const minScore = url.searchParams.get("minStructuralScore");
			const limit = url.searchParams.get("limit");
			const distinct = url.searchParams.get("requireDistinctSources");
			const synthesize = url.searchParams.get("synthesize");

			query = {
				...(focusNodeId ? { focusNodeId } : {}),
				...(maxJaccard !== null && Number.isFinite(Number(maxJaccard))
					? { maxLexicalJaccard: Number(maxJaccard) }
					: {}),
				...(minScore !== null && Number.isFinite(Number(minScore))
					? { minStructuralScore: Number(minScore) }
					: {}),
				...(limit !== null && Number.isFinite(Number(limit))
					? { limit: Number(limit) }
					: {}),
				...(distinct === "false" ? { requireDistinctSources: false } : {}),
				...(synthesize === "false" ? { synthesize: false } : {}),
			};
		} else {
			let body: unknown;
			try {
				body = await req.json();
			} catch {
				return Response.json({ error: "Invalid JSON body" }, { status: 400 });
			}
			if (typeof body !== "object" || body === null || Array.isArray(body)) {
				return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
			}
			const raw = body as Record<string, unknown>;
			query = {
				...(Array.isArray(raw.nodes) ? { nodes: raw.nodes as GraphNode[] } : {}),
				...(Array.isArray(raw.chains) ? { chains: raw.chains as GraphChain[] } : {}),
				...(typeof raw.focusNodeId === "string"
					? { focusNodeId: raw.focusNodeId }
					: typeof raw.nodeId === "string"
						? { focusNodeId: raw.nodeId }
						: {}),
				...(typeof raw.maxLexicalJaccard === "number"
					? { maxLexicalJaccard: raw.maxLexicalJaccard }
					: {}),
				...(typeof raw.minStructuralScore === "number"
					? { minStructuralScore: raw.minStructuralScore }
					: {}),
				...(typeof raw.requireDistinctSources === "boolean"
					? { requireDistinctSources: raw.requireDistinctSources }
					: {}),
				...(typeof raw.limit === "number" ? { limit: raw.limit } : {}),
				...(typeof raw.synthesize === "boolean" ? { synthesize: raw.synthesize } : {}),
			};
		}
		return Response.json(await service.analyzeIsomorphisms(query));
	} catch (error) {
		if (error instanceof HypergraphIntelError) {
			return Response.json({ error: error.message }, { status: error.status });
		}
		return synthesisErrorResponse(error);
	}
}

function synthesisErrorResponse(error: unknown): Response {
	const status = error instanceof Error && "status" in error && typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
	return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });
}

export async function counterfactualResponse(
	req: Request,
	service: ReturnType<typeof createHypergraphIntelService> = hypergraphIntelService,
): Promise<Response> {
	try {
		if (req.method === "GET") {
			const url = new URL(req.url);
			const targetNodeId =
				url.searchParams.get("targetNodeId") ?? url.searchParams.get("nodeId") ?? "";
			const assumptionText =
				url.searchParams.get("assumptionText") ?? url.searchParams.get("assumption") ?? "";
			const synthesize = url.searchParams.get("synthesize") !== "false";
			return Response.json(
				await service.analyzeCounterfactual({ targetNodeId, assumptionText, synthesize }),
			);
		}

		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return Response.json({ error: "Invalid JSON body" }, { status: 400 });
		}
		if (typeof body !== "object" || body === null || Array.isArray(body)) {
			return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
		}
		const raw = body as Record<string, unknown>;
		const targetNodeId =
			typeof raw.targetNodeId === "string"
				? raw.targetNodeId
				: typeof raw.nodeId === "string"
					? raw.nodeId
					: "";
		const assumptionText =
			typeof raw.assumptionText === "string"
				? raw.assumptionText
				: typeof raw.assumption === "string"
					? raw.assumption
					: "";

		return Response.json(
			await service.analyzeCounterfactual({
				targetNodeId,
				assumptionText,
				...(Array.isArray(raw.nodes) ? { nodes: raw.nodes as GraphNode[] } : {}),
				...(Array.isArray(raw.chains) ? { chains: raw.chains as GraphChain[] } : {}),
				...(typeof raw.synthesize === "boolean" ? { synthesize: raw.synthesize } : {}),
			}),
		);
	} catch (error) {
		if (error instanceof HypergraphIntelError) {
			return Response.json({ error: error.message }, { status: error.status });
		}
		return synthesisErrorResponse(error);
	}
}
