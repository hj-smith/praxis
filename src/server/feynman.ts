import "./keys.ts";
import { randomBytes } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { GraphChain, GraphNode } from "../core/contracts.ts";
import type { ChatStore, GraphStore, SettingsStore } from "../core/ports.ts";
import { getGraph } from "../core/graph.ts";
import { reviewEventsOf, type ReviewEvent } from "../core/review.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import {
	applyFeynmanTurn,
	createFeynmanSession,
	detectFeynmanLocale,
	evaluateExplanationDeterministic,
	feynmanTokens,
	type FeynmanLocale,
	type FeynmanSession,
	type FeynmanTurnEvaluation,
} from "../core/feynman.ts";
import { APP_IDENTITY, piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { stores } from "./stores.ts";

export class FeynmanServiceError extends Error {
	constructor(
		public readonly status: 400 | 404 | 409 | 502 | 503,
		message: string,
	) {
		super(message);
	}
}

export interface FeynmanStartRequest {
	action: "start";
	targetNodeId?: string;
	topic?: string;
	locale?: FeynmanLocale;
	nodes?: GraphNode[];
	chains?: GraphChain[];
}

export interface FeynmanTeachRequest {
	action: "teach";
	sessionId?: string;
	session?: FeynmanSession;
	explanation: string;
	via?: "speech" | "typed";
}

export type FeynmanApiRequest = FeynmanStartRequest | FeynmanTeachRequest;

export interface FeynmanStartResponse {
	session: FeynmanSession;
}

export interface FeynmanTeachResponse {
	session: FeynmanSession;
	evaluation: FeynmanTurnEvaluation;
}

export interface FeynmanStructuralJudgment {
	explainedNodeIds: string[];
	skippedCoPremiseIds: string[];
	circularJump: boolean;
	reductioHint?: string;
}

export interface FeynmanLlmPort {
	openingLine?: (session: FeynmanSession) => Promise<string | null>;
	evaluateStructure?: (session: FeynmanSession, explanation: string) => Promise<FeynmanStructuralJudgment | null>;
	apprenticeReply?: (
		session: FeynmanSession,
		explanation: string,
		judgment: FeynmanStructuralJudgment,
	) => Promise<{ reply: string; activeDoubt?: string } | null>;
}

export interface FeynmanServiceDeps {
	graphStore: Pick<GraphStore, "readNodes" | "readChains">;
	chatStore: Pick<ChatStore, "listChats" | "getChat">;
	settingsStore: Pick<SettingsStore, "readSettings">;
	llm?: FeynmanLlmPort;
	sessionRegistry?: Map<string, FeynmanSession>;
	now?: () => string;
}

const structuralSchema = Type.Object({
	explainedNodeIds: Type.Array(Type.String()),
	skippedCoPremiseIds: Type.Array(Type.String()),
	circularJump: Type.Boolean(),
	reductioHint: Type.Optional(Type.String()),
});

const apprenticeReplySchema = Type.Object({
	reply: Type.String({ minLength: 1 }),
	activeDoubt: Type.Optional(Type.String()),
});

function extractJsonObject(raw: string): unknown {
	const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
	try {
		return JSON.parse(cleaned);
	} catch {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start >= 0 && end > start) {
			return JSON.parse(cleaned.slice(start, end + 1));
		}
		throw new Error("Invalid JSON output from Feynman agent");
	}
}

async function promptEngineJson(engine: PiEngine, systemPrompt: string, userPrompt: string): Promise<unknown> {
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
		throw new Error("Feynman agent returned no assistant reply");
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		throw new Error(message.errorMessage || "Feynman model generation failed");
	}
	const text = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	return extractJsonObject(text);
}

