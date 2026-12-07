/**
 * THE COMPACTION SERVICE (owner round 14, 2026-10-05): the trigger
 * plumbing around core/compaction's pure cuts and markers.
 *
 * TOPOLOGY (why this is simple): question and problem poses TERMINATE
 * their runs, so the "user is thinking" pause is always a BETWEEN-RUNS
 * window. Compaction therefore never touches a live run:
 *
 *   - SETTLE KICK — a turn settles (onFinish, after persist) and the
 *     projected context is over threshold: the summary starts NOW, in
 *     the background, while the learner reads/answers — usually done
 *     long before the next input arrives.
 *   - TURN-START GATE — every turn (client POST or wake) awaits any
 *     in-flight compaction for its chat BEFORE appends or beginTurn;
 *     if the record is STILL over threshold (cold sessions, kicks that
 *     lost their engine), compaction runs synchronously inside the
 *     request. Structurally gated: nothing model-facing for the chat
 *     interleaves with a running compaction (owner ruling — minimal
 *     surface for anything to go wrong).
 *   - OVERFLOW RECOVERY — a run that dies on context length needs no
 *     special path: the next turn's gate compacts and the fresh run
 *     starts small.
 *
 * The summary is written by the session's OWN conversation model (owner
 * ruling) via the zero-tool one-shot sub-agent seam; its usage lands in
 * the chat's append-only turns log (the money channel) keyed by the
 * marker's id.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import {
	activeCompactionOf,
	buildCompactionPrompt,
	compactionCutIndex,
	composeLayeredCompactionSummary,
	COMPACTION_RESERVE_TOKENS,
	currentStationMessagesSinceFrozen,
	estimateContextTokens,
	estimateTokens,
	newCompactionMarker,
	planTreeToText,
	serializeForSummary,
	toLlmMessages,
	unfrozenVisitedStations,
	type CompactionDetails,
	type ChatRecord,
	type LhMessage,
	type LhMarkerMessage,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { awaitStationMemoryFreeze, freezeVisitedStations } from "./lesson-memory.ts";

/** The summarizer's system prompt — server-owned operational framing,
 *  not model-facing doctrine (buildCompactionPrompt carries the shape). */
const SUMMARIZER_SYSTEM_PROMPT =
	"You are the session-compaction summarizer for a tutoring agent. You receive the transcript span to summarize and write exactly the summary the instructions demand — nothing else, no preamble, no meta-commentary.";

/** The one-shot summary call: zero tools, one turn, text out. The engine
 *  is the chat's own conversation engine (owner ruling: the session's
 *  model writes its own summary). Injectable for tests. */
export type Summarizer = (prompt: string, engine: PiEngine) => Promise<{ summary: string; usage: Usage }>;

/** The production summarizer over the sub-agent seam. */
async function subagentSummarizer(prompt: string, engine: PiEngine): Promise<{ summary: string; usage: Usage }> {
	let usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const { text, newMessages } = await runSubagent([], {
		// The engine override is always present (the chat's own conversation
		// engine — owner ruling), so the role label never resolves an
		// engine; "researcher" is the least-wrong existing ModelRole label
		// for a one-shot text job (the cast documents the dead path).
		role: "researcher" as never,
		prompt,
		engine,
		systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
		// Operational work for the foreground conversation, not a worker task.
		onUsage: (u) => {
			usage = u;
		},
	});
	// A provider-declared incomplete response is not a usable checkpoint,
	// even when it contains nonempty text. Match Pi's compaction failure
	// semantics: leave the existing history and prior summary untouched.
	if (newMessages.some((message) => message.role === "assistant" && message.stopReason === "length")) {
		throw new Error("Compaction summary hit the output limit and is incomplete");
	}
	return { summary: text, usage };
}

/** Everything the service needs from its host (chat-handler wires the
 *  production versions; tests inject). */
