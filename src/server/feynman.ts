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
	} catch (error) {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start >= 0 && end > start) {
			return JSON.parse(cleaned.slice(start, end + 1));
		}
		throw error;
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
		const reason = message.errorMessage || "Feynman model generation failed";
		throw Object.assign(new Error(reason), { status: Number(/^(?:HTTP\s+)?([45]\d{2})\b/i.exec(reason)?.[1] ?? 502) });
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
			if (!engine) throw new FeynmanServiceError(503, "Feynman requires a configured cheap model");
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
			throw new FeynmanServiceError(502, "Feynman model returned an invalid opening reply");
		},

		async evaluateStructure(session, explanation) {
			const engine = resolveStrongEngine();
			if (!engine) throw new FeynmanServiceError(503, "Feynman requires a configured strong model to evaluate explanations");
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
			throw new FeynmanServiceError(502, "Feynman model returned an invalid structural evaluation");
		},

		async apprenticeReply(session, explanation, judgment) {
			const engine = resolveCheapEngine();
			if (!engine) throw new FeynmanServiceError(503, "Feynman requires a configured cheap model");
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
			throw new FeynmanServiceError(502, "Feynman model returned an invalid apprentice reply");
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
				const topic = request.topic?.trim();
				if (!topic) throw new FeynmanServiceError(404, "Choose a graph proposition or enter a topic");
				chosenTargetId = `feynman_topic_${randomBytes(6).toString("hex")}`;
				nodes = [{ id: chosenTargetId, name: topic, statement: topic, aliases: [], createdAt: now, provenance: [] }];
				chains = [];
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

			const opening = (await llm.openingLine?.(session))?.trim();
			if (!opening) throw new FeynmanServiceError(502, "Feynman model did not return an opening reply");
			session = { ...session, turns: [{ ...session.turns[0]!, text: opening }] };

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
			const judgment = await llm.evaluateStructure?.(current, explanation);
			if (!judgment) throw new FeynmanServiceError(502, "Feynman model did not return a structural evaluation");
			const llmReply = await llm.apprenticeReply?.(current, explanation, judgment);
			const reply = llmReply?.reply.trim();
			if (!reply) throw new FeynmanServiceError(502, "Feynman model did not return an apprentice reply");
			const evaluation: FeynmanTurnEvaluation = {
				explainedNodeIds: judgment.explainedNodeIds,
				...(judgment.skippedCoPremiseIds.length > 0 ? { skippedCoPremiseIds: judgment.skippedCoPremiseIds } : {}),
				...(judgment.circularJump ? { circularJump: true } : {}),
				...(judgment.reductioHint ? { reductioQuestion: judgment.reductioHint } : {}),
				apprenticeReply: reply,
				activeDoubt: llmReply?.activeDoubt?.trim() ?? current.persona.activeDoubt,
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
		const status = error instanceof Error && "status" in error && typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });
	}
}
