import { Agent } from "@earendil-works/pi-agent-core";
import { existsSync, readFileSync } from "node:fs"; // [review]
import path from "node:path"; // [review]
import { learnerProfileSummary, type LearnerProfile } from "../core/learner-profile.ts"; // [review]
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, questionResult } from "./tool-execute.ts";
import type { Usage } from "@earendil-works/pi-ai";
import { PATHS } from "../../config.ts";
import { APP_IDENTITY, piEngineFor, type PiEngine } from "./models.ts";
import { effectivePromptSegments, SAVED_SESSION_EVIDENCE_SEGMENT } from "./prompt-segments.ts";
import {
	askUserQuestionTool,
	createProberTools,
	createTeacherTools,
	type ProbeDoneContext,
	type ProberToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { practiceTools, createPracticeGate, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { pluginProblemTools, isPluginProblemPoseAcknowledgment, type NativePluginProblemContribution } from "./plugin-problem-tools.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserApplies, sendToUserTool } from "./tools/send-to-user.ts";
import { createQuerySessionsTool } from "./tools/query-sessions.ts";
import { createGrepSessionsTool, GREP_SESSIONS_TOOL } from "./tools/grep-sessions.ts";
import type { SessionMemory } from "../core/session-evidence.ts";
import { createReadTool, readTool } from "./tools/read.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import { QUERY_SESSIONS_TOOL, QUESTION_TOOLS, TOGGLEABLE_TOOLS, isQuestionToolCall, type EnabledTools } from "../core/pending.ts";
import type { PluginToolContext } from "../core/plugins.ts";
import { toLlmMessages, nativeInputCause, PRACTICE_PROBLEM_TOOL, type LhMessage } from "../core/native-messages.ts";
import { normalizeLessonPacing, type LessonPacing } from "../core/contracts/chat.ts";
import type { QuestionAnswerData } from "../core/question-core.ts";
import { countUsedProbes, formatProbeBudgetNotice, probeBudgetLimit, wrapProbeToolWithBudget } from "./tools/probe.ts";
import type { ChatGPTRequestCycle } from "./chatgpt-request-cycle.ts";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { PluginQuestionLedger, type NativePluginQuestionContribution } from "./plugin-question-tools.ts";
import type { LanguageContext } from "../core/contracts/language.ts";
import { createRecallTool, type RecallSearch } from "./tools/recall.ts"; // [recall]
import { microLabTool } from "./tools/micro-lab.ts";
import { createIllustrateTool, type RunIllustrate } from "./tools/illustrate.ts";
import { createLessonMemoryTool, type LessonMemoryToolContext } from "./tools/lesson-memory.ts";
import { LESSON_MEMORY_TOOL } from "../core/contracts/lesson-memory.ts";

/**
 * The two teaching-side agents (docs/archive/probe-teach-split.md): the PROBER and
 * the TEACHER. Same transcript, different prompts and tool sets; the
 * chat-handler constructs ONE per request off the transcript's seam
 * (probe_done = teacher) — the STATELESS per-turn engine (docs/
 * docs/archive/pi-engine-swap.md §2): the persisted record is the source of truth, the
 * agent is rebuilt from it every POST and discarded at turn end.
 *
 * Engines are injectable so tests can pass a scripted faux engine and drive
 * deterministic lessons (see tests/chat-flow.test.ts).
 *
 * System prompts are COMPOSED per agent: system-prompt.md (the shared base:
 * agent, voice, philosophy, accuracy) + every numeric-prefix fragment in
 * that agent's directory (src/agent/prompts/prober/ or
 * src/agent/prompts/teacher/), in sorted filename order, then the shared/
 * fragments as a trailing appendix (question tools, learner files,
 * formatting) — the 2026-09-27 reorder: the agent's job and method lead,
 * the mechanics trail. Joined with `---` separators.
 *
 * ONLY numeric-prefix files load — the loader enforces the convention, so
 * non-fragment documentation (README.md, …) can live in the directories
 * without ever leaking into the model's prompt.
 */

/** Which agent's prompt directory to compose. Practice composes its own
 *  directory plus the curated PRACTICE_SHARED_FRAGMENTS in prompt-segments.ts. */
export type AgentKind = "prober" | "teacher" | "practice";

/** Reserve conversation builtins even when role/mechanics/settings gates hide them.
 * New builtin names must join this catalog; actual turn tools are reserved too. */
export const CONVERSATION_TOOL_NAMES = Object.freeze([
	...QUESTION_TOOLS, ...TOGGLEABLE_TOOLS, QUERY_SESSIONS_TOOL, GREP_SESSIONS_TOOL, "probe_done", "read", "ls", "find", "grep",
	"plan_init", "list_sessions", "list_propositions", "problem", "conclude", sendToUserTool.name, LESSON_MEMORY_TOOL,
] as const);

export interface ComposePacingOptions {
	pacing?: LessonPacing;
	budgetMinutes?: number;
	fastForward?: boolean;
	skipRedundantProbe?: boolean;
	probeUsed?: number;
	probeMax?: number;
	pacingDirective?: string;
}

const DEFAULT_BUDGET_RANGE: Readonly<Record<LessonPacing, string>> = {
	fast: "5-8 min",
	standard: "10-15 min",
	deep: "20-30 min/section",
};

/** Detect whether the learner's last 2 answered `check` questions were both
 *  correct, high-confidence (>=70), and fast (<45s), warranting silent step merging. */
export function detectFluentFastForward(messages: readonly LhMessage[]): boolean {
	const checkPoseTimestamps = new Map<string, number>();
	for (const message of messages) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			if (block.name !== "quiz" && block.name !== "explain") continue;
			const args = block.arguments as { type?: unknown } | undefined;
			if (args?.type === "check" && typeof block.id === "string") {
				checkPoseTimestamps.set(block.id, message.timestamp);
			}
		}
	}
	if (checkPoseTimestamps.size < 2) return false;
	const recentChecks: Array<{ correct: boolean; confidence?: number; elapsedMs?: number }> = [];
	for (const message of messages) {
		if (message.role !== "toolResult" || message.isError) continue;
		const poseTs = checkPoseTimestamps.get(message.toolCallId);
		if (poseTs === undefined) continue;
		const details = message.details as (QuestionAnswerData & { latencyMs?: number; latencySeconds?: number }) | null | undefined;
		if (!details || details.dismissed) continue;
		const elapsedMs = typeof details.latencyMs === "number" && Number.isFinite(details.latencyMs)
			? details.latencyMs
			: typeof details.latencySeconds === "number" && Number.isFinite(details.latencySeconds)
				? details.latencySeconds * 1000
				: Number.isFinite(message.timestamp) && Number.isFinite(poseTs)
					? message.timestamp - poseTs
					: undefined;
		recentChecks.push({
			correct: details.correct === true && !details.dontKnow,
			confidence: details.confidence,
			elapsedMs,
		});
	}
	if (recentChecks.length < 2) return false;
	return recentChecks.slice(-2).every((entry) =>
		entry.correct
		&& typeof entry.confidence === "number"
		&& Number.isFinite(entry.confidence)
		&& entry.confidence >= 70
		&& typeof entry.elapsedMs === "number"
		&& entry.elapsedMs >= 0
		&& entry.elapsedMs < 45_000,
	);
}

