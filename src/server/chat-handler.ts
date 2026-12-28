import { teachingPriorities } from "./capture.ts";
import { reviewView } from "./review.ts";
import { capThinkingAtMedium, purposeDefault } from "./model-service-runtime.ts";
import { graphSessionIndex } from "../core/graph.ts";
import { safeTeachingPriorities } from "../core/capture-safety.ts";
import { countUsedProbes, formatProbeBudgetNotice, probeBudgetLimit } from "../agent/tools/probe.ts";
import type { GraphChain } from "../core/contracts/graph.ts";
import type { ReviewItem } from "../core/review.ts";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import {
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
	type AgentBuildOptions,
	type TeachingAgent,
} from "../agent/teacher-agent.ts";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { withQuotaBackup } from "../agent/quota-backup.ts";
import { quotaBackupEngine } from "./quota-backup.ts";
import { connectionBackgroundAllowed as subscriptionBackgroundAllowed, connectionScopeCurrent, isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { nativeSubscriptionError } from "../agent/subscription-stream.ts";
import { chatGPTStreamError } from "../agent/chatgpt-stream.ts";
import { SubscriptionRequestCycle, type SubscriptionDispatchLifecycle } from "../agent/subscription-request-cycle.ts";
import { reconstructRequestCause, sourceLessonContext } from "../core/native-messages.ts";
import { createJobRunner } from "../agent/subagents/runner.ts";
import { createExtractionPipeline } from "../agent/subagents/extraction.ts";
import type { ModelRole } from "../../config.ts";
import {
	deliverJobResult,
	noteSteersDurable,
	reconcileUserSteers,
	registerLiveAgent,
	restoreUncommittedAutomatic,
	setJobRespawn,
	setTurnRunner,
	settleSteers,
	steerLiveChat,
	unregisterLiveAgent,
} from "./jobs.ts";
import { runPiTurn } from "./pi/ui-stream.ts";
import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { collectToolCallIds } from "./pi/call-ids.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { getGraph } from "../core/graph.ts";
import { pregenerateQuickCards } from "./quick-review.ts";
import { readSourceFigure } from "./source-figures.ts";
import { runIllustrate } from "./illustrate.ts";
import { planIllustrations } from "./plan-illustrations.ts";
import { getPluginAgentContributions, getPluginHost } from "./plugins.ts";
import { preparePluginQuestionSubmission, reconcilePluginQuestionCompatibility, type QuestionTypeResolver } from "./plugin-questions.ts";
import { searchAvailable, searchProvider } from "./search.ts";
import { prepareSubmissionImages, prepareSubmissionImageChannels, prepareProblemSubmissionImageChannels, submissionImagePolicyKey } from "./submission-images.ts";
import { preparePluginProblemSubmission, requirePluginProblemTarget, type ProblemTypeResolver } from "./plugin-problems.ts";
import { providerKeyPresent } from "./keys.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import { ANTIGRAVITY_REBUILD_TARGET } from "../agent/antigravity/input.ts";
import { settleAntigravityHeldTurn } from "../agent/antigravity/stream.ts";
import { retireClaudeLiveProcesses } from "../agent/claude-code/live-processes.ts";
import { getCliSessionStore } from "../agent/cli-sessions.ts";
import {
	extractionEnabled,
	graphToolsEnabled,
	resolveConversationSpec,
	resolveGraphLanguage,
	resolveRoleSpec,
	type EffectiveModelSpec,
	type EffectiveSettings,
	type EffectiveSlot,
} from "../core/settings-resolution.ts";
import { modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope, ROLE_SLOT, type ModelSlotName, type ProviderKeyMissing } from "../core/settings.ts";
import { beginTurn, endTurn, isTurnRunning } from "./turn-liveness.ts";
import { claimPreparingTurn, type TurnPreparation } from "./turn-preparation.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { sideConversationEntries } from "../core/side-chat.ts";
import { sideChats, type SideChatService } from "./side-chat.ts";
import { PromptEditConflictError, pruneOrphanedSideThreads, verifyAndPlanPromptEdit } from "../core/prompt-edit.ts";
import { savedSessionMemory } from "./session-query/evidence.ts";
import { sideBudgetRetryDrops, sideContextWindow } from "./side-context-budget.ts";
import { registerTurn, rememberTurnFailure, unregisterTurn } from "./turn-runs.ts";
import { persistTurn, triggerExtraction, TurnPersistenceError } from "./turn-service.ts";
import { storeFileErrorResponse } from "../store/read-file.ts";
import { isPluginHostError } from "./plugin-host.ts";
import { hasProbeDone, hasUnresolvedQuestion, pendingPluginQuestionOf, pluginQuestionCallsOf, questionCallsOf } from "../core/native-messages.ts";
import { samePluginQuestionOccurrence } from "../core/plugin-questions.ts";
import { composeInstructions } from "../agent/teacher-agent.ts";
import { ensureCompacted, kickCompaction, effectiveThresholdTokens, projectedContextTokens, compactionInFlight } from "./compaction.ts";
import { freezeVisitedStations, kickStationMemoryFreeze } from "./lesson-memory.ts";
import { activeCompactionOf, compactionCutIndex, COMPACTION_RESERVE_TOKENS, estimateMessageTokens, estimateTextTokens, estimateTokens, keptIndexFor, pruneOldToolResults } from "../core/compaction.ts";
import { buildMemoryRebuildMessages, deriveStationProgress, formatLessonMemoryBlock, hasLessonMemoryContent, unfrozenVisitedStations } from "../core/lesson-memory.ts";
import { catalogContextLimits, refreshConnectionCatalog } from "./model-catalog.ts";
import { emit } from "../core/events.ts";
import { settledTurnResponse } from "./turn-runs.ts";
import { asAgentMessages, danglingQuestionOf, newMessageId, toLlmMessages, userFacingTextOf, type LhMarkerMessage, type LhMessage } from "../core/native-messages.ts";
import { QUERY_SESSIONS_TOOL, QUESTION_TOOLS } from "../core/pending.ts";
import {
	ChatInputError,
	assertPluginQuestionInputAllowed,
	assertNativeSubmissionTarget,
	inputAppends,
	parseChatInput,
	questionRecoveryAppends,
	resolveImageSubmissionTarget,
	retryDrops,
	type ParsedTurnInput,
	type TurnInput,
} from "../core/input-events.ts";
import { normalizeLessonPacing, steerDelivered } from "../core/contracts.ts";
import { isLessonCompleted, lessonExtractionChunkTokens, type CallUsage, type ChatRecord, type ChatSettings, type LessonPacing } from "../core/contracts.ts";
import { normalizeSketchAnswer } from "../agent/tools/sketch-answer.ts"; // [answers]
import { prefetchStationRecall, recallContextAppends } from "./recall-context.ts"; // [recall]
import { recall } from "./recall.ts"; // [recall]
import {
	awaitPreparedPrediction,
	hasPredictPrep,
	invalidatePredictPrep,
	pendingPrediction,
	predictedAssistant,
	predictedWrongAssistant,
	predictionSnapshot,
	samePredictionSnapshot,
	schedulePredictPrep,
	takePreparedPrediction,
	verifiedPredictionAnswer,
	verifiedWrongPredictionAnswer,
} from "./predict-prep.ts";

/**
 * One chat turn over the server-owned native record. Framework-free (plain
 * Request/Response) so tests can drive it directly with a scripted faux
 * engine — the Next route handler in app/api/chat is a one-line wrapper.
 *
 * THE INPUT-EVENTS CONTRACT (Wave B, owner ruling 2026-09-26): POST /api/chat
 * carries {chatId, input} — one explicit event (text / answer / verdict /
 * continue), never a client transcript. The server owns the record; this
 * module is the TURN COMPOSITION ROOT: it turns the event into native
 * record appends (core/input-events.ts), builds the agent from the record
 * (the record IS the agent state — state.messages = record.messages,
 * continue()), and runs the turn as a background object (pi/ui-stream.ts).
 * Wake-pipeline steers ride the same composition (TurnInput's steer kind).
 *
 * THE SAME COMPOSITION serves both entry points: client requests and the
 * wake pipeline's server-side steers (src/server/jobs.ts) — one code path
 * for write-ahead persistence, turn liveness, and the turn services.
 */

/** Fresh check only at new background-run admission; never cancel a run
 * already in progress when the opt-in is switched off. */
function connectionBackgroundAllowed(provider: string): boolean {
	return subscriptionBackgroundAllowed(provider) && (!isExternalCliProvider(provider) || providerKeyPresent(provider));
}

function isUsingDefaultStrongModel(
	chatSettings: ChatSettings | undefined,
	strong: EffectiveSlot | null,
	teachingDefault?: { provider: string; id: string },
): boolean {
	if (!chatSettings?.model) return true;
	const matchesStrong = Boolean(strong && chatSettings.model.provider === strong.provider && chatSettings.model.id === strong.id);
	const matchesTeaching = Boolean(teachingDefault && chatSettings.model.provider === teachingDefault.provider && chatSettings.model.id === teachingDefault.id);
	return matchesStrong || matchesTeaching;
}

const FAST_CHIP_RE = /\[pacing:fast\]|太细了[·•・\s-]*快进|太慢了[·•・\s-]*快进|^(?:切到速通|加快节奏)/i;
const DEEP_CHIP_RE = /\[pacing:deep\]|这里展开深挖|^(?:展开深挖|切到精学)/i;
const STANDARD_CHIP_RE = /\[pacing:standard\]/i;

/** Recognize mid-lesson pacing chip intents sent from the desktop/mobile composer. */
export function detectPacingChipIntent(input: TurnInput): LessonPacing | undefined {
	if (input.type !== "text") return undefined;
	const text = input.text.trim();
	if (!text) return undefined;
	if (FAST_CHIP_RE.test(text)) return "fast";
	if (DEEP_CHIP_RE.test(text)) return "deep";
	if (STANDARD_CHIP_RE.test(text)) return "standard";
	return undefined;
}

export function pacingChipDirective(intent: LessonPacing | undefined): string | undefined {
	if (intent === "fast") {
		return "[PACING SHIFT -> FAST] The learner clicked '太细了·快进'. Immediately merge remaining routine sub-steps, skip predictions, deliver the core mechanism and failure boundaries concisely, and keep >=2 independent perturbation/application checks across the lesson.";
	}
	if (intent === "deep") {
		return "[PACING SHIFT -> DEEP] The learner clicked '这里展开深挖'. Escalate to deep derivation mode: unpack the first-principles mechanism, underlying assumptions, and edge cases thoroughly at high thinking depth.";
	}
	if (intent === "standard") {
		return "[PACING SHIFT -> STANDARD] Returned to standard 10-15 min micro-lesson pacing (5-7 stations, selective 25%-35% predict).";
	}
	return undefined;
}

function turnHasWrongAnswer(input: TurnInput, messages: readonly LhMessage[]): boolean {
	if (input.type === "answer") {
		return input.answer.correct === false || input.answer.dontKnow === true;
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role === "assistant") break;
		if (message.role === "toolResult" && (message.toolName === "quiz" || message.toolName === "explain")) {
			const details = message.details as { correct?: unknown; dontKnow?: unknown } | null | undefined;
			if (details?.correct === false || details?.dontKnow === true) return true;
		}
	}
	return false;
}