export interface CompactionDeps {
	/** Eligibility only for NEW runs; structural waits still apply. */
	canStart?: () => boolean;
	chatStore: ChatStore;
	/** The chat's conversation engine — also the summarizer's. */
	engine: PiEngine;
	/** provider:id of the engine (usage + marker provenance). */
	modelId: string;
	/** The session kind (summarizer wording: tutor vs practice). */
	kind: "teach" | "practice" | "probe";
	/** The effective trigger threshold, RESOLVED by the caller:
	 *  min(settings threshold, contextWindow − reserve) — the owner's
	 *  effective-trigger ruling. The catalog window lookup is the
	 *  caller's (chat-handler has the model id at hand). */
	thresholdTokens: number;
	/** Optional UTF-8 byte trigger for CLI transports with a per-message byte cap. */
	maxInputBytes?: number;
	/** Target UTF-8 byte ceiling for the post-compaction kept tail + prompt. */
	rebuildTargetBytes?: number;
	/** Measure the exact UTF-8 byte size of a projected request. */
	measureInputBytes?: (messages: readonly LhMessage[]) => number;
	/** Maximum UTF-8 byte size for a single summarizer prompt; oversized spans chunk automatically. */
	summarizeMaxBytes?: number;
	/** Opt-in reasoning accounting; absent/false uses the original heuristic. */
	includeReasoning?: boolean;
	/** The composed system prompt's token estimate (chars/4) — the
	 *  projection the provider actually receives starts with it. */
	systemPromptTokens: number;
	/** Trigger against a prospective request without recording/summarizing
	 * its new cargo. The cut and summary still use only saved history. */
	projectMessages?: (record: ChatRecord) => readonly LhMessage[];
	/** Injectable summarizer (tests); default = the sub-agent one-shot. */
	summarize?: Summarizer;
	/** Force an L1+L2 layered rebuild compaction (e.g. on model switch or CLI cold rebuild)
	 *  even when below the raw token/byte ceiling. */
	forceLayeredRebuild?: boolean;
}

// ─── the registry (module-global on globalThis, jobs.ts's pattern) ─────────

interface CompactionState {
	inFlight: Map<string, Promise<boolean>>;
}
const g = globalThis as typeof globalThis & { __lhCompaction?: CompactionState };
function state(): CompactionState {
	return (g.__lhCompaction ??= { inFlight: new Map() });
}

/** Is a compaction running for this chat? (The client status event's
 *  server-side twin — tests and the SSE emitter read it.) */
export function compactionInFlight(chatId: string): boolean {
	return state().inFlight.has(chatId);
}

/** Await any in-flight compaction for the chat — the structural gate
 *  every model interaction for the chat passes through. */
export async function awaitCompaction(chatId: string): Promise<void> {
	const running = state().inFlight.get(chatId);
	if (running) await running;
}

// ─── the effective threshold (owner ruling: min(setting, window − reserve)) ─

/** Resolve the effective trigger. Unknown window → the setting alone
 *  (honest: no fake window — the catalog-index precedent). */
export function effectiveThresholdTokens(settingTokens: number | undefined, contextWindowTokens: number | undefined): number {
	const setting = settingTokens ?? 150_000;
	if (contextWindowTokens === undefined) return setting;
	return Math.min(setting, Math.max(contextWindowTokens - COMPACTION_RESERVE_TOKENS, 1));
}

// ─── the estimate over the ACTIVE projection ────────────────────────────────

/** The projected context estimate: what the next LLM call would carry.
 *  THE TRIGGER LAW (pi's, verified 2026-10-05): anchor on the last
 *  assistant message's provider-reported usage — it already counted
 *  the system prompt, tool declarations, and the provider's own
 *  tokenizer — and chars/4-estimate ONLY messages appended after it.
 *  estimateContextTokens refuses anchors that predate a compaction
 *  marker (that usage described context the next request will NOT
 *  carry), so the fallback path runs the plain heuristic over the
 *  CUT-HONORED projection (never the dropped span) plus the additive
 *  prompt term the anchor would have covered. Supplying a model opts into
 *  reasoning-aware estimates; the service supplies it only when enabled. */