export function formatPacingInstructions(kind: AgentKind, options?: ComposePacingOptions): string {
	if (!options) return "";
	const hasExplicit = options.pacing !== undefined
		|| options.budgetMinutes !== undefined
		|| options.fastForward === true
		|| options.skipRedundantProbe === true
		|| options.probeMax !== undefined
		|| Boolean(options.pacingDirective?.trim());
	if (!hasExplicit) return "";
	const pacing = normalizeLessonPacing(options.pacing);
	const budgetLabel = typeof options.budgetMinutes === "number" && Number.isFinite(options.budgetMinutes) && options.budgetMinutes > 0
		? `${Math.round(options.budgetMinutes)} min`
		: DEFAULT_BUDGET_RANGE[pacing];
	const lines: string[] = [
		`[SESSION PACING & BUDGET] Active pacing: \`${pacing}\` | Time budget: ${budgetLabel}.`,
	];
	if (kind === "teacher") {
		if (pacing === "fast") {
			lines.push(
				"- Scope to 3-4 core stations (core conclusions, governing mechanism, and failure boundaries).",
				"- Skip `predict` questions completely; move directly from concise teaching to verification.",
				"- Anti-pseudo-learning hard rule: retain at least 2 independent condition-perturbation or application `check` questions.",
				"- Cap single-station repair at 2 rounds.",
			);
		} else if (pacing === "deep") {
			lines.push(
				"- Scope to 8-10 stations per section with full motivated derivations and Socratic discovery; split topics exceeding ~10 stations into sequential archived sections.",
			);
		} else {
			lines.push(
				"- Scope as a 5-7 station self-contained micro-lesson; split large topics into sequential archived sections.",
				"- Pose `predict` selectively on only 25%-35% of stations (counter-intuitive or misconception-prone pivots).",
				"- Cap single-station repair loops at 2 rounds before identifying the missing prerequisite or splitting.",
			);
		}
		if (options.fastForward) {
			lines.push(
				"[FLUENT FAST-FORWARD] The learner answered the last 2 checks correctly with high confidence (>=70%) and fast response (<45s). Silently merge adjacent routine micro-steps and advance faster to higher-leverage mechanisms and boundaries without announcing the speedup, while still retaining independent checks.",
			);
		}
	} else if (kind === "prober") {
		const max = options.probeMax ?? probeBudgetLimit(pacing);
		const used = options.probeUsed ?? 0;
		lines.push(
			`- KST top-down bridging first: ask a high-level bridging question and prune its prerequisite subtree when answered with sound reasoning.`,
			`- ${formatProbeBudgetNotice(used, max)}`,
		);
		if (options.skipRedundantProbe) {
			lines.push(
				"[PREMISE GREEN-LIGHT] Upstream knowledge-graph prerequisites for the selected topic are >=70% solid (retrievability >= 0.80). Skip redundant baseline probing and call `probe_done` directly (or ask at most one brief goal-clarification question if the goal is still ambiguous).",
			);
		}
	}
	if (options.pacingDirective?.trim()) {
		lines.push(options.pacingDirective.trim());
	}
	return lines.join("\n");
}