/** Per-turn dynamic L2/L3 engine selection:
 *  - Respects explicit per-chat model swaps away from the default strong slot.
 *  - Prober prefers fast L2 (`cheap` slot, thinking <= medium).
 *  - Teacher lowers routine `high` steps to `medium`, automatically escalating
 *    back to `high` for (1) first `plan_init` tree authoring, (2) wrong answers
 *    needing deep diagnosis, (3) `pacing === "deep"`, or (4) deep-dive chip. */
export function resolveDynamicTurnSpec(args: {
	conversation: EffectiveModelSpec;
	record: ChatRecord;
	effective: EffectiveSettings;
	phase: "prober" | "teacher" | "practice";
	input: TurnInput;
	messages: readonly LhMessage[];
	chipIntent?: LessonPacing;
	l2Spec?: EffectiveModelSpec;
	teachingDefault?: { provider: string; id: string };
	isProviderUsable?: (provider: string) => boolean;
}): { spec: EffectiveModelSpec; slot: ModelSlotName; reason: string } {
	const { conversation, record, effective, phase, input, messages, chipIntent, l2Spec, teachingDefault } = args;
	const isUsable = args.isProviderUsable ?? ((provider: string) => providerKeyPresent(provider));
	const defaultStrong = isUsingDefaultStrongModel(record.settings, effective.models.strong, teachingDefault);

	if (phase === "prober") {
		if (defaultStrong && l2Spec && isUsable(l2Spec.provider)) {
			return {
				spec: {
					provider: l2Spec.provider,
					id: l2Spec.id,
					thinkingLevel: (capThinkingAtMedium(l2Spec.thinkingLevel) ?? "medium") as EffectiveModelSpec["thinkingLevel"],
				},
				slot: "cheap",
				reason: "prober-l2",
			};
		}
		const lowered = capThinkingAtMedium(conversation.thinkingLevel) as EffectiveModelSpec["thinkingLevel"];
		return {
			spec: lowered !== conversation.thinkingLevel ? { ...conversation, thinkingLevel: lowered } : conversation,
			slot: "strong",
			reason: "prober-thinking-cap",
		};
	}

	if (phase === "teacher") {
		const activePacing = normalizeLessonPacing(chipIntent ?? record.settings?.pacing);
		const needsInitialPlan = !record.tree;
		const needsErrorDiagnosis = turnHasWrongAnswer(input, messages);
		const needsDeep = activePacing === "deep" || chipIntent === "deep";
		if (needsInitialPlan || needsErrorDiagnosis || needsDeep) {
			if (chipIntent === "deep" && (conversation.thinkingLevel === "medium" || conversation.thinkingLevel === "low" || conversation.thinkingLevel === undefined)) {
				return {
					spec: { ...conversation, thinkingLevel: "high" },
					slot: "strong",
					reason: "teacher-deep-chip-escalate",
				};
			}
			return {
				spec: conversation,
				slot: "strong",
				reason: needsInitialPlan ? "teacher-plan-init" : needsErrorDiagnosis ? "teacher-wrong-diagnosis" : "teacher-deep",
			};
		}
		if (conversation.thinkingLevel === "high") {
			return {
				spec: { ...conversation, thinkingLevel: "medium" },
				slot: "strong",
				reason: "teacher-routine-medium",
			};
		}
		return { spec: conversation, slot: "strong", reason: "teacher-default" };
	}

	return { spec: conversation, slot: "strong", reason: "practice" };
}

/** Pure upstream prerequisite check: if >=70% of direct upstream graph premises
 *  for the selected nodes already have retrievability >= 0.80, skip redundant probing. */
export function evaluatePremiseGreenLight(
	pickedIds: readonly string[],
	chains: readonly Pick<GraphChain, "premises" | "conclusion">[],
	scheduled: readonly Pick<ReviewItem, "id" | "retrievability">[],
): { upstreamCount: number; greenCount: number; ratio: number; skipRedundantProbe: boolean } {
	if (pickedIds.length === 0) return { upstreamCount: 0, greenCount: 0, ratio: 0, skipRedundantProbe: false };
	const pickedSet = new Set(pickedIds);
	const upstreamIds = new Set<string>();
	for (const chain of chains) {
		if (!pickedSet.has(chain.conclusion)) continue;
		for (const premiseId of chain.premises) {
			if (!pickedSet.has(premiseId)) upstreamIds.add(premiseId);
		}
	}
	if (upstreamIds.size === 0) return { upstreamCount: 0, greenCount: 0, ratio: 0, skipRedundantProbe: false };
	const retrievabilityById = new Map<string, number>();
	for (const item of scheduled) {
		if (typeof item.retrievability === "number" && Number.isFinite(item.retrievability)) {
			retrievabilityById.set(item.id, item.retrievability);
		}
	}
	let greenCount = 0;
	for (const id of upstreamIds) {
		if ((retrievabilityById.get(id) ?? 0) >= 0.80) greenCount++;
	}
	const ratio = greenCount / upstreamIds.size;
	return {
		upstreamCount: upstreamIds.size,
		greenCount,
		ratio,
		skipRedundantProbe: ratio >= 0.70,
	};
}

function pickedGraphContextIds(messages: readonly LhMessage[]): string[] {
	const ids: string[] = [];
	for (const message of messages) {
		if (message.role !== "custom" || message.customType !== "graph-context") continue;
		const props = (message.details as { propositions?: Array<{ id?: unknown }> } | undefined)?.propositions;
		if (!Array.isArray(props)) continue;
		for (const prop of props) {
			if (typeof prop?.id === "string" && prop.id) ids.push(prop.id);
		}
	}
	return [...new Set(ids)];
}

/** Local server-side opening prefetch on turn 1 of a teach/probe session:
 *  eliminates ~18s serial opening tool idling (`list_teaching_priorities` + `list_sessions`)
 *  and checks upstream graph premise green-light status before probing. */
export function buildOpeningPrefetchContext(
	record: ChatRecord,
	deps?: {
		graphToolsOn?: boolean;
		readPriorities?: typeof teachingPriorities;
		readSessions?: () => ReturnType<typeof graphSessionIndex>;
		readChains?: () => GraphChain[];
		readScheduled?: () => ReviewItem[];
	},
): { content: string; skipRedundantProbe: boolean } {
	const pickedIds = pickedGraphContextIds(record.messages);
	const chains = pickedIds.length > 0 ? (deps?.readChains ?? (() => stores.graphStore.readChains()))() : [];
	const scheduled = pickedIds.length > 0 && chains.length > 0
		? (deps?.readScheduled ?? (() => reviewView().scheduled))()
		: [];
	const premiseCheck = evaluatePremiseGreenLight(pickedIds, chains, scheduled);
	const sections: string[] = [];

	if (premiseCheck.skipRedundantProbe) {
		sections.push(
			`[PREMISE GREEN-LIGHT] ${premiseCheck.greenCount}/${premiseCheck.upstreamCount} (${Math.round(premiseCheck.ratio * 100)}%) ` +
			"upstream graph prerequisites for the selected points are already solid (retrievability >= 0.80). " +
			"Skip redundant baseline probing and proceed directly to probe_done (or at most one brief goal check if ambiguous).",
		);
	}

	if (deps?.graphToolsOn !== false) {
		try {
			const priorities = (deps?.readPriorities ?? teachingPriorities)();
			const safe = safeTeachingPriorities(priorities);
			const clusters = "clusters" in safe ? safe.clusters : [];
			const topClusters = clusters.slice(0, 5);
			if (topClusters.length > 0) {
				const summary = JSON.stringify({ notice: safe.notice, clusters: topClusters, ...(clusters.length > 5 ? { omitted: clusters.length - 5 } : {}) }).slice(0, 2500);
				sections.push(`Teaching priorities (preloaded locally): ${summary}`);
			} else {
				sections.push("Teaching priorities (preloaded locally): none open.");
			}
		} catch {
			// Best-effort prefetch; tools remain available if local read fails.
		}
		try {
			const sessions = (deps?.readSessions ?? (() => graphSessionIndex({ chatStore: stores.chatStore, graphStore: stores.graphStore })))();
			if (sessions.length > 0) {
				const lines = sessions.slice(0, 8).map((s, i) =>
					`${i + 1}. ${s.name} (${s.kind}, ${s.propositions} props) — id: ${s.id}`,
				);
				sections.push(`Recent knowledge-graph sessions (preloaded locally, ${sessions.length} total):\n${lines.join("\n")}`);
			} else {
				sections.push("Recent knowledge-graph sessions (preloaded locally): knowledge graph is empty.");
			}
		} catch {
			// Best-effort prefetch.
		}
	}

	if (sections.length === 0) return { content: "", skipRedundantProbe: premiseCheck.skipRedundantProbe };
	return {
		skipRedundantProbe: premiseCheck.skipRedundantProbe,
		content:
			"[PRELOADED OPENING CONTEXT — server local prefetch]\n" +
			"Use the preloaded priorities and graph summary below directly; do NOT waste opening turns calling list_teaching_priorities or list_sessions unless you specifically need a cluster_id or a session's full proposition list.\n\n" +
			sections.join("\n\n"),
	};
}

export function resolvePredictionSpec(
	record: ChatRecord,
	settings = effectiveSettings(),
	l2Spec = purposeDefault("prober"),
	teachingDefault = purposeDefault("teaching"),
	isUsable = (provider: string) => providerKeyPresent(provider) && connectionBackgroundAllowed(provider),
): { spec: EffectiveModelSpec; slot: ModelSlotName } | undefined {
	const conversation = resolveConversationSpec(record.settings, settings.models.strong);
	if (!settings.agent.predictPrep || settings.agent.tools.explain || !conversation) return undefined;
	if (l2Spec && isUsingDefaultStrongModel(record.settings, settings.models.strong, teachingDefault) && isUsable(l2Spec.provider)) {
		return {
			spec: {
				provider: l2Spec.provider,
				id: l2Spec.id,
				thinkingLevel: capThinkingAtMedium(l2Spec.thinkingLevel) as EffectiveModelSpec["thinkingLevel"],
			},
			slot: "cheap",
		};
	}
	if (!connectionBackgroundAllowed(conversation.provider)) return undefined;
	const lowered = capThinkingAtMedium(conversation.thinkingLevel) as EffectiveModelSpec["thinkingLevel"];
	return {
		spec: lowered !== conversation.thinkingLevel ? { ...conversation, thinkingLevel: lowered } : conversation,
		slot: "strong",
	};
}

function predictionEngine(record: ChatRecord): PiEngine | undefined {
	const resolved = resolvePredictionSpec(record);
	if (!resolved) return undefined;
	try { return piEngineForSpec(resolved.spec, true, undefined, retentionForSlot(resolved.slot)); }
	catch { return undefined; }
}

export function ensureQuestionPreparation(record: ChatRecord): void {
	if (isTurnRunning(record.id)) return;
	const prediction = pendingPrediction(record);
	if (prediction && !hasPredictPrep(record.id, prediction.toolCallId)) kickQuestionPreparation(record);
}

function kickQuestionPreparation(record: ChatRecord): void {
	if (!danglingQuestionOf(record.messages)) return;
	void prefetchStationRecall(record).catch((error: unknown) => {
		console.warn("[recall] station prefetch failed:", error instanceof Error ? error.name : typeof error);
	});
	const prediction = pendingPrediction(record);
	const engine = prediction ? predictionEngine(record) : undefined;
	if (!prediction || !engine) return;
	schedulePredictPrep(record, prediction, engine, () => {
		const fresh = stores.chatStore.getChat(record.id);
		const pending = fresh && pendingPrediction(fresh);
		const freshEngine = pending && predictionEngine(fresh);
		return pending && freshEngine ? predictionSnapshot(fresh, pending, freshEngine) : undefined;
	}, () => !isTurnRunning(record.id) && !compactionInFlight(record.id));
}