function createSlotFeynmanLlm(settingsStore: Pick<SettingsStore, "readSettings">): FeynmanLlmPort {
	const resolveCheapEngine = (): PiEngine | null => {
		const settings = settingsStore.readSettings();
		const slot = resolveSlot(settings?.models?.cheap);
		if (!slot) return null;
		return piEngineForSpec(slot, false, undefined, () => settingsStore.readSettings()?.models?.cheap?.cacheRetention);
	};

	const resolveStrongEngine = (): PiEngine | null => {
		const settings = settingsStore.readSettings();
		const slot = resolveSlot(settings?.models?.strong);
		if (!slot) return null;
		return piEngineForSpec(slot, false, undefined, () => settingsStore.readSettings()?.models?.strong?.cacheRetention);
	};

	return {
		async openingLine(session) {
			const engine = resolveCheapEngine();
			if (!engine) return null;
			try {
				const langNote = session.locale === "zh-CN" ? "Respond strictly in Simplified Chinese (zh-CN)." : "Respond strictly in English.";
				const parsed = await promptEngineJson(
					engine,
					[
						`You are ${session.persona.name}, an earnest learner apprentice who holds a specific misconception.`,
						"Never lecture or teach the user. Express your honest confusion in 2 concise sentences and invite the user to teach you step by step.",
						langNote,
						'Output ONLY one JSON object: {"reply":"your opening line"}',
					].join("\n\n"),
					JSON.stringify({
						topic: session.topicTitle,
						flawedBelief: session.persona.activeDoubt,
						misconceptions: session.persona.misconceptions.map((m) => m.flawedBelief),
					}),
				);
				if (Value.Check(apprenticeReplySchema, parsed)) return parsed.reply;
				return null;
			} catch {
				return null;
			}
		},

		async evaluateStructure(session, explanation) {
			const engine = resolveStrongEngine();
			if (!engine) return null;
			try {
				const parsed = await promptEngineJson(
					engine,
					[
						"You are a strict epistemic referee evaluating a learner's Feynman explanation of a logical hypergraph.",
						"Determine which hidden propositions in `nodes` the learner genuinely explained (by mechanism/substance, not mere buzzword dropping).",
						"If a joint chain (`premises.length >= 2`) has its conclusion claimed or implied while one of its co-premises was omitted, list the omitted premise IDs in `skippedCoPremiseIds` and formulate a Socratic reductio ad absurdum hint in `reductioHint`.",
						"Set `circularJump: true` if the learner merely restated the target conclusion without explaining any upstream prerequisite.",
						'Output ONLY JSON: {"explainedNodeIds":["..."],"skippedCoPremiseIds":["..."],"circularJump":false,"reductioHint":"..."}',
					].join("\n\n"),
					JSON.stringify({
						targetNodeId: session.targetNodeId,
						locale: session.locale,
						nodes: session.subgraph.nodes.map((n) => ({
							id: n.id,
							name: n.name,
							statement: n.statement,
							role: n.role,
							currentStatus: n.status,
						})),
						chains: session.subgraph.chains,
						learnerExplanation: explanation,
					}),
				);
				if (Value.Check(structuralSchema, parsed)) return parsed;
				return null;
			} catch {
				return null;
			}
		},

		async apprenticeReply(session, explanation, judgment) {
			const engine = resolveCheapEngine();
			if (!engine) return null;
			try {
				const langNote = session.locale === "zh-CN" ? "Speak in natural Simplified Chinese (zh-CN)." : "Speak in natural English.";
				const parsed = await promptEngineJson(
					engine,
					[
						`You are ${session.persona.name}, an inquisitive AI apprentice being taught by the user.`,
						"Stay strictly in character as the student. Never grade the user or break the fourth wall.",
						"If `skippedCoPremiseIds` is non-empty or `circularJump` is true, ask a sharp Socratic Reductio ad Absurdum question showing what absurd counterexample would happen if the omitted premise were false!",
						"Do NOT give away the missing premise as a textbook lecture — ask about the extreme failure case so the teacher discovers what they skipped.",
						"Keep your reply to 2–3 crisp sentences.",
						langNote,
						'Output ONLY JSON: {"reply":"your in-character response","activeDoubt":"1-line summary of remaining confusion"}',
					].join("\n\n"),
					JSON.stringify({
						topic: session.topicTitle,
						personaMisconceptions: session.persona.misconceptions,
						recentDialogue: session.turns.slice(-4).map((t) => `${t.speaker}: ${t.text}`),
						teacherExplanation: explanation,
						structuralJudgment: judgment,
					}),
				);
				if (Value.Check(apprenticeReplySchema, parsed)) return parsed;
				return null;
			} catch {
				return null;
			}
		},
	};
}

function collectReviewEvents(chatStore: Pick<ChatStore, "listChats" | "getChat">): ReviewEvent[] {
	const out: ReviewEvent[] = [];
	for (const summary of chatStore.listChats()) {
		const record = chatStore.getChat(summary.id);
		if (!record) continue;
		out.push(...reviewEventsOf(record.id, record.messages));
	}
	return out;
}