/** Compose instructions and return explicit diagnostics for any enabled
 *  override switches whose override files are missing on disk. */
export function composeInstructionsWithMeta(
	kind: AgentKind,
	switches?: Record<string, boolean>,
	language?: LanguageContext,
	hasSessionMemory = false,
	pacingOptions?: ComposePacingOptions,
): { instructions: string; missingOverrides: string[] } {
	const segments = effectivePromptSegments(kind, switches ?? {}, language !== undefined)
		.filter((segment) => hasSessionMemory || segment.path !== SAVED_SESSION_EVIDENCE_SEGMENT);
	const missingOverrides = segments.filter((s) => s.missingOverride).map((s) => s.path);
	const body = segments
		.map((s) => (s.enabled ? s.overrideText! : s.sourceText))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
	const pacingBlock = formatPacingInstructions(kind, pacingOptions);
	const withPacing = pacingBlock ? `${body}\n\n---\n\n${pacingBlock}` : body;
	if (language === undefined) return { instructions: withPacing, missingOverrides };
	const names = new Intl.DisplayNames(["en"], { type: "language" });
	return {
		instructions: [
			`[LANGUAGE SESSION] Target language: ${language.target} (${names.of(language.target)}). ` +
			`Learner's native language: ${language.native} (${names.of(language.native)}). ` +
			"Use the target language for examples and character dialogue; the native language for explanations and coaching.",
			withPacing,
		].join("\n\n---\n\n"),
		missingOverrides,
	};
}

/** Compose the system prompt for one agent via effectivePromptSegments
 *  (src/agent/prompt-segments.ts). Composition order: shared base (except
 *  practice) → the agent's own numeric fragments → shared/ appendix.
 *  When `switches` requests an override whose file is missing on disk,
 *  it falls back to the source text and logs a warning with the missing paths. */