const QUESTION_NUDGE = "请直接调用对应的出题工具给出刚才提到的题目，无需重复讲解正文。若本课或本站已讲完，正在等学员自由提问，简短说明即可。";
const QUESTION_CLOSERS = new Set([...QUESTION_TOOLS, "problem", "conclude", "probe_done"]);
const EXPLICIT_QUESTION_LEAD = /(?:(?:开讲前|进入下一站前|下面|接下来|下一道|用一道|用这道|来做(?:一道|个))[^。！？\n]{0,80}(?:配对题|题|检验|检查|预测|预判)|先判断下面这个场景|(?:let.s|next|following).{0,70}(?:quiz|check|question|prediction))[。！？:：…]*$/is;
const FREE_QUESTIONS_CLOSE = /(?:本课|本节|本站|今天).{0,12}(?:讲完|结束|到这里|到此)|(?:有(?:什么|任何)问题|可以自由提问)|(?:that concludes|wraps up|any questions)/i;

export function turnFollowsLearnerAnswer(input: TurnInput, messages: readonly LhMessage[]): boolean {
	switch (input.type) {
		case "answer":
		case "plugin-question-answer":
		case "thinking":
		case "plugin-problem-submission":
		case "retry-question":
			return true;
		case "retry":
		case "continue":
			for (let i = messages.length - 1; i >= 0; i--) {
				const message = messages[i]!;
				const customType = message.role === "custom" ? message.customType as string : undefined;
				if (message.role === "custom" && customType !== "thinking" && customType !== "plugin-problem-submission") continue;
				if (message.role === "toolResult") {
					return (QUESTION_TOOLS as readonly string[]).includes(message.toolName) ||
						(message.details as { kind?: unknown } | undefined)?.kind === "plugin-question";
				}
				return message.role === "custom" && (customType === "thinking" || customType === "plugin-problem-submission");
			}
			return false;
		default:
			return false;
	}
}

export function lessonQuestionNudge(record: ChatRecord, message: AssistantMessage, allowProgressFallback: boolean): boolean {
	if (message.stopReason !== "stop") return false;
	const prose = userFacingTextOf(message.content).join("\n").trim();
	if (!prose) return false;
	const tail = prose.slice(-250);
	if (EXPLICIT_QUESTION_LEAD.test(tail)) return true;
	if (!allowProgressFallback || !record.tree?.nodes.length || FREE_QUESTIONS_CLOSE.test(tail)) return false;
	const progress = deriveStationProgress(record.tree, record.messages);
	return Boolean(progress?.nodes.some((node) => node.status !== "visited"));
}

function settlementErrorText(error: unknown): string {
	if (error instanceof TurnPersistenceError && error.cause !== undefined) {
		return `${error.message}（原始错误：${settlementErrorText(error.cause)}）`;
	}
	return error instanceof Error ? error.message : String(error);
}

function turnErrorResponse(error: unknown, status = 500, message = settlementErrorText(error)): Response {
	return storeFileErrorResponse(error) ?? Response.json({ error: message }, {
		status: isPluginHostError(error) ? error.status : status,
	});
}

const jobRunner = createJobRunner({
	chatStore: stores.chatStore,
	jobStore: stores.jobStore,
	deliver: deliverJobResult,
	// BYOK: resolve the role override and slot fresh per job, including
	// the cheap role default. An empty chain is refused by the runner.
	engineFor: (role) =>
		resolveEngine(role),
	// Key-presence gate (provider-key interlude, 2026-09-25): the runner
	// reads the resolved engine's provider and asks THIS check (the agent
	// layer may not read the key store); a missing key refuses the spawn
	// with the 503-envelope family instead of dying mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
	// Search port wave (2026-09-20): the researcher's web_search runs on the
	// injected port — resolved FRESH per job (key rotations land immediately).
	// null = honestly unavailable; the dispatch-level drop (below) uses the
	// same signal so keyless servers never see the research tool at all.
	searchProvider,
});
/** The app's ONE extraction pipeline instance — both front doors share it:
 *  quiz-triggered session runs (turn-service) and notes imports
 *  (/api/graph/import) hit the same single-flight registry. */
export const extraction = createExtractionPipeline({
	indexNotesSource: async (id, filePath, text) => {
		const { indexImportedGraphSource } = await import("./graph-source.ts");
		return indexImportedGraphSource(id, filePath, text);
	},
	...stores,
	// [i18n] Resolve the effective graph language ("auto" -> interface language -> "en") for each extraction/audit stage.
	getPropositionLanguage: () => {
		const eff = effectiveSettings();
		return resolveGraphLanguage(eff.graph.propositionLanguage, eff.appearance.language);
	},
	// Resolve fresh per stage, using strong when cheap is unpicked. The
	// pipeline reports an empty chain with ModelsNotConfiguredError.
	engineFor: (role) =>
		resolveEngine(role),
	// Key-presence gate (provider-key interlude, 2026-09-25): same check
	// the job runner gets — a stage engine whose provider key is gone
	// refuses BEFORE any batch runs (the typed throw), never mid-run.
	providerKeyMissing: (provider, tier) =>
		providerKeyPresent(provider) ? null : providerKeyMissingEnvelope(provider, [tier]),
});


// Wake-pipeline wiring (contracts.ts "THE ASYNC PROTOCOL" §4): the pipeline
// delivers its steers through THIS composition root (one event: the steer
// marker, appended natively under the turn claim), and crash recovery
// re-spawns orphaned sub-agent loops through THIS runner.
setTurnRunner(async (chatId, input) => {
	const res = await handleChatInput(chatId, input);
	// Drive the stream to completion server-side — nobody else will read it,
	// and onFinish (persist, extraction, endTurn) only runs when it drains.
	await res.arrayBuffer().catch(() => undefined);
	return res.status;
});
/** Read fresh before each job or stage so saved picks take effect there. */
function resolveEngine(role: ModelRole): PiEngine | undefined {
	const spec = resolveRoleSpec(role, stores.settingsStore.readSettings());
	return spec ? piEngineForSpec(spec, true, undefined, retentionForSlot(ROLE_SLOT[role])) : undefined;
}

/** Slot policy is independent of model overrides. Read fresh per operation,
 * including parked conversations, background loops and compaction. */
function retentionForSlot(slot: ModelSlotName) {
	return () => stores.settingsStore.readSettings()?.models?.[slot]?.cacheRetention;
}

setJobRespawn((jobId) => void jobRunner.runJob(jobId));
// The learner-filesystem policy (file-access wave): every tool registry is
// built in this composition root, so the seam is installed here — the
// tools read it fresh per call (allowed folders + the app's private paths).
setFileAccessPolicy(fileAccessPolicy);

function lastSuccessfulAssistantModel(messages: readonly LhMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role !== "assistant") continue;
		const a = m as AssistantMessage;
		if (a.stopReason === "error" || a.stopReason === "aborted") continue;
		if (a.provider && a.model && a.provider !== "synthetic") return `${a.provider}:${a.model}`;
	}
	return null;
}

/** Fit picked points into the space left by the live conversation. Only the
 * transient message content is shortened; the record and card keep all picks. */
export function fitGraphContext(
	messages: readonly LhMessage[], budget: number, systemPromptTokens: number, model?: PiEngine["model"],
): readonly LhMessage[] {
	const compaction = activeCompactionOf(messages);
	const start = compaction ? keptIndexFor(messages, compaction) : 0;
	const marker = messages.find((message, i) => i >= start && message.role === "custom" && message.customType === "graph-context");
	if (!marker || marker.role !== "custom") return messages;
	const rest = messages.map((message) => message === marker ? { ...marker, content: "" } : message);
	const available = budget - systemPromptTokens - estimateTokens(toLlmMessages(asAgentMessages(rest)), model);
	if (estimateMessageTokens(marker) <= available) return messages;
	const note = "\n[Additional selected knowledge points are saved in the session.]";
	const chars = Math.max(0, available * 4);
	const cut = marker.content.lastIndexOf("\n", chars - note.length);
	const content = cut > 0 ? marker.content.slice(0, cut).trimEnd() + note : chars >= note.length ? note.trim() : "…";
	return messages.map((message) => message === marker ? { ...marker, content } : message);
}