function synthesizeTopicGraph(topic: string, locale: FeynmanLocale, now: string): {
	targetNodeId: string;
	nodes: GraphNode[];
	chains: GraphChain[];
} {
	const p1Id = "n_feynman_p1";
	const p2Id = "n_feynman_p2";
	const targetId = "n_feynman_target";
	const cleanTopic = topic.trim() || (locale === "zh-CN" ? "核心原理" : "Core Principle");
	const nodes: GraphNode[] =
		locale === "zh-CN"
			? [
					{
						id: p1Id,
						name: `${cleanTopic}·驱动机制`,
						statement: `${cleanTopic}需要明确的物理或逻辑正向驱动机制才能启动变化。`,
						aliases: ["驱动机制", "主因条件"],
						createdAt: now,
						provenance: [],
					},
					{
						id: p2Id,
						name: `${cleanTopic}·边界约束`,
						statement: `只有在特定边界条件与耦合约束满足时，${cleanTopic}的效应才不会被抵消或反转。`,
						aliases: ["边界约束", "适用条件", "隐含前提"],
						createdAt: now,
						provenance: [],
					},
					{
						id: targetId,
						name: cleanTopic,
						statement: `当驱动机制与边界约束同时成立时，${cleanTopic}稳定展现其目标规律。`,
						aliases: [cleanTopic],
						createdAt: now,
						provenance: [],
					},
				]
			: [
					{
						id: p1Id,
						name: `${cleanTopic}: Driving Mechanism`,
						statement: `A primary causal driving mechanism initiates the effect behind ${cleanTopic}.`,
						aliases: ["driving mechanism", "primary driver"],
						createdAt: now,
						provenance: [],
					},
					{
						id: p2Id,
						name: `${cleanTopic}: Boundary Constraint`,
						statement: `A coupling boundary condition must simultaneously hold so ${cleanTopic} does not saturate or reverse.`,
						aliases: ["boundary constraint", "co-premise", "coupling condition"],
						createdAt: now,
						provenance: [],
					},
					{
						id: targetId,
						name: cleanTopic,
						statement: `When both the driving mechanism and boundary constraint hold jointly, ${cleanTopic} follows necessarily.`,
						aliases: [cleanTopic],
						createdAt: now,
						provenance: [],
					},
				];

	const chains: GraphChain[] = [
		{
			id: "arg_feynman_joint",
			premises: [p1Id, p2Id],
			conclusion: targetId,
			provenance: [],
			createdAt: now,
		},
	];
	return { targetNodeId: targetId, nodes, chains };
}

function selectTargetFromGraph(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
	targetNodeId?: string,
	topic?: string,
): string | null {
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	if (propositions.length === 0) return null;

	if (targetNodeId && propositions.some((n) => n.id === targetNodeId)) {
		return targetNodeId;
	}

	const conclusionIds = new Set(chains.map((c) => c.conclusion));
	if (topic && topic.trim()) {
		const qTokens = feynmanTokens(topic);
		const qLower = topic.trim().toLowerCase();
		let bestId: string | null = null;
		let bestScore = 0;
		for (const node of propositions) {
			let score = 0;
			if (node.name.toLowerCase().includes(qLower) || node.statement.toLowerCase().includes(qLower)) {
				score += 3;
			}
			const nTokens = feynmanTokens(`${node.name} ${node.statement} ${node.aliases.join(" ")}`);
			for (const tok of qTokens) {
				if (nTokens.has(tok)) score += 1;
			}
			if (score > 0 && conclusionIds.has(node.id)) score += 1.5;
			if (score > bestScore) {
				bestScore = score;
				bestId = node.id;
			}
		}
		if (bestId) return bestId;
		// Topic explicitly given with zero match in existing graph -> let caller synthesize topic graph
		return null;
	}

	// Default when neither targetNodeId nor topic matched: pick a rich joint conclusion if available.
	const jointChain = chains.find((c) => c.premises.length >= 2 && propositions.some((n) => n.id === c.conclusion));
	if (jointChain) return jointChain.conclusion;
	const anyChain = chains.find((c) => propositions.some((n) => n.id === c.conclusion));
	if (anyChain) return anyChain.conclusion;
	return propositions[0]!.id;
}

const defaultRegistry = new Map<string, FeynmanSession>();