export function composeInstructions(
	kind: AgentKind,
	switches?: Record<string, boolean>,
	language?: LanguageContext,
	hasSessionMemory = false,
	pacingOptions?: ComposePacingOptions,
): string {
	const { instructions, missingOverrides } = composeInstructionsWithMeta(kind, switches, language, hasSessionMemory, pacingOptions);
	if (missingOverrides.length > 0) {
		console.warn(`[prompt-segments] Missing override file(s) for ${kind} (using built-in source): ${missingOverrides.join(", ")}`);
	}
	return instructions;
}

// The switch-free source composition, cached per kind (module-load once).
// With promptSwitches provided, baseAgentOptions composes FRESH per turn —
// an override file written while its switch is ON must flip the next
// turn's composition; the cache serves only the switches-less path.
const composedInstructions: Record<AgentKind, string> = {
	prober: composeInstructions("prober"),
	teacher: composeInstructions("teacher"),
	practice: composeInstructions("practice"),
};

// Money channel (wave 4): the chat-handler passes a per-turn collector;
// every model call's usage lands in the chat record's turns log
// (ChatStore.appendTurnUsage). The narrow param keeps the seam honest.
export type StepUsageCollector = (usage: Usage, model: string) => void;

/** Per-request construction options (the handler wires all of these). */
export interface AgentBuildOptions {
	onCliDispatch?: (dispatch: import("./cli-sessions.ts").CliDispatch) => void;
	recall?: RecallSearch; // [recall] Server-owned search is injected into every agent kind.
	illustrate?: RunIllustrate;
	language?: LanguageContext;
	/** Model + stream function — tests inject a scripted faux engine. */
	engine?: PiEngine;
	callPurpose?: { background: boolean };
	requestCycle?: ChatGPTRequestCycle;
	/** The initial transcript, as pi messages (the record IS agent state). */
	messages?: AgentMessage[];
	/** Money channel: one call per model request. */
	onUsage?: StepUsageCollector;
	/** Append-only reference updates before each already-scheduled internal
	 * model call. Does not schedule an extra call or interrupt live output. */
	contextUpdates?: (messages: readonly AgentMessage[]) => AgentMessage[];
	/** Optionally narrow the prepared request before dispatch. */
	validateContext?: (messages: readonly AgentMessage[]) => AgentMessage[] | void;
	/** Tests may pass a bare tool registry to drive deterministic flows.
	 *  An explicit registry is NEVER toggle-filtered — the caller owns it. */
	tools?: Record<string, AgentTool<any>>;
	/** Server-owned per-turn resolver. Additive only; explicit tools test overrides
	 * bypass contributions entirely. No conversation identity means no factory call. */
	pluginContributions?: (context: PluginToolContext, reservedToolNames: readonly string[]) => {
		instructions: readonly string[];
		tools: readonly AgentTool<any>[];
		questionTypes?: readonly NativePluginQuestionContribution[];
		problemTypes?: readonly NativePluginProblemContribution[];
	};
	/** The resolved per-user tool toggles (core/pending EnabledTools — the
	 *  2026-09-19 P2 bridge: Platform's chat-handler passes
	 *  effective.agent.tools; the factories drop any tool explicitly false.
	 *  THE DEFINITIVE toggleable set is TOGGLEABLE_TOOLS (job tools only);
	 *  the filtering is generic, but writes validate against the list). */
	toolToggles?: EnabledTools;
	/** Host read ports supplied together, only for main session turns. */
	sessionMemory?: SessionMemory;
	/** Per-segment system-prompt override SWITCHES (the settings record's
	 *  agent.prompts map, absent key = off — same keys the settings routes
	 *  and effectivePromptSegments use). Provided → the prompt composes
	 *  fresh per turn, honoring enabled overrides (switch on + file
	 *  exists); absent → the cached pure-source composition. */
	promptSwitches?: Record<string, boolean>;
	/** Native conversation identity reused across reconstructed agents. */
	chatId?: string;
	/** Server-owned L1 lesson memory writer (mounted when tools are not overridden). */
	lessonMemory?: LessonMemoryToolContext;
	/** Session pacing tier (fast / standard / deep). */
	pacing?: LessonPacing;
	/** Optional target time budget in minutes. */
	budgetMinutes?: number;
	/** Signal that upstream graph prerequisites are already >=70% green (retrievability >= 0.80). */
	skipRedundantProbe?: boolean;
	/** Optional live pacing shift directive (e.g. from pacing chip clicks). */
	pacingDirective?: string;
}