export function projectedContextTokens(messages: readonly LhMessage[], systemPromptTokens: number, model?: PiEngine["model"]): number {
	const est = estimateContextTokens(messages, model);
	if (est.lastUsageIndex !== null) return est.tokens;
	return estimateTokens(toLlmMessages(messages as readonly AgentMessage[]) as unknown as readonly LhMessage[], model) + systemPromptTokens;
}

function exceedsCompactionBudget(deps: CompactionDeps, record: ChatRecord): { exceeded: boolean; tokensBefore: number; byBytes: boolean } {
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	const projected = deps.projectMessages?.(record) ?? record.messages;
	const tokensBefore = projectedContextTokens(projected, deps.systemPromptTokens, model);
	const byTokens = tokensBefore > deps.thresholdTokens;
	const byBytes = deps.maxInputBytes !== undefined && deps.measureInputBytes !== undefined
		&& deps.measureInputBytes(projected) > deps.maxInputBytes;
	return { exceeded: byTokens || byBytes, tokensBefore, byBytes };
}

function addUsage(total: Usage, next: Usage): Usage {
	return {
		input: total.input + next.input,
		output: total.output + next.output,
		cacheRead: total.cacheRead + next.cacheRead,
		cacheWrite: total.cacheWrite + next.cacheWrite,
		cacheWrite1h: (total.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0),
		reasoning: (total.reasoning ?? 0) + (next.reasoning ?? 0),
		totalTokens: total.totalTokens + next.totalTokens,
		cost: {
			input: total.cost.input + next.cost.input,
			output: total.cost.output + next.cost.output,
			cacheRead: total.cost.cacheRead + next.cost.cacheRead,
			cacheWrite: total.cost.cacheWrite + next.cost.cacheWrite,
			total: total.cost.total + next.cost.total,
		},
	};
}

function truncateTextUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const suffix = "\n…[truncated for summary chunk]";
	const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= limit) lo = mid;
		else hi = mid - 1;
	}
	return text.slice(0, lo).trimEnd() + suffix;
}

/** Run the summarizer in one shot when it fits, or roll through bounded UTF-8 chunks
 *  so summarizing a huge uncompacted session never trips the model's own input cap. */