/** The route-facing entry: parse {chatId, input} and run one turn. */
export async function handleChatRequest(
	req: Request,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
	appendRecall: typeof recallContextAppends = recallContextAppends, // [recall] IO seam, like the injected agent factory.
): Promise<Response> {
	let body: { chatId?: unknown; input?: unknown };
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const chatId = typeof body.chatId === "string" ? body.chatId : "";
	if (!chatId) return Response.json({ error: "Unknown chat" }, { status: 404 });
	let input: ParsedTurnInput;
	try {
		input = parseChatInput(body.input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}
	return handleChatInput(chatId, input, buildAgent, sideContext, appendRecall, req.signal).catch((error) => turnErrorResponse(error));
}

/**
 * The turn composition: one input event → native record appends → one
 * agent turn as a background object. Also the wake pipeline's entry
 * (TurnInput's steer kind appends the marker under the same claim).
 */
export async function handleChatInput(
	chatId: string,
	requestedInput: ParsedTurnInput,
	buildAgent?: (opts: AgentBuildOptions & { teaching: boolean }) => TeachingAgent,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
	appendRecall: typeof recallContextAppends = recallContextAppends, // [recall]
	signal?: AbortSignal,
): Promise<Response> {
	if (requestedInput.type !== "text") await reconcilePluginQuestionCompatibility(stores.chatStore, chatId);
	const initialRecord = stores.chatStore.getChat(chatId);
	if (!initialRecord) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}
	let record = initialRecord;

	const capturedSession = { createdAt: record.createdAt, kind: record.kind };
	let input: TurnInput;
	try {
		input = resolveImageSubmissionTarget(record, requestedInput);
		assertPluginQuestionInputAllowed(record.messages, input);
		if (input.type !== "steers") assertNativeSubmissionTarget(record.messages, input);
		if (input.type === "plugin-problem-submission") requirePluginProblemTarget(record, input);
		if (input.type === "plugin-question-answer") {
			const pending = pendingPluginQuestionOf(record.messages);
			if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence))
				throw new ChatInputError("This question is no longer pending. Sync the saved session before trying again.");
		}
	}
	catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	const freshSubmission = input.type === "text" || input.type === "thinking" || input.type === "answer" || input.type === "plugin-question-answer" || input.type === "plugin-problem-submission";
	if ((input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && isTurnRunning(chatId))
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	let questionResolver: QuestionTypeResolver | undefined;
	let problemResolver: ProblemTypeResolver | undefined;
	if (input.type === "plugin-problem-submission") {
		try {
			const host = await getPluginHost();
			problemResolver = (pluginId, typeId, version) => host.resolveProblemType(pluginId, typeId, version);
		} catch (error) { return turnErrorResponse(error); }
	}
	if (input.type === "plugin-question-answer") {
		try {
			const host = await getPluginHost();
			questionResolver = (pluginId, typeId, version) => host.resolveQuestionType(pluginId, typeId, version);
		} catch (error) { return turnErrorResponse(error); }
	}

	// Refuse an ineligible Retry before catalog refresh, compaction, or any
	// turn/write effects. Revalidate after the awaited gates below too.
	if (input.type === "retry") {
		try {
			retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	if (input.type === "retry-question") {
		try { questionRecoveryAppends(record.messages, input); }
		catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	if (input.type === "edit-prompt") {
		if (isTurnRunning(chatId) || compactionInFlight(chatId)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		try {
			verifyAndPlanPromptEdit(record.messages, input);
		} catch (err) {
			if (err instanceof PromptEditConflictError) return Response.json({ error: err.message }, { status: 409 });
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// THE UNIVERSAL TURN GATE (BYOK, owner, 2026-09-22): a turn needs the
	// CONVERSATION chain — the chat's own model override over the strong
	// slot — and there is no factory floor; when both are empty the turn
	// refuses honestly with the machine-readable 503 envelope (new sessions
	// and continuing ones alike — wake-pipeline turns ride this same path).
	// Placement is deliberate: BEFORE beginTurn (no liveness effects), the
	// write-ahead persist (nothing durable changes), and every downstream
	// resolution (jobs/extraction gate per-need on their own tiers).
	const chipIntent = record.kind === "practice" ? undefined : detectPacingChipIntent(input);
	const chipDirective = pacingChipDirective(chipIntent);
	if (chipIntent !== undefined && record.settings?.pacing !== chipIntent) {
		const updatedSettings: ChatSettings = { ...record.settings, pacing: chipIntent };
		stores.chatStore.saveSettings(chatId, updatedSettings);
		record = { ...record, settings: updatedSettings };
	}

	const effective = effectiveSettings();
	const conversation = resolveConversationSpec(record.settings, effective.models.strong);
	if (!conversation) {
		const envelope = modelsNotConfigured(["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	const prediction = input.type === "answer" ? pendingPrediction(record) : undefined;
	const prepEngine = prediction && !compactionInFlight(chatId) ? predictionEngine(record) : undefined;
	const prepSnapshot = prediction && prepEngine ? predictionSnapshot(record, prediction, prepEngine) : undefined;
	let verified = prediction && input.type === "answer" ? verifiedPredictionAnswer(record, prediction, input.answer) : undefined;
	let ready = prepSnapshot ? takePreparedPrediction(prepSnapshot) : undefined;
	if (!ready && prepSnapshot && verified) {
		ready = await awaitPreparedPrediction(prepSnapshot, 25_000, signal);
		if (signal?.aborted) return new Response(null, { status: 499 });
		if (ready && input.type === "answer") {
			const fresh = stores.chatStore.getChat(chatId);
			if (!fresh) return Response.json({ error: "Unknown chat" }, { status: 404 });
			record = fresh;
			const pending = pendingPrediction(record);
			const engine = pending && predictionEngine(record);
			if (!pending || !engine || !samePredictionSnapshot(prepSnapshot, predictionSnapshot(record, pending, engine))) ready = undefined;
			else verified = verifiedPredictionAnswer(record, pending, input.answer);
		}
	} else if (!ready) invalidatePredictPrep(chatId);
	if (ready && prepEngine && prediction && input.type === "answer") {
		const verifiedWrong = !verified && ready.onTopWrong
			? verifiedWrongPredictionAnswer(record, prediction, input.answer, ready.onTopWrong)
			: undefined;
		const matchedAnswer = verified ?? verifiedWrong;
		if (matchedAnswer) {
			const answer = inputAppends(record, { ...input, answer: matchedAnswer });
			const afterAnswer = [...record.messages, ...answer];
			if (!hasUnresolvedQuestion(afterAnswer) && beginTurn(chatId)) {
				try {
					const reply = verified
						? predictedAssistant(prepEngine, ready)
						: predictedWrongAssistant(prepEngine, ready.onTopWrong!);
					stores.chatStore.saveMessages(chatId, [...afterAnswer, reply]);
					if (prepEngine.model.provider === CLAUDE_CODE_PROVIDER) retireClaudeLiveProcesses(chatId);
					if (prepEngine.model.provider === ANTIGRAVITY_PROVIDER) {
						// Only the original quiz belongs to the CLI. Its answer and the
						// prepared follow-up remain in the next turn's unsynced transcript.
						void settleAntigravityHeldTurn({ sessionId: chatId, toolCallIds: [prediction.toolCallId] });
					}
				} finally { endTurn(chatId); }
				const saved = stores.chatStore.getChat(chatId);
				if (saved) kickQuestionPreparation(saved);
				return settledTurnResponse(chatId);
			}
		}
	}

	const turnPhase: "prober" | "teacher" | "practice" = record.kind === "practice"
		? "practice"
		: hasProbeDone(record.messages)
			? "teacher"
			: "prober";
	const l2Spec = turnPhase === "prober" ? purposeDefault("prober") : undefined;
	const teachingDefault = purposeDefault("teaching");
	const dynamicTurn = resolveDynamicTurnSpec({
		conversation,
		record,
		effective,
		phase: turnPhase,
		input,
		messages: record.messages,
		chipIntent,
		l2Spec,
		teachingDefault,
		isProviderUsable: (provider) => providerKeyPresent(provider) && (!isSubscriptionProvider(provider) || connectionBackgroundAllowed(provider)),
	});
	const activeSpec = dynamicTurn.spec;
	const activeSlot = dynamicTurn.slot;

	// THE KEY-PRESENCE GATE (provider-key interlude, owner, 2026-09-25): a
	// pinned model is not enough — its PROVIDER's key must be present, or
	// the turn dies mid-stream masked to a generic error. Truth is env-first
	// (providerKeyPresent reads what pi-ai would read at request time), so
	// an env-shadowed key passes. Same placement discipline as the models
	// gate: BEFORE beginTurn (no liveness effects) and the write-ahead
	// persist (nothing durable changes); wake-pipeline turns ride the same
	// path. The affected tier is strong — the conversation chain's own tier
	// (a chat.model override still resolves through it).
	if (isSubscriptionProvider(activeSpec.provider)) {
		try { await refreshConnectionCatalog(activeSpec.provider); }
		catch (error) {
			const message = settlementErrorText(error);
			return turnErrorResponse(error, 503, activeSpec.provider === "chatgpt" ? chatGPTStreamError(message) : nativeSubscriptionError(activeSpec.provider, message));
		}
		if (input.type === "steers" && !connectionBackgroundAllowed(activeSpec.provider)) {
			return Response.json({ error: "Background use is off for this connection. Automatic follow-up remains deferred in its queue." }, { status: 403 });
		}
	}
	if (!providerKeyPresent(activeSpec.provider)) {
		const envelope = providerKeyMissingEnvelope(activeSpec.provider, ["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	// THE COMPACTION GATE (owner round 14, 2026-10-05 — the structural
	// ruling: NOTHING model-facing for this chat interleaves with a
	// running compaction): await any in-flight compaction (the settle
	// kick usually finished inside the learner's answer pause), and if
	// the record is STILL over threshold, compact synchronously — this
	// request waits. Skipped under tests (the extraction precedent);
	// placement mirrors the BYOK/key gates — BEFORE appends and
	// beginTurn, no liveness effects — and the record re-reads after
	// because compaction appends the marker.
	const callPurpose = { background: input.type === "steers" || (input.type === "continue" && reconstructRequestCause(record.messages) !== "foreground") };
	let requestCycle: SubscriptionRequestCycle | undefined;
	const tentativeSideIds = new Set<string>();
	const admittedSideIds = new Set<string>();
	let preparedSideIds = new Set<string>();
	const admitSideContext = () => { for (const id of preparedSideIds) admittedSideIds.add(id); };
	const lifecycle: SubscriptionDispatchLifecycle = {
		captured: (scope) => requestCycle?.captured(scope),
		beforeDispatch: (scope) => { requestCycle?.beforeDispatch(scope); admitSideContext(); },
		noDispatch: (kind) => requestCycle?.noDispatch(kind),
	};
	let conversationEngine: PiEngine;
	let compactionEngine: PiEngine;
	try {
		conversationEngine = piEngineForSpec(activeSpec, () => callPurpose.background, lifecycle, retentionForSlot(activeSlot));
		compactionEngine = piEngineForSpec(activeSpec, true, undefined, retentionForSlot(activeSlot));
	}
	catch (error) {
		const message = settlementErrorText(error);
		return turnErrorResponse(error, 503, activeSpec.provider === "chatgpt" ? chatGPTStreamError(message)
			: isSubscriptionProvider(activeSpec.provider) ? nativeSubscriptionError(activeSpec.provider, message) : message);
	}
	const capturedPolicy = submissionImagePolicyKey(conversationEngine);
	const capturedConversation = JSON.stringify(conversation);
	try {
		switch (input.type) {
			case "text": case "thinking":
				input = { ...input, images: await prepareSubmissionImages(input.images, conversationEngine) };
				break;
			case "answer":
				input = { ...input, answer: { ...input.answer, images: await prepareSubmissionImageChannels(input.answer.images, conversationEngine) } };
				break;
			case "plugin-problem-submission":
				input = { ...input, images: await prepareProblemSubmissionImageChannels(input.images, conversationEngine) };
				break;
			case "plugin-question-answer":
				input = { ...input, images: await prepareSubmissionImageChannels(input.images, conversationEngine) };
				break;
		}
	} catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}
	const modelIdForCompaction = `${conversationEngine.model.provider}:${conversationEngine.model.id}`;
	const contextWindow = catalogContextLimits().get(modelIdForCompaction)
		?? (conversationEngine.model.provider !== CLAUDE_CODE_PROVIDER ? conversationEngine.model.contextWindow : undefined);
	const thresholdTokens = effectiveThresholdTokens(effective.compaction?.thresholdTokens, contextWindow);
	const composedPromptText = composeInstructions(
		record.kind === "practice" ? "practice" : "teacher",
		undefined,
		record.language,
		effective.agent.tools[QUERY_SESSIONS_TOOL] !== false,
	);
	const systemPromptTokens = estimateTextTokens(composedPromptText);
	const estimateModel = effective.compaction.includeReasoning ? conversationEngine.model : undefined;
	const contextBudget = (messages: readonly LhMessage[]) => {
		const live = messages.filter((message) => (message as { role: string }).role !== "system");
		// Hard admission is not the compaction trigger. CLI capacity comes from
		// this request's latest matching session report, never catalog placeholders.
		// Re-resolve at every gate: new responses/compaction can invalidate it.
		// Retry's transient SDK prefix omits ALL tail failures. Keep the saved
		// history in the metadata-only view so omission cannot revive a report
		// invalidated by a genuine provider failure. New live responses win.
		const saved = activeSpec.provider === CLAUDE_CODE_PROVIDER ? stores.chatStore.getChat(chatId)?.messages ?? [] : [];
		const savedIds = new Set(saved.map((message) => message.id));
		const reportHistory = saved.length ? [...saved, ...live.filter((message) => !savedIds.has(message.id))] : live;
		const window = sideContextWindow(reportHistory, conversationEngine.model, contextWindow, input.type === "retry");
		return window === undefined ? undefined : Math.max(1, window - Math.min(COMPACTION_RESERVE_TOKENS, conversationEngine.model.maxTokens));
	};
	const fitGraphContextForTurn = (messages: readonly LhMessage[]) =>
		fitGraphContext(pruneOldToolResults(messages), contextBudget(messages) ?? thresholdTokens, systemPromptTokens, estimateModel);
	const fitsSideContext = (messages: readonly LhMessage[]) => {
		const live = messages.filter((message) => (message as { role: string }).role !== "system");
		return projectedContextTokens(live, systemPromptTokens, estimateModel) <= (contextBudget(live) ?? Infinity);
	};
	const beforeCompaction = record.messages;
	const isAntigravity = activeSpec.provider === ANTIGRAVITY_PROVIDER;
	const isClaudeCode = activeSpec.provider === CLAUDE_CODE_PROVIDER;
	const existingClaudeCursor = isClaudeCode && input.type !== "retry"
		? getCliSessionStore().get("claude-code", chatId)
		: undefined;
	const previousAssistantModel = lastSuccessfulAssistantModel(record.messages);
	const isModelSwitch = Boolean(previousAssistantModel && previousAssistantModel !== modelIdForCompaction);
	const isClaudeColdRebuild = isClaudeCode && (!existingClaudeCursor || !existingClaudeCursor.model.includes(conversationEngine.model.id));
	const hasSubstantialHistory = record.messages.length >= 12 || unfrozenVisitedStations(record).length > 0;
	const needsMemoryRebuild = (isModelSwitch || isClaudeColdRebuild) && hasSubstantialHistory && (
		hasLessonMemoryContent(record) || unfrozenVisitedStations(record).length > 0
	);
	if (input.type !== "edit-prompt" && needsMemoryRebuild && process.env.NODE_ENV !== "test" && unfrozenVisitedStations(record).length > 0) {
		await freezeVisitedStations(
			{
				chatStore: stores.chatStore,
				engine: compactionEngine,
				modelId: modelIdForCompaction,
				canStart: () => !isTurnRunning(chatId) && connectionBackgroundAllowed(conversation.provider),
			},
			chatId,
			{ maxLlmStations: 0, deterministicFallback: true },
		);
		record = stores.chatStore.getChat(chatId) ?? record;
	}
	const compactedThisTurn = input.type === "edit-prompt" ? false : await ensureCompacted(
		{
			chatStore: stores.chatStore,
			engine: compactionEngine,
			canStart: () => !isTurnRunning(chatId) && connectionBackgroundAllowed(conversation.provider),
			modelId: modelIdForCompaction,
			kind: record.kind === "practice" ? "practice" : hasProbeDone(record.messages) ? "teach" : "probe",
			includeReasoning: effective.compaction.includeReasoning,
			thresholdTokens,
			...(isAntigravity ? { summarizeMaxBytes: ANTIGRAVITY_REBUILD_TARGET } : contextWindow ? { summarizeMaxBytes: Math.max(48_000, Math.floor(contextWindow * 2.2)) } : {}),
			systemPromptTokens,
			projectMessages: (current) => {
				try {
					if (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") {
						// The processed result does not exist yet. Count only saved
						// history + raw side cargo, never a guessed result or an early
						// plugin callback. The exact assembled request is checked later.
						if (input.type === "plugin-question-answer") {
							const pending = pendingPluginQuestionOf(current.messages);
							if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence)) return current.messages;
							if (questionCallsOf(current.messages).length || pluginQuestionCallsOf(current.messages).some(call =>
								(call.status === "answerable" || call.status === "unreadable") && !samePluginQuestionOccurrence(call.occurrence, pending.occurrence))) return current.messages;
						} else {
							requirePluginProblemTarget(current, input);
							if (hasUnresolvedQuestion(current.messages)) return current.messages;
						}
						const updates = sideConversationEntries({ messages: current.messages, sideChats: sideContext.snapshot(chatId) });
						return updates.length ? [...current.messages, ...updates] : current.messages;
					}
					const next = input.type === "steers" ? input.steers.filter((entry) => !steerDelivered(current.messages, entry.id)) : inputAppends(current, input);
					const after = [...current.messages, ...next];
					if (hasUnresolvedQuestion(after)) return current.messages;
					const updates = sideConversationEntries({ messages: current.messages, sideChats: sideContext.snapshot(chatId) }, after);
					if (!updates.length) return current.messages;
					const projected = [...current.messages, ...(next[0]?.role === "toolResult" ? [...next, ...updates] : [...updates, ...next])];
					const omitted = input.type === "retry" ? retryDrops(current.messages) : new Set<string>();
					return projected.filter((message) => !omitted.has(message.id));
				} catch (error) {
					if (error instanceof ChatInputError) return current.messages; // normal input validation follows the gate
					throw error;
				}
			},
		},
		chatId,
	);
	let pluginContributions: AgentBuildOptions["pluginContributions"];
	if (!buildAgent) {
		try { pluginContributions = await getPluginAgentContributions(); }
		catch (error) {
			// Plugin startup failures must not make the native lesson unusable.
			console.error("[plugins] Agent contributions unavailable:", error);
		}
	}
	const compactedRecord = stores.chatStore.getChat(chatId);
	if (!compactedRecord) return Response.json({ error: "Unknown chat" }, { status: 404 });
	record = compactedRecord;
	// Final admission seam: every image/preflight await is over. Resolve via
	// the SAME conversation chain, never a parallel role catalog. No await
	// may intervene before the save-only write or beginTurn/write below.
	const staleSubmission = () => Response.json({ code: "submission-stale", error: "The submission target or selected model changed. Your input has been kept." }, { status: 412 });
	const submissionIsCurrent = (checkModel = true) => {
		if (!freshSubmission) return true;
		if (record.createdAt !== capturedSession.createdAt || record.kind !== capturedSession.kind) return false;
		try {
			if (checkModel) {
				const latestEffective = effectiveSettings();
				const spec = resolveConversationSpec(record.settings, latestEffective.models.strong);
				if (!spec || JSON.stringify(spec) !== capturedConversation) return false;
				const checkedTurn = resolveDynamicTurnSpec({
					conversation: spec,
					record,
					effective: latestEffective,
					phase: turnPhase,
					input,
					messages: record.messages,
					chipIntent,
					l2Spec: turnPhase === "prober" ? purposeDefault("prober") : undefined,
					teachingDefault: purposeDefault("teaching"),
					isProviderUsable: (provider) => providerKeyPresent(provider) && (!isSubscriptionProvider(provider) || connectionBackgroundAllowed(provider)),
				});
				const checked = piEngineForSpec(checkedTurn.spec, () => callPurpose.background, lifecycle, retentionForSlot(checkedTurn.slot));
				if (submissionImagePolicyKey(checked) !== capturedPolicy || checked.level !== conversationEngine.level) return false;
			}
			assertPluginQuestionInputAllowed(record.messages, input);
			if (input.type !== "steers") assertNativeSubmissionTarget(record.messages, input);
			if (input.type === "plugin-problem-submission") requirePluginProblemTarget(record, input);
			if (input.type === "plugin-question-answer") {
				const pending = pendingPluginQuestionOf(record.messages);
				if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence)) return false;
			}
		} catch { return false; }
		return true;
	};
	if (!submissionIsCurrent()) return staleSubmission();
	// Recompute Retry eligibility on current truth, still before beginTurn.
	// A compaction marker or another writer may have landed during awaits.
	// These omissions affect ONLY the agent context, never the saved record.
	let retryOmissions = new Set<string>();
	if (input.type === "retry") {
		try {
			const selfCompactedDrops = compactedThisTurn
				&& record.messages.length > beforeCompaction.length
				&& beforeCompaction.every((message, index) => message.id === record.messages[index]?.id)
				&& record.messages.slice(beforeCompaction.length).every((message) => message.role === "custom" && message.customType === "compaction")
				? retryDrops(beforeCompaction)
				: undefined;
			retryOmissions = selfCompactedDrops ?? sideBudgetRetryDrops(beforeCompaction, record.messages) ?? retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	// The input's native appends (pure; the honest 400 for an answer with no
	// pending question call). Computed BEFORE beginTurn so a refused input
	// leaves no liveness effects; read against the CURRENT record. Wave C:
	// the idle wake carries EVERY queued marker (steerDelivered filters a
	// re-fire of an already-landed one) - with claimSteers gone, this wake
	// input is the only steer appender; in-run delivery rides pi's own
	// follow-up queue and never builds an input event at all.
	let preparation: TurnPreparation | undefined;
	let turnClaimed = false;
	let handedOff = false;
	let inputSaved = false;
	const releaseOwnership = () => {
		if (preparation) preparation.finish();
		else { endTurn(chatId); unregisterTurn(chatId); }
	};
	// The entire owned region includes grading, persistence and construction.
	// Every pre-handoff exit closes waiting views and releases its own claim.
	try {
	let appends;
	try {
		if (input.type === "answer") await normalizeSketchAnswer(input.answer); // [answers]
		assertPluginQuestionInputAllowed(record.messages, input);
		// A competing preflight can start compaction during the contribution
		// await above. No await separates this structural check from ownership
		// or the save-only sibling branch below.
		if (compactionInFlight(chatId))
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		if ((input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && isTurnRunning(chatId))
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		if (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") {
			const questionSubmission = input.type === "plugin-question-answer" ? preparePluginQuestionSubmission({ id: chatId, messages: record.messages }, input, questionResolver!) : undefined;
			const problemSubmission = input.type === "plugin-problem-submission" ? preparePluginProblemSubmission(record, input, problemResolver!) : undefined;
			const submission = questionSubmission ?? problemSubmission!;
			const work = questionSubmission?.grade ?? problemSubmission?.process;
			if (work) {
				const claim = claimPreparingTurn(chatId);
				if (!claim) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
				preparation = claim;
				turnClaimed = true;
				const outcome = await work(preparation.signal);
				// No captured history may be written after asynchronous plugin processing.
				const current = stores.chatStore.getChat(chatId);
				if (!current || !preparation.isCurrent()) return staleSubmission();
				record = current;
				// Admission pins this submission's model/provider. Later picker
				// changes apply to the next request, not to this accepted work.
				if (!submissionIsCurrent(false)) return staleSubmission();
				preparation.signal.throwIfAborted();
				appends = submission.finish({ id: chatId, kind: record.kind, messages: record.messages }, outcome);
			} else appends = submission.finish({ id: chatId, kind: record.kind, messages: record.messages });
		} else appends = input.type === "steers"
			? input.steers.filter((s) => !steerDelivered(record.messages, s.id))
			: inputAppends(record, input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}

	// THE PARALLEL-QUESTION GATE (owner, 2026-10-03 — the deepseek parallel
	// batch incident): an answer that leaves a SIBLING question dangling
	// defers its wake. The dock advances to the next question (the client's
	// optimistic result + record-changed carry the view); the LAST answer
	// fires the one reaction turn with every result ADJACENT to its calling
	// assistant message — the provider shape law (a tool result appended
	// after an intervening assistant message is rejected, which stranded
	// the sibling question permanently pre-fix). Nothing else can generate
	// while a question dangles (job wakes wait, continuation folds refuse,
	// the composer gates), so adjacency holds by construction.
	if ((input.type === "answer" || input.type === "plugin-question-answer") && hasUnresolvedQuestion([...record.messages, ...appends])) {
		const merged = [...record.messages, ...appends];
		try { stores.chatStore.saveMessages(chatId, merged); inputSaved = true; }
		catch (err) {
			console.error(`[chat ${chatId}] write-ahead persist failed:`, err instanceof Error ? err.name : typeof err);
			return turnErrorResponse(err);
		}
		emit("record-changed", { chatId });
		return settledTurnResponse(); // the cheap terminal — no beginTurn, no turn
	}

	// One turn per chat, ever. A second request while a turn runs means a
	// stale/remounted client raced a live one — letting it through would
	// double-run the teacher and clobber the first turn's persist.
	if (!preparation && !beginTurn(chatId)) {
		console.info(`[chat ${chatId}] turn already in flight — request rejected`);
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}

	turnClaimed = true;
	let editMerged: LhMessage[] | undefined;
	if (input.type === "edit-prompt") {
		if (compactionInFlight(chatId)) {
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		const latestForEdit = stores.chatStore.getChat(chatId);
		if (!latestForEdit) return Response.json({ error: "Unknown chat" }, { status: 404 });
		let editPlan;
		try {
			editPlan = verifyAndPlanPromptEdit(latestForEdit.messages, input);
		} catch (err) {
			if (err instanceof PromptEditConflictError) return Response.json({ error: err.message }, { status: 409 });
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
		record = latestForEdit;
		editMerged = editPlan.messages;
	}
	const answerResult = (appends as LhMessage[]).find((message) => message.role === "toolResult");
	if (
		record.kind !== "practice"
		&& !hasProbeDone(record.messages)
		&& answerResult?.role === "toolResult"
		&& (answerResult.toolName === "probe" || answerResult.toolName === "explain")
	) {
		const usedProbes = countUsedProbes([...record.messages, ...appends]);
		const maxProbes = probeBudgetLimit(record.settings?.pacing);
		answerResult.content.push({ type: "text", text: formatProbeBudgetNotice(usedProbes, maxProbes) });
	}
	const references = await appendRecall(record, appends);
	for (const marker of references) {
		// Preserve the held CLI's assistant → tool-result adjacency.
		if (answerResult?.role === "toolResult" && (marker.details as { recallTrigger?: string }).recallTrigger?.startsWith("station:")) {
			answerResult.content.push({ type: "text", text: marker.content });
		} else {
			appends.push(marker);
		}
	}
	const materialRecord = ready && prepSnapshot ? stores.chatStore.getChat(chatId) : undefined;
	const currentPrediction = materialRecord && pendingPrediction(materialRecord);
	const currentPrepEngine = materialRecord && currentPrediction ? predictionEngine(materialRecord) : undefined;
	if (answerResult?.role === "toolResult" && ready && prepSnapshot && materialRecord && currentPrediction && currentPrepEngine &&
		samePredictionSnapshot(prepSnapshot, predictionSnapshot(materialRecord, currentPrediction, currentPrepEngine))) {
		answerResult.content.push({ type: "text",
			text: "[Pre-prepared station teaching material — optional reference]\n" +
				"Respond directly to the learner's reasoning or misconception first. Reuse this material only if its premises and the learner’s reasoning fit. If they expose a deeper misconception, address it and discard this candidate.\n\n" +
				JSON.stringify(ready) + (references.length ? "\n\nUse the supplied source passages and figure references when pertinent." : ""),
		});
	}

	// Write-ahead persistence: the input's native appends go on disk BEFORE
	// the turn starts - the learner's answer is durable the instant the
	// request arrives, and any remount, second tab, or server crash reads
	// truth instead of the pre-answer record. (Wave C: the wake's markers
	// ride this same write-ahead - the pump de-queued them at fire, so this
	// is the ONLY copy ever appended.)
	// Prospectively check new exchanges from ALL threads for early automatic
	// refusal. This snapshot does not authorize the final assembled request;
	// SDK preparation re-collects live text and validates queued steering too.
	// Only the learner/automatic input is write-ahead. Raw exchanges are
	// already durable in sideChats; their delivery entries join the SDK
	// request at its preparation boundary, and publish only if admitted.
	const merged = editMerged ?? [...record.messages, ...appends];
	// Retry preserves every persisted attempt. Pi needs a non-assistant
	// tail to start continue(), so its temporary history omits the trailing
	// failures only. Count that SAME temporary prefix at settlement, or the
	// retained failures would make persistTurn skip genuinely new output.
	const baseAgentMessages = fitGraphContextForTurn(input.type === "retry" ? merged.filter((m) => !retryOmissions.has(m.id)) : merged);
	// On model switch or CLI cold rebuild where compaction did not just commit a
	// fresh L1+L2 checkpoint, prepend/rebuild with the latest L1 state board + L2
	// station summaries + recent verbatim tail (transiently, without mutating WAL).
	const latestCompaction = activeCompactionOf(baseAgentMessages);
	const needsTransientMemoryHandoff = input.type !== "edit-prompt"
		&& needsMemoryRebuild
		&& !compactedThisTurn
		&& hasLessonMemoryContent(record)
		&& (!latestCompaction
			|| !latestCompaction.content.includes("## L1 课堂状态板")
			|| Boolean(record.memory?.updatedAt && record.memory.updatedAt > latestCompaction.details.at));
	let agentMessages: readonly LhMessage[] = baseAgentMessages;
	if (needsTransientMemoryHandoff) {
		const cut = compactionCutIndex(baseAgentMessages, undefined, estimateModel);
		if (cut > 0 && cut < baseAgentMessages.length) {
			agentMessages = buildMemoryRebuildMessages(record, baseAgentMessages, cut);
		} else {
			const handoffText = formatLessonMemoryBlock(record, { includeHeader: true, includePlanTree: true });
			agentMessages = [
				{
					id: `mem_handoff_${baseAgentMessages.at(-1)?.id ?? "init"}`,
					role: "custom",
					customType: "lesson-memory-handoff",
					content: handoffText,
					display: false,
					details: {},
					timestamp: Date.now(),
				},
				...baseAgentMessages,
			];
		}
	}
	const isOpeningProbeTurn = record.kind !== "practice"
		&& !hasProbeDone(merged)
		&& !record.messages.some((message) => message.role === "assistant");
	const openingPrefetch = isOpeningProbeTurn
		? buildOpeningPrefetchContext(record, { graphToolsOn: graphToolsEnabled(effective) })
		: { content: "", skipRedundantProbe: false };
	if (openingPrefetch.content) {
		const prefetchMarker: LhMarkerMessage = {
			id: `opening_prefetch_${baseAgentMessages.at(-1)?.id ?? "init"}`,
			role: "custom",
			customType: "teacher-continuation",
			content: openingPrefetch.content,
			display: false,
			details: { openingPrefetch: true, skipRedundantProbe: openingPrefetch.skipRedundantProbe },
			timestamp: Date.now(),
		};
		agentMessages = [prefetchMarker, ...agentMessages];
	}
	const stagedAutomatic = isSubscriptionProvider(activeSpec.provider) && input.type === "steers";
	let persistBaseCount = stagedAutomatic ? record.messages.length : agentMessages.length;
	try {
		if (!stagedAutomatic) {
			stores.chatStore.saveMessages(chatId, merged);
			inputSaved = true;
		}
	} catch (err) {
		console.error(`[chat ${chatId}] write-ahead persist failed:`, err instanceof Error ? err.name : typeof err);
		return turnErrorResponse(err);
	}
	if (input.type === "edit-prompt") {
		if (record.sideChats?.length) {
			try {
				const kept = stores.chatStore.updateSideChats(chatId, (threads) => pruneOrphanedSideThreads(threads, merged));
				if (kept && kept.length !== record.sideChats.length) {
					sideChats.stopAll(chatId);
					emit("side-chats-changed", { chatId });
				}
			} catch (sideErr) {
				console.error(`[chat ${chatId}] side-thread prune after edit-prompt failed:`, sideErr instanceof Error ? sideErr.message : sideErr);
			}
		}
		invalidatePredictPrep(chatId);
		getCliSessionStore().delete("antigravity", chatId);
		getCliSessionStore().delete("claude-code", chatId);
		retireClaudeLiveProcesses(chatId);
		emit("record-changed", { chatId });
	}
	// Visibility bookkeeping is not the canonical save. Its failure must
	// neither misreport a saved input as lost nor prevent the turn running.
	try {
		if (!stagedAutomatic) noteSteersDurable(chatId, merged);
	} catch (err) {
		console.error(`[chat ${chatId}] input visibility bookkeeping failed:`, err);
	}

	// MONEY CHANNEL (wave 4): one collector per request, fed by the agent's
	// message_end events. Every model call's usage lands in the chat record's
	// append-only turns log at onFinish — idempotent per turn id.
	const turnUsageId = crypto.randomUUID();
	const usageByModel = new Map<string, CallUsage[]>();
	const collectUsage = (usage: Usage, model: string) => {
		const steps = usageByModel.get(model) ?? [];
		usageByModel.set(model, steps);
		steps.push({
			inputTokens: usage.input,
			outputTokens: usage.output,
			cacheReadTokens: usage.cacheRead,
			cacheWriteTokens: usage.cacheWrite,
			cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
			// Optional in pi's Usage — persisted as 0, never dropped.
			reasoningTokens: usage.reasoning ?? 0,
		});
	};

	// AGENT CONSTRUCTION BRANCH (docs/archive/probe-teach-split.md §2): the transcript
	// is the seam — a probe_done call in the record means the probe is
	// concluded: build the TEACHER (planning + the full toolset). Otherwise
	// the session is still probing: build the PROBER (quiz/ask + probe_done).
	// Both share this whole composition (write-ahead persist, liveness,
	// steers, usage, extraction) — only the agent differs.
	const teaching = hasProbeDone(merged);
	// BYOK (owner, 2026-09-22): the conversation chain was resolved by the
	// turn gate above (chat.model override → strong slot → refused) — the
	// engine build is pure from here; thinking levels clamp natively.
	// (Built once above the compaction gate; reused verbatim.)
	const engine = stagedAutomatic || (ready !== undefined && prepSnapshot !== undefined)
		? conversationEngine : withQuotaBackup(conversationEngine, quotaBackupEngine).engine;
	// Tests inject a factory: the agent is stateless per turn, so each
	// request builds a fresh one off the record — the factory mirrors that
	// seam exactly. Wave B: the record IS the agent state (native messages;
	// the record's id field strips at the wire in toLlmMessages).
	// CROSS-STREAM SEAM (P2 reconciliation, 2026-09-19): `toolToggles`
	// rides the build opts as the user-level DELTA map (absent key =
	// enabled). The definitive toggleable set is TOGGLEABLE_TOOLS — the
	// sub-agent JOB tools (research/demo/visual/pdf; adjudicated with the
	// user: quiz/ask/fs/plan/probe_done are always-on).
	if (isSubscriptionProvider(activeSpec.provider)) requestCycle = new SubscriptionRequestCycle({
		initialMessages: asAgentMessages(agentMessages),
		staged: stagedAutomatic ? asAgentMessages(appends) : undefined,
		foregroundOwed: !callPurpose.background,
		purpose: callPurpose,
		scopeCurrent: (scope) => connectionScopeCurrent(activeSpec.provider, scope),
		commitStaged: () => {
			stores.chatStore.saveMessages(chatId, merged);
			persistBaseCount = agentMessages.length;
			noteSteersDurable(chatId, merged);
		},
		restoreAutomatic: (automaticIds, retainedIds) => restoreUncommittedAutomatic(chatId, constructed, automaticIds, retainedIds),
	});
	const agentOpts: AgentBuildOptions = {
		recall, // [recall] Closure injection keeps server/store imports out of agents.
		illustrate: teaching && record.kind !== "practice" ? planIllustrations.forTeacher(record) : (input) => runIllustrate(input),
		language: record.language,
		pacing: record.settings?.pacing,
		budgetMinutes: record.settings?.budgetMinutes,
		skipRedundantProbe: openingPrefetch.skipRedundantProbe,
		pacingDirective: chipDirective,
		pluginContributions,
		engine,
		callPurpose,
		requestCycle,
		messages: asAgentMessages(agentMessages),
		validateContext: (messages) => {
			preparedSideIds = new Set(messages.map((message) => (message as LhMessage).id)
				.filter((id) => tentativeSideIds.has(id) && !admittedSideIds.has(id)));
			if (preparedSideIds.size > 0 && !fitsSideContext(messages as readonly LhMessage[])) {
				const deferred = preparedSideIds;
				preparedSideIds = new Set();
				const keep = (message: (typeof messages)[number]) => !deferred.has((message as LhMessage).id);
				constructed.state.messages = constructed.state.messages.filter(keep);
				return messages.filter(keep);
			}
			if (!requestCycle) admitSideContext();
		},
		contextUpdates: (messages) => {
			const current = stores.chatStore.getChat(chatId);
			if (!current) return [];
			const saved = new Set(current.messages.map((message) => message.id));
			// Only unsaved null-detail SDK acknowledgements are placeholders;
			// real graded answers and legacy saved null results still resolve.
			const live = messages.filter((message) => message.role !== "toolResult" || message.isError || message.details !== null ||
				saved.has((message as LhMessage).id) || !(QUESTION_TOOLS as readonly string[]).includes(message.toolName)) as LhMessage[];
			if (hasUnresolvedQuestion(live)) return [];
			// Include the loop's already-injected entries, but don't fold saved
			// suffixes twice. Full disk history keeps the pre-compaction ledger.
			const pending = live.filter((message) => message.role === "custom" && message.customType === "side-question" && !saved.has(message.id));
			const history = [...current.messages, ...pending];
			const updates = sideConversationEntries({ messages: history, sideChats: sideContext.snapshot(chatId) });
			if (updates.length && !fitsSideContext([...live, ...updates])) {
				return []; // no delivery watermark for exchanges the model cannot receive
			}
			for (const update of updates) tentativeSideIds.add(update.id);
			return asAgentMessages(updates);
		},
		onUsage: collectUsage,
		toolToggles: effective.agent.tools,
		sessionMemory: savedSessionMemory,
		chatId,
		lessonMemory: { chatId, chatStore: stores.chatStore },
		// The prompt-override switches (P2, 2026-09-19): same resolution
		// point as the tool delta — the agent layer composes the system
		// prompt fresh per turn, swapping in any enabled override segments.
		promptSwitches: effective.agent.prompts,
	};
	// PRACTICE BRANCH (owner design, 2026-10-04): a kind:"practice"
	// session builds the practitioner from turn 1 — no prober→teacher
	// split, no plan/question/job tools; the whole registry is
	// problem + conclude. buildAgent stays honored (the test seam is
	// uniform across kinds).
	const constructed: TeachingAgent = buildAgent
		? buildAgent({ ...agentOpts, teaching })
		: record.kind === "practice"
			? createPracticeAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						// TARGET VALIDATION (owner round 9): the practice tools read the
						// WHOLE graph fresh per pose — targets validate against every
						// proposition, not just the session's picks (pickless sessions
						// and future graph-tools poses stay valid).
						graphNodes: () => stores.graphStore.readNodes(),
						// THE RARELY-NEEDED SET (owner round 10): research + pdf jobs
						// (same runner/gating as the teacher's — research honestly
						// absent when no engine is live) and the map readers behind
						// the SAME settings gate as the prober's.
						jobs: {
							chatId,
							jobStore: stores.jobStore,
							spawn: (job, input) => void jobRunner.runJob(job.id, input),
							searchAvailable,
						},
						...(graphToolsEnabled(effective) ? { graph: { chatStore: stores.chatStore, graphStore: stores.graphStore } } : {}),
					},
					agentOpts,
				)
			: teaching
			? createTeacherAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						loadSourceFigure: readSourceFigure,
						planVisualMode: planIllustrations.mode(),
						jobStore: stores.jobStore,
						spawn: (job, input) => void jobRunner.runJob(job.id, input),
						// The registry drop's signal (2026-09-20): no live engine
						// = no research tool in the teacher's registry.
						searchAvailable,
					},
					agentOpts,
				)
			: createProberAgent(
					{
						chatId,
						chatStore: stores.chatStore,
						sourceLesson: Boolean(sourceLessonContext(record.messages)),
						deliver: (steer) => void deliverJobResult(steer),
						// Fix wave (2026-09-20): the prober carries research + pdf
						// dispatch (owner ruling — phase-omnipresent), so its ctx
						// needs the same job wiring as the teacher's.
						jobStore: stores.jobStore,
						spawn: (job, input) => void jobRunner.runJob(job.id, input),
						searchAvailable,
						// The map reader (wave 7): the prober reads the learner's
						// knowledge graph through tools when the gate opens —
						// graph master switch AND the agent.graphTools toggle.
						...(graphToolsEnabled(effective) ? { graphStore: stores.graphStore, readTeachingPriorities: teachingPriorities } : {}),
					},
					agentOpts,
				);

	// A test-injected agent gets no usage collector (tests assert the
	// transcript, not the money channel); when it's ours, usage flows through
	// the factory's subscription (wired above via onUsage).
	try {
		let nudged = false;
		let closedQuestion = false;
		const allowProgressFallback = turnFollowsLearnerAnswer(input, baseAgentMessages);
		constructed.subscribe((event) => {
			if (event.type !== "turn_end" || event.message.role !== "assistant") return;
			closedQuestion ||= event.message.content.some((block) => block.type === "toolCall" && QUESTION_CLOSERS.has(block.name));
			if (input.type === "steers" || !teaching || nudged || closedQuestion || record.kind === "practice" ||
				!lessonQuestionNudge(stores.chatStore.getChat(chatId) ?? record, event.message, allowProgressFallback)) return;
			nudged = true;
			const prompt: LhMarkerMessage = {
				id: newMessageId(), role: "custom", customType: "teacher-continuation", content: QUESTION_NUDGE,
				display: false, details: {}, timestamp: Date.now(),
			};
			constructed.followUp(prompt);
		});
		// THE TURN AS A BACKGROUND OBJECT (owner ruling, 2026-09-25):
		// runPiTurn executes decoupled from this response — the POST stream
		// is just the FIRST subscriber (a view). A client disconnect can no
		// longer abort the turn; the remote kill is the abort channel, and
		// late views reattach via GET /api/chats/[id]/stream.
		// Wave C (owner correction, 2026-09-26 — steering): register the live
		// agent BEFORE runPiTurn — the loop's start steering-poll drains the
		// queue SYNCHRONOUSLY inside that call, so a later registration would
		// miss it. Registration also steers any pending registry markers into
		// this run: a marker parked behind a just-answered quiz rides THIS
		// run's first LLM call (the native replacement for continuation
		// coalescing). Settlement still cannot beat the flow below: it needs
		// a streamed response, which never happens inside the constructor.
		registerLiveAgent(chatId, constructed, input.type !== "steers" && input.type !== "continue",
			input.type === "steers" ? new Set(appends.map((message) => message.id)) : undefined);
		let repetitionAborted = false;
		const clearCliResumeCursors = () => {
			getCliSessionStore().delete("antigravity", chatId);
			getCliSessionStore().delete("claude-code", chatId);
			retireClaudeLiveProcesses(chatId);
		};
		const handle = runPiTurn({
			agent: constructed,
			requestCycle,
			onRepetitionAbort: (info) => {
				repetitionAborted = true;
				console.warn(`[chat ${chatId}] repetition loop detected (${info.blockType}, ${info.reason}); aborting turn and clearing CLI resume cursors`);
				clearCliResumeCursors();
			},
			// The next-turn SDK hook covers internal calls. The steering poll
			// supplies the same fresh cargo on the first/recovery call, with
			// normal lifecycle events and no extra provider request.
			beforeCycle: () => {
				for (const message of agentOpts.contextUpdates!(constructed.state.messages)) constructed.steer(message);
			},
			// The coalescing window seam (COMPACTION LAW, 2026-10-09): tests
			// tighten it via LH_UPDATE_FLUSH_MS; production rides the 100ms
			// default in ui-stream.
			...(process.env.LH_UPDATE_FLUSH_MS ? { updateFlushMs: Number(process.env.LH_UPDATE_FLUSH_MS) } : {}),
			// THE LACAN FIX (2026-10-04): seed the uniquifier with every
			// tool-call id the record already holds — a provider that resets
			// ids per response (DeepSeek) then gets fresh unique ids for this
			// turn's calls at the wire boundary, on the wire, in the record,
			// and in the next turn's context alike.
			usedToolCallIds: new Set(collectToolCallIds(merged)),
			// Provider stream errors already ride the assistant message. This
			// callback reports exceptions thrown by the turn loop itself.
			onError: (error) => {
				const message = settlementErrorText(error);
				if (activeSpec.provider === "chatgpt") return chatGPTStreamError(message);
				if (isSubscriptionProvider(activeSpec.provider)) return nativeSubscriptionError(activeSpec.provider, message);
				return message;
			},
			onSettleError: settlementErrorText,
			onSettleFailure: (error, reportedErrorText) => {
				if (preparation && !preparation.isCurrent()) return;
				// POST only acknowledges acceptance; the submitter may attach
				// after this turn has already failed and left the registry.
				rememberTurnFailure(chatId, reportedErrorText ?? settlementErrorText(error));
				try { applyParkedDismissal(stores.chatStore, chatId); }
				catch (dismissalError) { console.error(`[chat ${chatId}] parked dismissal failed:`, dismissalError); }
				finally { releaseOwnership(); unregisterLiveAgent(chatId); }
				// The canonical save may have succeeded before later bookkeeping
				// threw. Reconcile against actual durability, never replay input
				// merely because usage/extraction/other settlement work failed.
				const persisted = stores.chatStore.getChat(chatId)?.messages ?? [];
				reconcileUserSteers(chatId, persisted);
				settleSteers(chatId, persisted, true, constructed);
			},
			onFinish: (turnMessages, isAborted) => {
				if (preparation && !preparation.isCurrent()) return;
				// Wave B: append only messages past the temporary agent prefix.
				// Retry's saved record still includes its earlier failed attempts.
				// Unadmitted reference entries cannot become delivery watermarks
				// merely because a local/provider refusal settled the running turn.
				const admittedMessages = turnMessages.filter((message) => !tentativeSideIds.has((message as LhMessage).id) || admittedSideIds.has((message as LhMessage).id));
				const stamped = persistTurn(stores.chatStore, chatId, persistBaseCount, admittedMessages, isAborted);
				const saved = !isAborted ? stores.chatStore.getChat(chatId) : undefined;
				noteSteersDurable(chatId, stores.chatStore.getChat(chatId)?.messages ?? stamped);
				// Keep calls billed to the model that actually answered.
				for (const [model, steps] of usageByModel) {
					const response = stamped.find((message) => message.role === "assistant" && `${message.provider}:${message.model}` === model);
					if (!response) continue;
					stores.chatStore.appendTurnUsage(chatId, {
						id: usageByModel.size === 1 ? turnUsageId : `${turnUsageId}:${model}`,
						messageId: response.id,
						at: new Date().toISOString(),
						model,
						steps,
					});
				}
				let lastAssistantIdx = -1;
				for (let i = stamped.length - 1; i >= 0; i--) {
					if (stamped[i]!.role === "assistant") { lastAssistantIdx = i; break; }
				}
				const lastAssistant = lastAssistantIdx >= 0 ? (stamped[lastAssistantIdx] as LhMessage & AssistantMessage) : undefined;
				const turnErrored = repetitionAborted || lastAssistant?.stopReason === "error";
				if (turnErrored) {
					// Never let a repetition-aborted or errored turn leave a polluted CLI --resume cursor behind.
					clearCliResumeCursors();
				}
				// Terminal tool-use turns (quiz/probe/explain/ask/problem) leave Antigravity CLI
				// waiting on the MCP bridge; finish it in the background without blocking the card
				// so real usage backfills onto the persisted message and --resume cursor persists.
				if (!isAborted && !turnErrored) {
					if (lastAssistant && lastAssistant.provider === ANTIGRAVITY_PROVIDER && lastAssistant.stopReason === "toolUse") {
						const toolCallIds = lastAssistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : []);
						const stripMeta = (msg: LhMessage): Message => {
							const { id: _id, cliContextWindow: _c, modelFallback: _f, lhQuestions: _q, lhQuestionOccurrence: _o, ...native } = msg;
							return native as Message;
						};
						const persistedToolResults = stamped
							.slice(lastAssistantIdx + 1)
							.filter((msg) => msg.role === "toolResult")
							.map(stripMeta);
						const modelKey = `${lastAssistant.provider}:${lastAssistant.model}`;
						const usageEntryId = usageByModel.size <= 1 ? turnUsageId : `${turnUsageId}:${modelKey}`;
						const existingCost = lastAssistant.usage?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
						void settleAntigravityHeldTurn(
							{ sessionId: chatId, toolCallIds },
							{ assistantMessage: stripMeta(lastAssistant), persistedToolResults },
						).then((settled) => {
							if (!settled) return;
							const u = settled.usage;
							const inputTokens = u.input ?? 0;
							const outputTokens = u.output ?? 0;
							const cacheReadTokens = u.cacheRead ?? 0;
							const cacheWriteTokens = u.cacheWrite ?? 0;
							const totalTokens = u.totalTokens ?? (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens);
							if (totalTokens <= 0) return;
							const updated = stores.chatStore.updateAssistantUsage?.(
								chatId,
								lastAssistant.id,
								{
									input: inputTokens,
									output: outputTokens,
									cacheRead: cacheReadTokens,
									cacheWrite: cacheWriteTokens,
									totalTokens,
									cost: existingCost,
								},
								{
									id: usageEntryId,
									model: modelKey,
									step: {
										inputTokens,
										outputTokens,
										cacheReadTokens,
										cacheWriteTokens,
										cacheWrite1hTokens: 0,
										reasoningTokens: 0,
									},
								},
							);
							if (updated) emit("record-changed", { chatId });
						}).catch((error) => {
							console.error(`[chat ${chatId}] antigravity held-turn settle failed:`, error instanceof Error ? error.message : error);
						});
					}
				}
				// GRAPH GATE (settings-storage wave, 2026-09-19): the write channel —
				// extraction, its auditor — dies with the master switch.
				// PRACTICE (owner, 2026-10-04): practice sessions write nothing —
				// no extraction, no graph, no coverage (v1: the session itself
				// is the deliverable).
				if (!turnErrored && (!requestCycle || requestCycle.dispatched) && record.kind !== "practice" && extractionEnabled(effective.graph)) {
					// Fresh per-turn read of the graph section's chunk budget
					// (extraction-UX redesign, 2026-09-24): the trigger compares
					// against it and the pipeline's batches share it.
					const completedBefore = isLessonCompleted(record);
					const completedAfter = saved ? isLessonCompleted(saved) : false;
					const completionTransition = Boolean(saved && !saved.archivedAt && !completedBefore && completedAfter);
					const scheduleQuickCards = completionTransition
						? () => {
							const graph = getGraph(stores.graphStore);
							const nodeIds = graph.nodes
								.filter((node) => node.provenance.some((point) => point.chatId === chatId))
								.map((node) => node.id);
							if (nodeIds.length === 0) return;
							void pregenerateQuickCards(nodeIds).catch((error: unknown) => {
								console.warn(`[chat ${chatId}] quick review preparation failed:`, error instanceof Error ? error.message : String(error));
							});
						}
						: undefined;
					triggerExtraction(
						stores,
						extraction,
						chatId,
						lessonExtractionChunkTokens(completedBefore, completedAfter, effective.graph.extractionChunkTokens),
						scheduleQuickCards,
					);
				}
				// PARKED DISMISSAL (owner, 2026-10-04): a dismissal that arrived
				// mid-turn was parked by the dismiss route (202); now that
				// persistTurn has landed the turn's messages, apply it against
				// real truth — BEFORE endTurn, so "turn-settled" guarantees a
				// subsequent fetch reads the dismissal already in the record
				// (the same ordering law as persistTurn itself).
				applyParkedDismissal(stores.chatStore, chatId);
				// Any helper activity after the last model call stays pending;
				// settlement never injects it behind the agent's context.
				// LAST: a poller that sees not-in-flight must read an already-persisted
				// record — endTurn only after persistTurn has done its job.
				releaseOwnership();
				// Wave C steer settlement: the live agent is dead (no more
				// followUp handoffs) - reconcile the steer registry against
				// what this run actually persisted (in-run injections
				// resolve; stranded markers return to pending), then let
				// the pump take any stragglers down the idle wake.
				unregisterLiveAgent(chatId);
				settleSteers(chatId, stamped, false, constructed);
				// Composer steers (2026-10-03): delivered ids dropped, stranded
				// ones stay parked for the chat's next run (the registry is the
				// stranding safety net — the agent's undrained copy died above).
				reconcileUserSteers(chatId, stamped);
				if (saved && !turnErrored && saved.tree?.visuals?.length) void planIllustrations.kick(saved);
				if (saved && !turnErrored && process.env.NODE_ENV !== "test") kickQuestionPreparation(saved);
				// THE SETTLE KICK (owner round 14): the turn settled — if the
				// projection is now over threshold, the summary starts in the
				// background, INSIDE the learner's reading/answering pause
				// (question/problem poses end runs, so this moment is always a
				// between-runs window). The next turn's ensureCompacted gate
				// awaits whatever this leaves running; a lost engine or a
				// beneath-threshold record is a silent no-op. Skipped under
				// tests (the extraction precedent — scripted chats are
				// fixtures; the service itself is pinned directly).
				if (!turnErrored && process.env.NODE_ENV !== "test" && (!requestCycle || requestCycle.dispatched)) {
					kickStationMemoryFreeze(() => {
						const fresh = effectiveSettings();
						const spec = resolveConversationSpec(stores.chatStore.getChat(chatId)?.settings, fresh.models.strong);
						if (!spec || !connectionBackgroundAllowed(spec.provider)) return null;
						let freezeEngine: PiEngine;
						try { freezeEngine = piEngineForSpec(spec, true, undefined, retentionForSlot("strong")); } catch { return null; }
						return {
							chatStore: stores.chatStore,
							engine: freezeEngine,
							modelId: `${freezeEngine.model.provider}:${freezeEngine.model.id}`,
							canStart: () => !isTurnRunning(chatId) && connectionBackgroundAllowed(spec.provider),
						};
					}, chatId);
					kickCompaction(() => {
						const fresh = effectiveSettings();
						const spec = resolveConversationSpec(stores.chatStore.getChat(chatId)?.settings, fresh.models.strong);
						if (!spec || !connectionBackgroundAllowed(spec.provider)) return null;
						let kickEngine: PiEngine;
						try { kickEngine = piEngineForSpec(spec, true, undefined, retentionForSlot("strong")); } catch { return null; }
						const kickModelId = `${kickEngine.model.provider}:${kickEngine.model.id}`;
						const freshRecord = stores.chatStore.getChat(chatId);
						if (!freshRecord) return null;
						const kickContextWindow = catalogContextLimits().get(kickModelId)
							?? (kickEngine.model.provider !== CLAUDE_CODE_PROVIDER ? kickEngine.model.contextWindow : undefined);
						const kickPromptText = composeInstructions(
							freshRecord.kind === "practice" ? "practice" : "teacher",
							undefined,
							freshRecord.language,
							fresh.agent.tools[QUERY_SESSIONS_TOOL] !== false,
						);
						const kickIsAgy = kickEngine.model.provider === ANTIGRAVITY_PROVIDER;
						return {
							chatStore: stores.chatStore,
							engine: kickEngine,
							canStart: () => !isTurnRunning(chatId) && connectionBackgroundAllowed(spec.provider),
							modelId: kickModelId,
							kind: freshRecord.kind === "practice" ? "practice" : hasProbeDone(freshRecord.messages) ? "teach" : "probe",
							includeReasoning: fresh.compaction.includeReasoning,
							thresholdTokens: effectiveThresholdTokens(
								fresh.compaction?.thresholdTokens,
								kickContextWindow,
							),
							...(kickIsAgy ? { summarizeMaxBytes: ANTIGRAVITY_REBUILD_TARGET } : kickContextWindow ? { summarizeMaxBytes: Math.max(48_000, Math.floor(kickContextWindow * 2.2)) } : {}),
							systemPromptTokens: estimateTextTokens(kickPromptText),
						};
					}, chatId);
				}
			},
		});
		// The turn is now a live background object: register it so any view
		// can reattach (GET /api/chats/[id]/stream) or remotely abort it
		// (POST /api/activity/abort, kind "turn"). Registration after the
		// runPiTurn call is race-free: the agent loop only ticks in later
		// microtasks, so settle (and thus unregister) cannot beat us here.
		if (preparation) preparation.handoff(handle);
		else registerTurn(chatId, handle);
		handedOff = true;
		// CONNECTION DIET B (owner, 2026-10-10 — the parallel-session freeze
		// postmortem): the POST no longer holds the turn's SSE stream open for
		// its whole duration. It acknowledges acceptance and CLOSES; the
		// submitter attaches through GET /api/chats/[id]/stream — the same
		// universal reattach wire a returning visitor uses. The browser's
		// 6-connections-per-origin pool is the scarce resource. A graded
		// submission is the explicit exception: its POST stays open through
		// grading and the canonical save, then closes before teacher output. The
		// turn itself is a server-side process (ruling 2026-09-25) — it never
		// needed this connection, only a view did.
		if (stagedAutomatic && requestCycle && !(await requestCycle.admission)) return Response.json({ error: "Automatic follow-up remains deferred in its queue." }, { status: 403 });
		return Response.json({ ok: true });
	} catch (err) {
		console.error(`[chat ${chatId}] turn failed to start:`, err instanceof Error ? err.name : typeof err);
		if (preparation && inputSaved) {
			// The answer and outcome are already durable. Report the later
			// teacher failure through the existing retained stream notice.
			rememberTurnFailure(chatId, settlementErrorText(err));
			return Response.json({ ok: true });
		}
		return turnErrorResponse(err);
	}
	} catch (err) {
		if (preparation && inputSaved) {
			console.error(`[chat ${chatId}] accepted answer continuation failed:`, err instanceof Error ? err.name : typeof err);
			rememberTurnFailure(chatId, settlementErrorText(err));
			return Response.json({ ok: true });
		}
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		const storeError = storeFileErrorResponse(err);
		if (storeError) return storeError;
		if (preparation?.signal.aborted) {
			return Response.json({ error: preparation.signal.reason instanceof Error ? preparation.signal.reason.message : "Question unavailable" }, { status: 409 });
		}
		if (turnClaimed) {
			console.error(`[chat ${chatId}] turn failed to start:`, err instanceof Error ? err.name : typeof err);
			return turnErrorResponse(err);
		}
		throw err;
	} finally {
		if (turnClaimed && !handedOff) {
			try {
				if (!preparation || preparation.isCurrent()) applyParkedDismissal(stores.chatStore, chatId);
			} catch (err) { console.error(`[chat ${chatId}] parked dismissal failed:`, err); }
			finally {
				if (!preparation || preparation.isCurrent()) unregisterLiveAgent(chatId);
				releaseOwnership();
			}
		}
	}
}