/**
 * The turn's question-stop rule (docs/archive/pi-engine-swap.md §2; Wave A
 * 2026-09-26, owner Option A): a question tool call (quiz /
 * ask_user_question) that RESOLVED — its synthetic "question posed" result
 * is not an error — ends the run: the learner's answer arrives as the next
 * POST. A call that FAILED authoring validation (error result) must NOT
 * stop the run — the model retries within the same turn, exactly the old
 * InvalidToolInputError semantics.
 *
 * Question results also carry terminate: true (tool-execute's
 * questionResult), so single-question batches stop natively at the pi
 * loop's own batch check; this finishTurn hook (0.87.1 rename of
 * shouldStopAfterTurn) is the
 * belt-and-suspenders HALF for the mixed batch (a question + other calls
 * in one message) that terminate-only semantics would let run on — the
 * learner cannot answer while a turn is in flight (per-chat 409), so a
 * cleanly-posed question MUST always end the turn. Practice's problem pose
 * has the same wait-for-the-learner contract, including mixed output/problem
 * batches; failed poses must still retry. maxTurns is gone
 * (owner ruling 2026-09-25: no maximum-agent-turns net on the teaching
 * turn).
 */
function makeQuestionStopper(kind: AgentKind) {
	return (context: {
		message: { content: Array<{ type: string; id?: string; name?: string; arguments?: unknown }> }; // [recall]
		toolResults: Array<{ toolCallId: string; isError?: boolean }>;
	}): boolean => {
		const called = new Set(
			context.message.content
				.filter((c) => c.type === "toolCall" && c.name !== undefined && (
					isQuestionToolCall(c.name, c.arguments) || // [recall]
					(kind === "practice" && c.name === PRACTICE_PROBLEM_TOOL)
				))
				.map((c) => c.id!),
		);
		if (called.size === 0) return false;
		// Stop only when every question/problem pose resolved cleanly.
		for (const result of context.toolResults) {
			if (called.has(result.toolCallId) && result.isError) return false;
		}
		return true;
	};
}

const PROSE_DELIVERY =
	"## Delivering your prose\n\n" +
	"Deliver learner-facing prose through `send_to_user`; ordinary response text may be converted into summarized thinking instead of reaching the learner. " +
	"Send the complete explanation, example, or commentary before calling the accompanying question tool. " +
	"Question-only turns do not require an extra message.";