export function createFeynmanService(deps: FeynmanServiceDeps) {
	const registry = deps.sessionRegistry ?? new Map<string, FeynmanSession>();
	const llm = deps.llm ?? createSlotFeynmanLlm(deps.settingsStore);
	const clock = deps.now ?? (() => new Date().toISOString());

	return {
		async start(request: FeynmanStartRequest): Promise<FeynmanStartResponse> {
			const now = clock();
			const baseGraph =
				request.nodes && request.nodes.length > 0
					? { nodes: request.nodes, chains: request.chains ?? [] }
					: getGraph(deps.graphStore);

			let nodes = baseGraph.nodes;
			let chains = baseGraph.chains;
			let chosenTargetId = selectTargetFromGraph(nodes, chains, request.targetNodeId, request.topic);

			if (!chosenTargetId) {
				if (request.targetNodeId && !request.topic) {
					throw new FeynmanServiceError(404, `Target node "${request.targetNodeId}" not found in knowledge graph`);
				}
				const topicLabel = request.topic?.trim() || "Feynman Target";
				const inferredLocale = request.locale ?? detectFeynmanLocale(topicLabel, "en");
				const synth = synthesizeTopicGraph(topicLabel, inferredLocale, now);
				nodes = synth.nodes;
				chains = synth.chains;
				chosenTargetId = synth.targetNodeId;
			}

			const reviewEvents = collectReviewEvents(deps.chatStore);
			const sessionId = `feyn_${randomBytes(6).toString("hex")}`;

			let session = createFeynmanSession({
				id: sessionId,
				targetNodeId: chosenTargetId,
				nodes,
				chains,
				reviewEvents,
				locale: request.locale,
				now,
			});

			const customOpening = await llm.openingLine?.(session);
			if (customOpening && customOpening.trim()) {
				session = {
					...session,
					turns: [
						{
							...session.turns[0]!,
							text: customOpening.trim(),
						},
					],
				};
			}

			registry.set(session.id, session);
			return { session };
		},

		async teach(request: FeynmanTeachRequest): Promise<FeynmanTeachResponse> {
			const explanation = request.explanation?.trim();
			if (!explanation) {
				throw new FeynmanServiceError(400, "Learner explanation cannot be empty");
			}
			const current =
				(request.sessionId ? registry.get(request.sessionId) : undefined) ??
				request.session;
			if (!current) {
				throw new FeynmanServiceError(404, "Feynman session not found");
			}

			const now = clock();
			const fallbackEval = evaluateExplanationDeterministic(current, explanation);

			const llmJudgment = await llm.evaluateStructure?.(current, explanation);
			const mergedJudgment: FeynmanStructuralJudgment = llmJudgment
				? {
						explainedNodeIds: llmJudgment.explainedNodeIds,
						skippedCoPremiseIds: llmJudgment.skippedCoPremiseIds,
						circularJump: llmJudgment.circularJump,
						reductioHint: llmJudgment.reductioHint ?? fallbackEval.reductioQuestion,
					}
				: {
						explainedNodeIds: fallbackEval.explainedNodeIds,
						skippedCoPremiseIds: fallbackEval.skippedCoPremiseIds ?? [],
						circularJump: Boolean(fallbackEval.circularJump),
						reductioHint: fallbackEval.reductioQuestion,
					};

			const llmReply = await llm.apprenticeReply?.(current, explanation, mergedJudgment);
			const evaluation: FeynmanTurnEvaluation = {
				explainedNodeIds: mergedJudgment.explainedNodeIds,
				...(mergedJudgment.skippedCoPremiseIds.length > 0
					? { skippedCoPremiseIds: mergedJudgment.skippedCoPremiseIds }
					: {}),
				...(mergedJudgment.circularJump ? { circularJump: true } : {}),
				...(mergedJudgment.reductioHint ? { reductioQuestion: mergedJudgment.reductioHint } : {}),
				apprenticeReply: llmReply?.reply?.trim() || fallbackEval.apprenticeReply,
				activeDoubt: llmReply?.activeDoubt?.trim() || fallbackEval.activeDoubt,
			};

			const updated = applyFeynmanTurn(current, evaluation, {
				text: explanation,
				via: request.via ?? "typed",
				now,
			});

			registry.set(updated.id, updated);
			return { session: updated, evaluation };
		},
	};
}

export const feynmanService = createFeynmanService({
	graphStore: stores.graphStore,
	chatStore: stores.chatStore,
	settingsStore: stores.settingsStore,
	sessionRegistry: defaultRegistry,
});

export async function feynmanResponse(
	req: Request,
	service: ReturnType<typeof createFeynmanService> = feynmanService,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body !== "object" || body === null) {
		return Response.json({ error: "Request body must be a JSON object" }, { status: 400 });
	}
	const payload = body as Partial<FeynmanApiRequest> & { text?: string };
	try {
		if (payload.action === "start") {
			const res = await service.start(payload as FeynmanStartRequest);
			return Response.json(res);
		}
		if (payload.action === "teach") {
			const explanation =
				typeof payload.explanation === "string"
					? payload.explanation
					: typeof payload.text === "string"
						? payload.text
						: "";
			const res = await service.teach({
				...(payload as FeynmanTeachRequest),
				action: "teach",
				explanation,
			});
			return Response.json(res);
		}
		return Response.json({ error: 'Unsupported action; expected "start" or "teach"' }, { status: 400 });
	} catch (error) {
		if (error instanceof FeynmanServiceError) {
			return Response.json({ error: error.message }, { status: error.status });
		}
		return Response.json(
			{ error: error instanceof Error ? error.message : "Feynman service error" },
			{ status: 500 },
		);
	}
}
