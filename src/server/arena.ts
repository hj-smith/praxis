import "./keys.ts";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { LEDGER_FILES } from "../../config.ts";
import type { GraphChain, GraphNode } from "../core/contracts.ts";
import { titleFromPrompt } from "../core/contracts.ts";
import type { GraphStore, SettingsStore } from "../core/ports.ts";
import { getGraph } from "../core/graph.ts";
import type { RecallResult } from "../core/recall.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { detectFeynmanLocale } from "../core/feynman.ts";
import {
	applyArenaInterrogation,
	applyArenaVerdict,
	createArenaSession,
	formatScopedPropositionStatement,
	validateScopedVerdict,
	type ArenaEvidenceSlice,
	type ArenaLocale,
	type ArenaSession,
	type ArenaTarget,
	type EpistemicVerdictKind,
	type ScopedEpistemicVerdict,
} from "../core/arena.ts";
import { APP_IDENTITY, piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { ensureGraphFormat } from "../store/graph-format.ts";
import { recall } from "./recall.ts";
import { stores } from "./stores.ts";

export class ArenaServiceError extends Error {
	constructor(
		public readonly status: 400 | 404 | 409 | 502 | 503,
		message: string,
		public readonly details?: string[],
	) {
		super(message);
	}
}

export interface EpistemicLedgerRecord {
	id: string;
	arenaSessionId: string;
	targetNodeId?: string;
	sourceId?: string;
	verdict: EpistemicVerdictKind;
	refinedStatement: string;
	scopeConditions: string[];
	rejectedFallacies: string[];
	createdAt: string;
}

export interface ArenaStartRequest {
	action: "start";
	nodeId?: string;
	pairedNodeId?: string;
	sourceId?: string;
	claim?: string;
	locale?: ArenaLocale;
	nodes?: GraphNode[];
	chains?: GraphChain[];
	evidence?: ArenaEvidenceSlice[];
}

export interface ArenaInterrogateRequest {
	action: "interrogate";
	sessionId?: string;
	session?: ArenaSession;
	question: string;
	target?: ArenaTarget;
	citedEvidenceIds?: string[];
	via?: "speech" | "typed";
}

export interface ArenaVerdictRequest {
	action: "verdict";
	sessionId?: string;
	session?: ArenaSession;
	verdict: Partial<ScopedEpistemicVerdict>;
	commitToGraph?: boolean;
}

export type ArenaApiRequest = ArenaStartRequest | ArenaInterrogateRequest | ArenaVerdictRequest;

export interface ArenaStartResponse {
	session: ArenaSession;
}

export interface ArenaInterrogateResponse {
	session: ArenaSession;
	replies: {
		advocateReply?: string;
		criticReply?: string;
		exposedTension?: string;
	};
}

export interface ArenaVerdictResponse {
	session: ArenaSession;
	verdict: ScopedEpistemicVerdict;
	committedNodeId?: string;
	epistemicRecord: EpistemicLedgerRecord;
}

export interface ArenaLlmPort {
	openingClash?: (session: ArenaSession) => Promise<{ advocateOpening: string; criticOpening: string } | null>;
	interrogate?: (
		session: ArenaSession,
		input: { question: string; target: ArenaTarget; citedEvidenceIds: string[] },
	) => Promise<{ advocateReply?: string; criticReply?: string; exposedTension?: string } | null>;
}

export interface ArenaServiceDeps {
	graphStore: Pick<GraphStore, "readNodes" | "readChains" | "readSources" | "appendNode">;
	settingsStore: Pick<SettingsStore, "readSettings">;
	recallFn?: (query: string, limit: number) => Promise<RecallResult[]>;
	appendEpistemicRecord?: (record: EpistemicLedgerRecord) => void;
	llm?: ArenaLlmPort;
	sessionRegistry?: Map<string, ArenaSession>;
	now?: () => string;
}

const openingClashSchema = Type.Object({
	advocateOpening: Type.String({ minLength: 1 }),
	criticOpening: Type.String({ minLength: 1 }),
});

const singleRoleSchema = Type.Object({
	reply: Type.String({ minLength: 1 }),
});

const refereeTensionSchema = Type.Object({
	exposedTension: Type.String({ minLength: 1 }),
});

function parseAgentJson(raw: string): unknown {
	const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
	try {
		return JSON.parse(cleaned);
	} catch (error) {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
		throw error;
	}
}

async function runPromptJson(engine: PiEngine, systemPrompt: string, userPrompt: string): Promise<unknown> {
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
		throw new Error("Arena agent returned no assistant reply");
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		const reason = message.errorMessage || "Arena model generation failed";
		throw Object.assign(new Error(reason), { status: Number(/^(?:HTTP\s+)?([45]\d{2})\b/i.exec(reason)?.[1] ?? 502) });
	}
	const text = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	return parseAgentJson(text);
}