function baseAgentOptions(kind: AgentKind, opts: AgentBuildOptions, tools: AgentTool<any, any>[], nodeExists?: (nodeId: string) => boolean,
	practice?: { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"] }) {
	// Practice never reaches the role fallback (the handler ALWAYS injects
	// the session's conversation engine — practice rides the same
	// conversation-spec resolution as teaching); the cast keeps AgentKind
	// ("practice" is not a ModelRole) honest about that.
	const engine = opts.engine ?? piEngineFor(kind as "prober" | "teacher");
	const stopper = makeQuestionStopper(kind);
	// Bind native read and preserve the kind/model-aware Claude output gate
	// before resolving additive plugins. Explicit registries remain caller-owned.
	const memory = opts.tools === undefined && opts.chatId && opts.toolToggles?.[QUERY_SESSIONS_TOOL] !== false
		? opts.sessionMemory : undefined;
	const builtinTools = [
		...tools.map((tool) => tool.name === "read" && tool.execute === readTool.execute
			? { ...tool, execute: createReadTool(engine.model).execute as AgentTool<any>["execute"] }
			: tool),
		...(sendToUserApplies(kind, engine.model, opts.tools !== undefined)
			? [withArgumentHeal(sendToUserTool)]
			: []),
		...(memory ? [withArgumentHeal(createQuerySessionsTool(memory.query)), withArgumentHeal(createGrepSessionsTool(memory.grep))] : []),
		...(opts.recall ? [withArgumentHeal(createRecallTool(opts.recall))] : []),
		...(opts.illustrate && opts.tools === undefined ? [createIllustrateTool(opts.illustrate)] : []),
		...(opts.lessonMemory && opts.tools === undefined ? [withArgumentHeal(createLessonMemoryTool(opts.lessonMemory))] : []),
	];
	const hasSessionMemory = builtinTools.some((tool) => tool.name === QUERY_SESSIONS_TOOL || tool.name === GREP_SESSIONS_TOOL);
	const rawMessages = (opts.messages ?? []) as readonly LhMessage[];
	const fastForward = kind === "teacher" && detectFluentFastForward(rawMessages);
	const pacingOptions: ComposePacingOptions | undefined = (
		opts.pacing !== undefined
		|| opts.budgetMinutes !== undefined
		|| opts.skipRedundantProbe === true
		|| Boolean(opts.pacingDirective?.trim())
		|| fastForward
		|| (kind === "prober" && opts.chatId !== undefined)
	)
		? {
			pacing: opts.pacing,
			budgetMinutes: opts.budgetMinutes,
			fastForward,
			skipRedundantProbe: opts.skipRedundantProbe,
			...(kind === "prober" ? {
				probeUsed: countUsedProbes(rawMessages),
				probeMax: probeBudgetLimit(opts.pacing),
			} : {}),
			pacingDirective: opts.pacingDirective,
		}
		: undefined;
	const composedPrompt = opts.promptSwitches || opts.language || hasSessionMemory || pacingOptions
		? composeInstructions(kind, opts.promptSwitches, opts.language, hasSessionMemory, pacingOptions)
		: composedInstructions[kind]!;
	const profileFile = path.join(PATHS.data, "profile.json"); // [review]
	const profileSummary = existsSync(profileFile) // [review]
		? learnerProfileSummary(JSON.parse(readFileSync(profileFile, "utf8")) as LearnerProfile) : ""; // [review]
	const profiledPrompt = profileSummary ? `${composedPrompt}\n\n---\n\n${profileSummary}` : composedPrompt; // [review]
	// Where send_to_user applies, plain response text can end up as summarized
	// thinking; tell the teacher how its explanations reach the learner.
	const builtinPrompt = kind === "teacher" && sendToUserApplies(kind, engine.model, opts.tools !== undefined)
		? `${profiledPrompt}\n\n---\n\n${PROSE_DELIVERY}` : profiledPrompt;
	const contributions = opts.tools === undefined && opts.chatId && opts.pluginContributions
		? opts.pluginContributions({ chatId: opts.chatId, agent: kind }, [...CONVERSATION_TOOL_NAMES, ...builtinTools.map(tool => tool.name)])
		: undefined;
	const questionLedger = contributions?.questionTypes?.length && opts.chatId
		? new PluginQuestionLedger(contributions.questionTypes, opts.chatId, nodeExists) : undefined;
	const problemTools = kind === "practice" && practice && opts.chatId
		? pluginProblemTools(contributions?.problemTypes ?? [], opts.chatId, practice.gate, practice.graphNodes) : [];
	// Never replace the builtin prompt or tools, or mutate an already-running Agent.
	const systemPrompt = contributions?.instructions.length
		? [builtinPrompt, ...contributions.instructions].join("\n\n---\n\n")
		: builtinPrompt;
	const seenInputs = new Set((opts.messages ?? []).map((m) => (m as { id?: string }).id).filter(Boolean));
	const agent = new Agent({
		identity: APP_IDENTITY,
		sessionId: opts.chatId,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: contributions ? [...builtinTools, ...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools] : builtinTools,
			messages: opts.messages ?? [],
		},
		streamFn: (model, context, options) => engine.streamFn(model, context,
			model.provider === "antigravity" || (model.provider === "claude-code" && opts.onCliDispatch)
				? { ...options, metadata: { ...options?.metadata, praxisPurpose: kind, onPraxisCliDispatch: opts.onCliDispatch } }
				: options),
		...(questionLedger ? {
			beforeToolCall: async (context: import("@earendil-works/pi-agent-core").BeforeToolCallContext) => {
				questionLedger.validatedCall(context);
				return undefined;
			},
		} : {}),
		// 0.87.1: shouldStopAfterTurn → finishTurn. Same call point (after
		// tool results attach, before turn_end) and `{ action: "end" }` still
		// exits BEFORE the steering poll — the parked-marker stranding our
		// Wave C registerLiveAgent-before-runPiTurn design depends on.
		// undefined preserves normal scheduling (the old boolean false).
		finishTurn: (turn) => (turn.toolResults.some(result => questionLedger?.isAcknowledgment(result) || (kind === "practice" && isPluginProblemPoseAcknowledgment(result))) || stopper(turn) ? { action: "end" } : undefined),
		// Wave C (2026-09-26, owner correction same day): markers handed to a
		// live run drain from pi's STEERING queue — the lesson loop is one
		// continuous teach→quiz→teach run, so delivery must inject at turn
		// boundaries INSIDE the run, not wait for it to stop (follow-ups).
		// "all" joins every handed marker at one boundary, matching the idle
		// wake's carry-everything semantics (the default "one-at-a-time"
		// would spend one teacher turn per marker).
		steeringMode: "all",
		// Wave B (owner-approved 2026-09-26): the model-facing conversion is
		// THE app seam — markers flatten to their canonical user text
		// (HANDOFF_TEXT / steer text, all single-sourced),
		// UI-only markers (plan-block) drop, the app's id fields strip, and
		// an abort's dangling question call gets its INTERRUPTED result. It
		// must never throw (pi's convertToLlm contract).
		convertToLlm: toLlmMessages,
		...(opts.contextUpdates ? { prepareNextTurnWithContext: ({ context }: { context: { messages: AgentMessage[] } }) => {
			const messages = opts.contextUpdates!(context.messages);
			return messages.length ? { messages } : undefined;
		} } : {}),
		prepareRequest: (request) => {
			if (opts.callPurpose) {
				let learner = false, automatic = false;
				const messages = request.context.messages;
				for (const message of messages) {
					const id = (message as { id?: string }).id;
					const cause = nativeInputCause(message, messages.slice(0, messages.indexOf(message)));
					if (cause === "neutral") continue;
					if (id && seenInputs.has(id)) continue;
					if (id) seenInputs.add(id);
					if (cause === "learner" && id) learner = true;
					else automatic = true; // missing/unrecognized identity never grants foreground
				}
				if (automatic) opts.callPurpose.background = true;
				else if (learner) opts.callPurpose.background = false;
			}
			let messages: AgentMessage[] | void;
			try { messages = opts.validateContext?.(request.context.messages); }
			catch (error) {
				opts.requestCycle?.prepare(request);
				opts.requestCycle?.rejectLocalRequest();
				throw error;
			}
			const context = messages ? { ...request.context, messages } : request.context;
			opts.requestCycle?.prepare({ ...request, context });
			return messages ? { context } : undefined;
		},
	});
	questionLedger?.bind(agent);
	if (opts.onUsage) {
		agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && event.message.role === "assistant" && "usage" in event.message) {
				// A cancelled call is not a billed step (partial/estimated
				// usage on an aborted message is not money spent).
				const onPrimary = event.message.provider === engine.model.provider && event.message.model === engine.model.id;
				if (event.message.stopReason === "aborted" || !usageWasAdmitted(event.message.usage) || (onPrimary && opts.requestCycle && !opts.requestCycle.acceptsUsage(event.message))) return;
				opts.onUsage!(event.message.usage, `${event.message.provider}:${event.message.model}`);
			}
		});
	}
	return agent;
}