async function summarizeSpan(
	deps: CompactionDeps,
	summaryMessages: readonly LhMessage[],
	priorSummary: string | null,
	planTreeText: string | null,
	summarize: Summarizer,
): Promise<{ summary: string; usage: Usage }> {
	const formatFull = (prior: string | null, text: string) =>
		prior ? `[SYSTEM NOTE — prior compaction summary, still authoritative where not superseded]\n${prior}\n\n${text}` : text;

	const maxBytes = deps.summarizeMaxBytes;
	const fullPrompt = buildCompactionPrompt({
		spanText: formatFull(priorSummary, serializeForSummary(summaryMessages)),
		planTreeText,
		kind: deps.kind,
	});
	if (!maxBytes || Buffer.byteLength(fullPrompt, "utf8") <= maxBytes) {
		return summarize(fullPrompt, deps.engine);
	}

	const overhead = Buffer.byteLength(buildCompactionPrompt({ spanText: "", planTreeText, kind: deps.kind }), "utf8");
	const chunkBudget = Math.max(16_000, maxBytes - overhead - 16_000);
	const maxSingleEntryBytes = Math.max(4_000, Math.floor(chunkBudget / 2));

	const chunks: string[] = [];
	let currentParts: string[] = [];
	let currentBytes = 0;
	for (const message of summaryMessages) {
		const raw = serializeForSummary([message]);
		if (!raw) continue;
		const serialized = truncateTextUtf8(raw, maxSingleEntryBytes);
		const entryBytes = Buffer.byteLength(serialized, "utf8") + 2;
		if (currentParts.length > 0 && currentBytes + entryBytes > chunkBudget) {
			chunks.push(currentParts.join("\n\n"));
			currentParts = [serialized];
			currentBytes = entryBytes;
		} else {
			currentParts.push(serialized);
			currentBytes += entryBytes;
		}
	}
	if (currentParts.length > 0) chunks.push(currentParts.join("\n\n"));
	if (chunks.length === 0) return summarize(fullPrompt, deps.engine);

	let rollingSummary = priorSummary;
	let totalUsage: Usage = {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	for (const chunk of chunks) {
		const boundedPrior = rollingSummary ? truncateTextUtf8(rollingSummary, Math.max(8_000, Math.floor(chunkBudget / 3))) : null;
		const prompt = buildCompactionPrompt({
			spanText: formatFull(boundedPrior, chunk),
			planTreeText,
			kind: deps.kind,
		});
		const step = await summarize(prompt, deps.engine);
		totalUsage = addUsage(totalUsage, step.usage);
		const trimmed = step.summary.trim();
		if (!trimmed) return { summary: "", usage: totalUsage };
		rollingSummary = trimmed;
	}
	return { summary: rollingSummary ?? "", usage: totalUsage };
}

/** Pick a cut index that also satisfies byte-budget rebuild targets when present. */
function chooseCompactionCut(
	deps: CompactionDeps,
	record: ChatRecord,
	model: PiEngine["model"] | undefined,
	byBytes: boolean,
): number {
	const messages = record.messages;
	let cut = compactionCutIndex(messages, undefined, model);
	if (cut === 0 && deps.forceLayeredRebuild && (record.memory?.stationSummaries.length ?? 0) > 0) {
		let latestFrozenIdx = -1;
		for (const summary of record.memory!.stationSummaries) {
			if (!summary.throughMessageId) continue;
			const idx = messages.findIndex((m) => m.id === summary.throughMessageId);
			if (idx > latestFrozenIdx) latestFrozenIdx = idx;
		}
		if (latestFrozenIdx >= 0 && latestFrozenIdx + 1 < messages.length) {
			cut = latestFrozenIdx + 1;
		}
	}
	const targetBytes = deps.rebuildTargetBytes ?? (deps.maxInputBytes ? Math.floor(deps.maxInputBytes * 0.85) : undefined);
	if (!byBytes || !deps.measureInputBytes || !targetBytes) return cut;

	const summaryAllowanceBytes = 14_000;
	const fits = (idx: number) => idx > 0 && idx < messages.length
		&& deps.measureInputBytes!(messages.slice(idx)) + summaryAllowanceBytes <= targetBytes;
	if (fits(cut)) return cut;

	for (const keepTokens of [12_000, 8_000, 4_000, 2_000, 500]) {
		const candidate = compactionCutIndex(messages, keepTokens, model);
		if (candidate > cut && candidate < messages.length) {
			cut = candidate;
			if (fits(cut)) return cut;
		}
	}
	return cut;
}

// ─── the compaction run ─────────────────────────────────────────────────────

/** Run one compaction for the chat (the registry mutex is HELD by the
 *  caller — ensureCompacted). Reads the record fresh, cuts, summarizes,
 *  inserts the marker after the summarized messages, records usage,
 *  notifies. Never throws upward past the registry cleanup. */
async function compact(deps: CompactionDeps, chatId: string): Promise<boolean> {
	// The actual start seam, shared by preflight, background, and manual
	// callers. An earlier request check is insufficient: a competing answer
	// may claim ownership while ensureCompacted awaits the structural gate.
	// There is no await between this check and starting the summary; an
	// already-running compaction is still awaited by every preflight.
	if (isTurnRunning(chatId)) return false;
	await awaitStationMemoryFreeze(chatId);
	let record = deps.chatStore.getChat(chatId);
	if (!record) return false;
	const model = deps.includeReasoning ? deps.engine.model : undefined;
	const check = exceedsCompactionBudget(deps, record);
	if (!check.exceeded && !deps.forceLayeredRebuild) return false; // settled beneath while we waited
	const tokensBefore = check.tokensBefore;

	// Freeze any newly visited stations into immutable L2 summaries before compacting
	// so we never re-summarize completed stations (no chained summary-of-summary drift).
	if (record.tree && unfrozenVisitedStations(record).length > 0 && (process.env.NODE_ENV !== "test" || deps.forceLayeredRebuild)) {
		await freezeVisitedStations(
			{
				chatStore: deps.chatStore,
				engine: deps.engine,
				modelId: deps.modelId,
				canStart: deps.canStart,
			},
			chatId,
			{ maxLlmStations: 3, deterministicFallback: true },
		);
		record = deps.chatStore.getChat(chatId) ?? record;
	}

	const messages = record.messages;
	const cut = chooseCompactionCut(deps, record, model, check.byBytes || Boolean(deps.forceLayeredRebuild));
	if (cut <= 0 || cut >= messages.length) return false; // no history can be dropped

	// The previous compaction's kept boundary (chained compactions
	// summarize the old summary + what rode after it).
	const previous = activeCompactionOf(messages);
	const prevKept = previous ? messages.findIndex((m) => m.id === previous.details.firstKeptMessageId) : -1;
	// ANTI-CHURN GUARD: when the cut cannot advance past the previous
	// kept boundary, the span is empty (or repeats it) — the kept tail
	// alone carries the projection and re-summarizing the same span
	// cannot shrink it. Reachable only when the threshold sits below
	// kept-tail + summary (a hand-edited record below the settings
	// floor); skipping keeps the loop honest instead of churning.
	const hasLayeredMemory = Boolean(
		record.memory && (
			record.memory.stationSummaries.length > 0
			|| record.memory.misconceptions.length > 0
			|| record.memory.openPromises.length > 0
			|| record.memory.sharedAnchors.length > 0
		),
	);
	if (previous && prevKept !== -1 && cut <= prevKept) {
		console.info(
			`[chat ${chatId}] compaction skipped — the kept tail alone exceeds the threshold (raise it or shrink the tail)`,
		);
		return false;
	}

	// The span: from the PREVIOUS kept boundary through the cut.
	let spanStart = 0;
	let priorSummary: string | null = null;
	if (previous && prevKept > 0) {
		spanStart = prevKept;
		priorSummary = previous.content;
	}
	const span = messages.slice(spanStart, cut);
	// The separately supplied prior summary replaces all summary markers
	// in this span. Without a resolved prior boundary, retain the existing
	// legacy fallback rather than silently discarding summary-only context.
	const summaryMessages = priorSummary
		? span.filter((m) => m.role !== "custom" || m.customType !== "compaction")
		: span;
	const planTreeText = planTreeToText(record.tree, messages);

	emit("compaction-changed", { chatId, running: true });
	try {
		const summarize = deps.summarize ?? subagentSummarizer;
		let trimmed = "";
		let usage: Usage = {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		if (hasLayeredMemory && (record.memory?.stationSummaries.length ?? 0) > 0) {
			// Layered L1+L2 mode: never re-summarize frozen L2 stations (no chained compaction).
			// Summarize ONLY the current active station's pre-cut messages if any exist.
			const currentStationSpan = currentStationMessagesSinceFrozen(record, cut);
			let currentStationNote = "";
			if (currentStationSpan.length >= 4) {
				const step = await summarizeSpan(deps, currentStationSpan, null, planTreeText, summarize);
				currentStationNote = step.summary.trim();
				usage = step.usage;
			}
			trimmed = composeLayeredCompactionSummary(record, currentStationNote).trim();
		} else {
			const res = await summarizeSpan(deps, summaryMessages, priorSummary, planTreeText, summarize);
			usage = res.usage;
			const rawSummary = res.summary.trim();
			trimmed = hasLayeredMemory && rawSummary
				? composeLayeredCompactionSummary(record, rawSummary).trim()
				: rawSummary;
		}
		if (!trimmed) return false; // an empty summary is a refusal artifact — leave the record honest

		const firstKept = messages[cut]!;
		const details: CompactionDetails = {
			firstKeptMessageId: firstKept.id,
			tokensBefore,
			model: deps.modelId,
			at: new Date().toISOString(),
		};
		const marker = newCompactionMarker(trimmed, details);
		// Re-read: the learner may skip or toggle while the summary runs.
		// The marker goes where the summarized chat ended, so the result
		// matches compacting first and acting after (#518).
		const current = deps.chatStore.getChat(chatId);
		if (!current) throw new Error(`Chat not found: ${chatId}`);
		const end = messages.length;
		deps.chatStore.saveMessages(chatId, [...current.messages.slice(0, end), marker, ...current.messages.slice(end)]);
		// The money channel: the summary is a real model call on the
		// session's own engine — its usage keys to the marker (provenance:
		// the transcript shows the compaction divider at the marker).
		deps.chatStore.appendTurnUsage(chatId, {
			id: crypto.randomUUID(),
			messageId: marker.id,
			at: details.at,
			model: deps.modelId,
			steps: [
				{
					inputTokens: usage.input,
					outputTokens: usage.output,
					cacheReadTokens: usage.cacheRead,
					cacheWriteTokens: usage.cacheWrite,
					cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
					reasoningTokens: usage.reasoning ?? 0,
				},
			],
		});
		// Notify-then-fetch: the record gained the marker (the client's
		// dividers appear) and the status event ends the send gate.
		emit("record-changed", { chatId });
		return true;
	} catch (err) {
		// A failed compaction leaves the record untouched — the next
		// turn-start gate retries (the same self-healing law as the
		// extraction trigger).
		console.error(`[chat ${chatId}] compaction failed:`, err);
		return false;
	} finally {
		emit("compaction-changed", { chatId, running: false });
	}
}

/**
 * The gate + trigger in one: await any in-flight compaction, then — if
 * the record is STILL over threshold — run one synchronously (the
 * caller's request waits; the owner's structural-gate ruling). Idempotent
 * under concurrency through the registry mutex.
 * Returns true when this call itself ran and committed a compaction marker.
 */
export async function ensureCompacted(deps: CompactionDeps, chatId: string): Promise<boolean> {
	// Skipped under tests, the extraction-trigger precedent: scripted
	// chats are fixtures — the service itself is tested directly with an
	// injected summarizer.
	if (process.env.NODE_ENV === "test" && !deps.summarize) return false;
	await awaitCompaction(chatId);
	// Another fresh preflight may have started a summary after our initial
	// structural check. Join it BEFORE any eligibility/threshold early exit:
	// those checks govern new runs, never permission to bypass a live one.
	const concurrent = state().inFlight.get(chatId);
	if (concurrent) {
		await concurrent;
		return false;
	}
	if (deps.canStart?.() === false) return false;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return false;
	if (!exceedsCompactionBudget(deps, record).exceeded && !deps.forceLayeredRebuild) return false;
	const admitted = state().inFlight.get(chatId);
	if (admitted) {
		await admitted;
		return false;
	}
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	try {
		return await run;
	} finally {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	}
}

/**
 * The settle kick (fire-and-forget): the turn settled, the learner is
 * about to read/answer — if the projection is over threshold, the
 * summary starts NOW and finishes inside the pause. Wired at
 * chat-handler's onFinish tail; engineless or over-threshold-nothing
 * are silent no-ops. The next turn's ensureCompacted gate picks up
 * whatever this leaves running.
 */
export function kickCompaction(buildDeps: () => CompactionDeps | null, chatId: string): void {
	if (state().inFlight.has(chatId)) return;
	const deps = buildDeps();
	if (!deps || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record) return;
	if (!exceedsCompactionBudget(deps, record).exceeded) return;
	const run = compact(deps, chatId);
	state().inFlight.set(chatId, run);
	void run.finally(() => {
		if (state().inFlight.get(chatId) === run) state().inFlight.delete(chatId);
	});
}