function createSlotArenaLlm(settingsStore: Pick<SettingsStore, "readSettings">): ArenaLlmPort {
	const resolveCheap = (): PiEngine | null => {
		const settings = settingsStore.readSettings();
		const slot = resolveSlot(settings?.models?.cheap);
		if (!slot) return null;
		return piEngineForSpec(slot, false, undefined, () => settingsStore.readSettings()?.models?.cheap?.cacheRetention);
	};

	const resolveStrong = (): PiEngine | null => {
		const settings = settingsStore.readSettings();
		const slot = resolveSlot(settings?.models?.strong);
		if (!slot) return null;
		return piEngineForSpec(slot, false, undefined, () => settingsStore.readSettings()?.models?.strong?.cacheRetention);
	};

	return {
		async openingClash(session) {
			const cheap = resolveCheap();
			if (!cheap) throw new ArenaServiceError(503, "Arena requires a configured cheap model");
			const langRule = session.locale === "zh-CN" ? "Write strictly in Simplified Chinese (zh-CN)." : "Write strictly in English.";
			const parsed = await runPromptJson(
				cheap,
				[
					"You generate opening statements for a two-counsel Socratic epistemic arena.",
					"Advocate defends the primary mechanism of the contested claim using available evidence.",
					"Critic challenges unstated boundary conditions, confounders, `[unverified source]` assumptions, and conflicts with existing graph propositions.",
					"Keep each opening to 2–3 sharp, substantive sentences.",
					langRule,
					'Output ONLY JSON: {"advocateOpening":"...","criticOpening":"..."}',
				].join("\n\n"),
				JSON.stringify({
					claim: session.claim,
					isUnverifiedSource: session.isUnverifiedSource,
					conflicts: session.conflicts,
					evidence: session.evidence,
				}),
			);
			if (Value.Check(openingClashSchema, parsed)) return parsed;
			throw new ArenaServiceError(502, "Arena model returned invalid opening statements");
		},

		async interrogate(session, input) {
			const cheap = resolveCheap();
			if (!cheap) throw new ArenaServiceError(503, "Arena requires a configured cheap model");
			const langRule = session.locale === "zh-CN" ? "Respond strictly in Simplified Chinese (zh-CN)." : "Respond strictly in English.";
			const cited = session.evidence.filter((e) => input.citedEvidenceIds.includes(e.id));

			let advocateReply: string | undefined;
			let criticReply: string | undefined;

			if (input.target === "advocate" || input.target === "both") {
				const advRaw = await runPromptJson(
					cheap,
					[
						`You are ${session.advocateName}, defending the core causal claim under cross-examination.`,
						"Answer the Presiding Learner's question directly in 2–3 crisp sentences. Concede realistic parameter bounds where forced, while defending the core mechanism.",
						langRule,
						'Output ONLY JSON: {"reply":"..."}',
					].join("\n\n"),
					JSON.stringify({
						claim: session.claim,
						question: input.question,
						citedEvidence: cited,
						recentTurns: session.turns.slice(-4),
					}),
				);
				if (!Value.Check(singleRoleSchema, advRaw)) throw new ArenaServiceError(502, "Arena model returned an invalid advocate reply");
				advocateReply = advRaw.reply;
			}

			if (input.target === "critic" || input.target === "both") {
				const crtRaw = await runPromptJson(
					cheap,
					[
						`You are ${session.criticName}, a rigorous peer-review critic exposing hidden assumptions, confounders, and [unverified source] risks.`,
						"Answer the Presiding Learner's question in 2–3 sharp sentences, pinpointing the exact scope condition or fallacy that must be bounded.",
						langRule,
						'Output ONLY JSON: {"reply":"..."}',
					].join("\n\n"),
					JSON.stringify({
						claim: session.claim,
						isUnverifiedSource: session.isUnverifiedSource,
						conflicts: session.conflicts,
						question: input.question,
						advocateJustSaid: advocateReply,
						citedEvidence: cited,
					}),
				);
				if (!Value.Check(singleRoleSchema, crtRaw)) throw new ArenaServiceError(502, "Arena model returned an invalid critic reply");
				criticReply = crtRaw.reply;
			}

			let exposedTension: string | undefined;
			const strong = resolveStrong();
			if (strong && (advocateReply || criticReply)) {
				const refRaw = await runPromptJson(
					strong,
					[
						"Extract the single sharpest scope condition (适用边界条件) surfaced in this cross-examination exchange, in <= 20 words.",
						langRule,
						'Output ONLY JSON: {"exposedTension":"..."}',
					].join("\n\n"),
					JSON.stringify({ question: input.question, advocateReply, criticReply }),
				);
				if (!Value.Check(refereeTensionSchema, refRaw)) throw new ArenaServiceError(502, "Arena model returned an invalid referee reply");
				exposedTension = refRaw.exposedTension;
			}

			return { advocateReply, criticReply, exposedTension };
		},
	};
}