/**
 * The PROBER (agent A): the quizzing tool (quiz, or explain under free
 * recall — no nodeId either way) + ask + probe_done, lean on
 * probing doctrine. Its whole job is bracketing the learner's edge and
 * concluding with the assessment (probe_done) — which also queues the
 * handoff wake (see tools/probe.ts) and is the transcript seam the
 * handler keys teacher construction on.
 */
export function createProberAgent(ctx: ProberToolContext, opts: AgentBuildOptions = {}) {
	const record = ctx.chatStore.getChat(ctx.chatId);
	const pacing = opts.pacing ?? record?.settings?.pacing;
	const budgetMinutes = opts.budgetMinutes ?? record?.settings?.budgetMinutes;
	const proberTools = createProberTools(ctx, opts.toolToggles);
	const budgetedTools = Object.values(proberTools).map((tool) =>
		tool.name === "probe" || tool.name === "explain"
			? wrapProbeToolWithBudget(tool, ctx, pacing)
			: tool,
	);
	return baseAgentOptions("prober", { ...opts, pacing, budgetMinutes }, budgetedTools);
}

/**
 * The TEACHER (agent B): enters at planning (the probe is already
 * concluded — its assessment is in the transcript), owns plan_init and the
 * full toolset (teach questions with validated nodeId, the map, research,
 * demos).
 */
export function createTeacherAgent(
	// Optional so tests can construct a bare mock-driven agent (no storage
	// wiring): without ctx the tools fall back to the validation-free
	// question set. The handler ALWAYS passes ctx (the composition root).
	ctx?: TeacherToolContext,
	opts: AgentBuildOptions = {},
) {
	const tools = opts.tools ?? (ctx
		? {
			...createTeacherTools(ctx, opts.toolToggles),
			...((opts.toolToggles as Record<string, boolean | undefined> | undefined)?.micro_lab === false
				? {}
				: { micro_lab: microLabTool() }),
		}
		: bareQuestionTools());
	return baseAgentOptions("teacher", opts, Object.values(tools), ctx
		? nodeId => ctx.chatStore.getChat(ctx.chatId)?.tree?.nodes.some(node => node.id === nodeId) ?? false
		: undefined);
}

/** The bare teach question set (tests, bare agents): quiz with the shared
 *  authoring refinement (quizInputProblems, run in execute — returns an
 *  invalidInputResult isError result the model retries on, pi 1.0
 *  convention) but NO per-session nodeId check (no record to read),
 *  plus ask. */
export function bareQuestionTools(): Record<string, AgentTool<any>> {
	// A typed const (not an inline literal): the specific AgentTool typing
	// gives execute its precise Static input; heterogeneous records take
	// AgentTool<any>, whose loose Static would smudge it to unknown.
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = quizInputProblems(input);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the bare quiz carried NO prepareArguments at all — not even the
	// options-unwrap; now it gets the full standard heal like every tool.
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
	});
}

/**
 * The PRACTITIONER (practice sessions, owner design 2026-10-04): built
 * from turn 1 of a kind:"practice" session — no prober→teacher split,
 * no plan tools, no question tools. Its ENTIRE registry is
 * problem + conclude (tools/practice.ts); the doctrine prompt
 * (prompts/practice/) carries the method. A successful problem pose ends
 * the run, natively for a problem-only batch and via the shared stop hook
 * for a mixed batch (including caller-injected legacy output tools).
 * Practice uses ordinary final prose, not the explicit output tool.
 */
export function createPracticeAgent(ctx: PracticeToolContext, opts: AgentBuildOptions = {}) {
	// Explicit test registries bypass all builtin construction and contributions.
	if (opts.tools !== undefined) return baseAgentOptions("practice", opts, Object.values(opts.tools));
	const gate = createPracticeGate(ctx);
	return baseAgentOptions("practice", opts, Object.values(practiceTools(ctx, gate)), undefined, { gate, graphNodes: ctx.graphNodes });
}

export type ProberAgent = ReturnType<typeof createProberAgent>;
export type TeacherAgent = ReturnType<typeof createTeacherAgent>;
export type PracticeAgent = ReturnType<typeof createPracticeAgent>;
export type TeachingAgent = ProberAgent | TeacherAgent | PracticeAgent;