function defaultAppendEpistemic(record: EpistemicLedgerRecord): void {
	fs.mkdirSync(path.dirname(LEDGER_FILES.epistemic), { recursive: true });
	ensureGraphFormat();
	fs.appendFileSync(LEDGER_FILES.epistemic, `${JSON.stringify(record)}\n`, "utf-8");
}

function recallResultToSlice(res: RecallResult, locale: ArenaLocale): ArenaEvidenceSlice {
	const isUnverified =
		res.kind === "source" ||
		Boolean(res.location && "filePath" in res.location);
	return {
		id: `ev_recall_${res.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
		title: res.title,
		snippet: res.snippet,
		sourceLabel: isUnverified
			? locale === "zh-CN"
				? "外部资料·待核验 [unverified source]"
				: "External Material [unverified source]"
			: res.kind === "proposition"
				? locale === "zh-CN"
					? "知识图谱命题"
					: "Graph Proposition"
				: locale === "zh-CN"
					? "历史课堂记录"
					: "Teaching Transcript",
		unverified: isUnverified,
		...(res.kind === "proposition" ? { nodeId: res.id } : {}),
	};
}

const defaultArenaRegistry = new Map<string, ArenaSession>();

export function createArenaService(deps: ArenaServiceDeps) {
	const registry = deps.sessionRegistry ?? new Map<string, ArenaSession>();
	const llm = deps.llm ?? createSlotArenaLlm(deps.settingsStore);
	const appendEpistemic = deps.appendEpistemicRecord ?? defaultAppendEpistemic;
	const clock = deps.now ?? (() => new Date().toISOString());
	const recallQuery =
		deps.recallFn ??
		(async (query: string, limit: number) => {
			try {
				return await recall(query, { limit });
			} catch {
				return [];
			}
		});

	return {
		async start(request: ArenaStartRequest): Promise<ArenaStartResponse> {
			const now = clock();
			const baseGraph =
				request.nodes && request.nodes.length > 0
					? { nodes: request.nodes, chains: request.chains ?? [] }
					: getGraph(deps.graphStore);

			const propositions = baseGraph.nodes.filter((n) => !n.id.startsWith("arg_"));
			const byId = new Map(propositions.map((n) => [n.id, n]));

			const targetNode = request.nodeId ? byId.get(request.nodeId) : undefined;
			if (request.nodeId && !targetNode && !request.claim?.trim()) {
				throw new ArenaServiceError(404, `Proposition node "${request.nodeId}" not found`);
			}
			const pairedNode = request.pairedNodeId ? byId.get(request.pairedNodeId) : undefined;

			let sourceClaimFallback = "";
			if (request.sourceId) {
				const src = deps.graphStore.readSources().find((s) => s.id === request.sourceId);
				if (src) {
					const baseName = src.filePath.split(/[/\\]/).pop() ?? src.id;
					sourceClaimFallback = baseName;
				}
			}

			const querySeed =
				request.claim?.trim() ||
				targetNode?.statement ||
				sourceClaimFallback ||
				propositions[0]?.statement ||
				"Epistemic claim under review";

			const inferredLocale =
				request.locale ?? detectFeynmanLocale(querySeed, "en");

			const evidenceSlices: ArenaEvidenceSlice[] = [...(request.evidence ?? [])];
			if (evidenceSlices.length < 3 && querySeed.trim()) {
				const hits = await recallQuery(querySeed, 4);
				for (const hit of hits) {
					const slice = recallResultToSlice(hit, inferredLocale);
					if (!evidenceSlices.some((e) => e.id === slice.id || e.snippet === slice.snippet)) {
						evidenceSlices.push(slice);
					}
					if (evidenceSlices.length >= 5) break;
				}
			}

			const sessionId = `arena_${randomBytes(6).toString("hex")}`;
			const init = {
				id: sessionId,
				claim: request.claim?.trim() || targetNode?.statement || querySeed,
				targetNodeId: targetNode?.id ?? (request.claim ? undefined : propositions[0]?.id),
				pairedNodeId: pairedNode?.id,
				sourceId: request.sourceId,
				isUnverifiedSource: request.sourceId ? true : undefined,
				nodes: propositions,
				chains: baseGraph.chains,
				evidence: evidenceSlices,
				locale: inferredLocale,
				now,
			};
			const opening = await llm.openingClash?.(createArenaSession(init));
			if (!opening?.advocateOpening.trim() || !opening.criticOpening.trim()) {
				throw new ArenaServiceError(502, "Arena model did not return both opening statements");
			}
			const session = createArenaSession({ ...init, ...opening });
			registry.set(session.id, session);
			return { session };
		},

		async interrogate(request: ArenaInterrogateRequest): Promise<ArenaInterrogateResponse> {
			const question = request.question?.trim();
			if (!question) {
				throw new ArenaServiceError(400, "Cross-examination question cannot be empty");
			}
			const current =
				(request.sessionId ? registry.get(request.sessionId) : undefined) ??
				request.session;
			if (!current) {
				throw new ArenaServiceError(404, "Arena session not found");
			}
			const target: ArenaTarget =
				request.target === "advocate" || request.target === "critic" || request.target === "both"
					? request.target
					: "both";
			const citedEvidenceIds = Array.isArray(request.citedEvidenceIds)
				? request.citedEvidenceIds.filter((id): id is string => typeof id === "string")
				: [];

			const now = clock();
			const llmReplies = await llm.interrogate?.(current, { question, target, citedEvidenceIds });
			const advocateReply = target === "critic" ? undefined : llmReplies?.advocateReply?.trim();
			const criticReply = target === "advocate" ? undefined : llmReplies?.criticReply?.trim();
			if ((target !== "critic" && !advocateReply) || (target !== "advocate" && !criticReply)) {
				throw new ArenaServiceError(502, "Arena model did not return the requested reply");
			}
			const replies = { advocateReply, criticReply, exposedTension: llmReplies?.exposedTension?.trim() };

			const updated = applyArenaInterrogation(current, {
				question,
				target,
				citedEvidenceIds,
				via: request.via ?? "typed",
				advocateReply: replies.advocateReply,
				criticReply: replies.criticReply,
				exposedTension: replies.exposedTension,
				now,
			});

			registry.set(updated.id, updated);
			return { session: updated, replies };
		},

		async verdict(request: ArenaVerdictRequest): Promise<ArenaVerdictResponse> {
			const current =
				(request.sessionId ? registry.get(request.sessionId) : undefined) ??
				request.session;
			if (!current) {
				throw new ArenaServiceError(404, "Arena session not found");
			}

			const validation = validateScopedVerdict(
				{
					...request.verdict,
					targetNodeId: request.verdict?.targetNodeId ?? current.targetNodeId,
				},
				current.locale,
			);
			if (!validation.ok) {
				throw new ArenaServiceError(400, validation.errors[0]!, validation.errors);
			}

			const now = clock();
			const validated = validation.value;
			const shouldCommit = request.commitToGraph !== false;

			let committedNodeId: string | undefined = validated.targetNodeId;
			if (shouldCommit && validated.verdict !== "refuted") {
				const scopedStatement = formatScopedPropositionStatement(validated, current.locale);
				const graph = getGraph(deps.graphStore);
				const existing = validated.targetNodeId
					? graph.nodes.find((n) => n.id === validated.targetNodeId)
					: undefined;

				if (existing) {
					// Non-destructive link-append preserving original node id & name while unioning scoped statement.
					deps.graphStore.appendNode({
						id: existing.id,
						name: existing.name,
						statement: scopedStatement,
						aliases: [scopedStatement, ...validated.scopeConditions],
						createdAt: existing.createdAt,
						provenance: [{ chatId: `arena_${current.id}`, messageId: "" }],
					});
					committedNodeId = existing.id;
				} else {
					const freshId = `n_${randomBytes(6).toString("hex")}`;
					deps.graphStore.appendNode({
						id: freshId,
						name: validated.refinedStatement ? titleFromPrompt(current.topicTitle || validated.refinedStatement) : current.locale === "zh-CN" ? "未命名命题" : "Untitled proposition",
						statement: scopedStatement,
						aliases: validated.scopeConditions,
						createdAt: now,
						provenance: [{ chatId: `arena_${current.id}`, messageId: "" }],
					});
					committedNodeId = freshId;
				}
			}

			const epistemicRecord: EpistemicLedgerRecord = {
				id: `ep_${randomBytes(6).toString("hex")}`,
				arenaSessionId: current.id,
				...(committedNodeId ? { targetNodeId: committedNodeId } : {}),
				...(current.sourceId ? { sourceId: current.sourceId } : {}),
				verdict: validated.verdict,
				refinedStatement: validated.refinedStatement,
				scopeConditions: validated.scopeConditions,
				rejectedFallacies: validated.rejectedFallacies,
				createdAt: now,
			};
			appendEpistemic(epistemicRecord);

			const updated = applyArenaVerdict(current, {
				...validated,
				...(committedNodeId ? { targetNodeId: committedNodeId } : {}),
			}, {
				committedNodeId,
				now,
			});

			registry.set(updated.id, updated);
			return {
				session: updated,
				verdict: updated.verdict!,
				...(committedNodeId ? { committedNodeId } : {}),
				epistemicRecord,
			};
		},
	};
}

export const arenaService = createArenaService({
	graphStore: stores.graphStore,
	settingsStore: stores.settingsStore,
	sessionRegistry: defaultArenaRegistry,
});

export async function arenaResponse(
	req: Request,
	service: ReturnType<typeof createArenaService> = arenaService,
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
	const payload = body as Partial<ArenaApiRequest> & { text?: string };
	try {
		if (payload.action === "start") {
			return Response.json(await service.start(payload as ArenaStartRequest));
		}
		if (payload.action === "interrogate") {
			const question =
				typeof payload.question === "string"
					? payload.question
					: typeof payload.text === "string"
						? payload.text
						: "";
			return Response.json(
				await service.interrogate({
					...(payload as ArenaInterrogateRequest),
					action: "interrogate",
					question,
				}),
			);
		}
		if (payload.action === "verdict") {
			return Response.json(await service.verdict(payload as ArenaVerdictRequest));
		}
		return Response.json(
			{ error: 'Unsupported action; expected "start", "interrogate", or "verdict"' },
			{ status: 400 },
		);
	} catch (error) {
		if (error instanceof ArenaServiceError) {
			return Response.json(
				{ error: error.message, ...(error.details ? { errors: error.details } : {}) },
				{ status: error.status },
			);
		}
		const status = error instanceof Error && "status" in error && typeof error.status === "number" && Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });
	}
}
