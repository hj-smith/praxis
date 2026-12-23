/**
 * Server-side L2 per-station freezing service.
 * When a plan station transitions to `visited`, freezes that station's transcript span
 * into an immutable L2 summary in ChatRecord.memory (and merges any surfaced L1 items),
 * so future compactions and rebuilds never re-summarize earlier stations.
 */
import type { Usage } from "@earendil-works/pi-ai";
import {
	applyLessonMemoryPatch,
	buildStationSummaryPrompt,
	deterministicStationSummary,
	mergeStationSummary,
	parseStationSummaryResponse,
	unfrozenVisitedStations,
	type ChatStore,
	type LessonStationSummary,
	type StationMessageSpan,
} from "../core/index.ts";
import { emit } from "../core/events.ts";
import type { PiEngine } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { isTurnRunning } from "./turn-liveness.ts";

const STATION_FREEZER_SYSTEM_PROMPT =
	"You freeze one completed tutoring station into a concise, structured JSON station summary and L1 memory updates. Return strict JSON only, grounded strictly in the provided station transcript.";

export type StationSummarizer = (prompt: string, engine: PiEngine) => Promise<{ text: string; usage: Usage }>;

async function subagentStationSummarizer(prompt: string, engine: PiEngine): Promise<{ text: string; usage: Usage }> {
	let usage: Usage = {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const { text } = await runSubagent([], {
		role: "researcher" as never,
		prompt,
		engine,
		systemPrompt: STATION_FREEZER_SYSTEM_PROMPT,
		onUsage: (u) => { usage = u; },
	});
	return { text, usage };
}

export interface LessonMemoryServiceDeps {
	chatStore: ChatStore;
	engine: PiEngine;
	modelId: string;
	canStart?: () => boolean;
	/** Injectable summarizer for tests. */
	summarize?: StationSummarizer;
}

interface LessonMemoryRuntimeState {
	inFlight: Map<string, Promise<LessonStationSummary[]>>;
}

const g = globalThis as typeof globalThis & { __lhLessonMemory?: LessonMemoryRuntimeState };
function runtimeState(): LessonMemoryRuntimeState {
	return (g.__lhLessonMemory ??= { inFlight: new Map() });
}

export async function awaitStationMemoryFreeze(chatId: string): Promise<void> {
	const running = runtimeState().inFlight.get(chatId);
	if (running) await running;
}

async function freezeSingleStation(
	deps: LessonMemoryServiceDeps,
	chatId: string,
	span: StationMessageSpan,
	opts: { deterministicOnly?: boolean } = {},
): Promise<LessonStationSummary | null> {
	const record = deps.chatStore.getChat(chatId);
	if (!record || !deps.chatStore.updateMemory) return null;
	if (record.memory?.stationSummaries.some((s) => s.nodeId === span.node.id)) return null;

	let frozenSummary: LessonStationSummary;
	let patch = {};
	let usage: Usage | undefined;

	if (opts.deterministicOnly) {
		frozenSummary = deterministicStationSummary(span.node, span.messages);
	} else {
		const summarize = deps.summarize ?? subagentStationSummarizer;
		const prompt = buildStationSummaryPrompt(span.node, span.messages, record.memory);
		try {
			const res = await summarize(prompt, deps.engine);
			usage = res.usage;
			const parsed = parseStationSummaryResponse(res.text, span.node, span.messages, { model: deps.modelId });
			frozenSummary = parsed.summary;
			patch = parsed.patch;
		} catch (err) {
			console.warn(`[chat ${chatId}] station freeze LLM call failed for ${span.node.id}, falling back to deterministic summary:`, err);
			frozenSummary = deterministicStationSummary(span.node, span.messages);
		}
	}

	const hasSummary = Boolean(frozenSummary.covered || frozenSummary.stuckPoint || frozenSummary.breakthrough);
	if (hasSummary) {
		const saved = deps.chatStore.updateMemory(chatId, (current) => {
			const withSummary = mergeStationSummary(current, frozenSummary, record.tree);
			return Object.keys(patch).length > 0 ? applyLessonMemoryPatch(withSummary, patch) : withSummary;
		});
		if (!saved) return null;
		emit("record-changed", { chatId });
	}
	if (usage && (usage.input > 0 || usage.output > 0 || usage.totalTokens > 0) && deps.chatStore.getChat(chatId)) {
		deps.chatStore.appendTurnUsage(chatId, {
			id: `mem_freeze_${span.node.id}_${crypto.randomUUID().slice(0, 8)}`,
			messageId: span.throughMessageId,
			at: frozenSummary.frozenAt,
			model: deps.modelId,
			steps: [{
				inputTokens: usage.input,
				outputTokens: usage.output,
				cacheReadTokens: usage.cacheRead,
				cacheWriteTokens: usage.cacheWrite,
				cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
				reasoningTokens: usage.reasoning ?? 0,
			}],
		});
	}

	return hasSummary ? frozenSummary : null;
}

/** Freeze any visited plan stations that do not yet have an immutable L2 summary.
 *  Caps foreground latency by freezing at most `maxLlmStations` with the model
 *  (prioritizing the most recent visited stations) and letting any older overflow
 *  stations use deterministic summaries immediately so rebuilds never stall. */
export async function freezeVisitedStations(
	deps: LessonMemoryServiceDeps,
	chatId: string,
	opts: { maxLlmStations?: number; allowWhileTurnRunning?: boolean; deterministicFallback?: boolean } = {},
): Promise<LessonStationSummary[]> {
	if (process.env.NODE_ENV === "test" && !deps.summarize && !opts.deterministicFallback) return [];
	const maxLlm = Math.max(0, opts.maxLlmStations ?? 3);
	const existing = runtimeState().inFlight.get(chatId);
	if (existing) return maxLlm === 0 ? [] : existing;

	const run = (async () => {
		if (!opts.allowWhileTurnRunning && isTurnRunning(chatId)) return [];
		if (deps.canStart?.() === false) return [];
		const record = deps.chatStore.getChat(chatId);
		if (!record || !deps.chatStore.updateMemory) return [];

		const pending = unfrozenVisitedStations(record);
		if (pending.length === 0) return [];

		// Prioritize the newest visited stations for LLM summarization; older stations
		// beyond maxLlm (or all stations when maxLlm === 0 on the foreground POST ack path)
		// still get frozen deterministically if requested so rebuilds never stall.
		const llmBatch = maxLlm > 0 ? pending.slice(-maxLlm) : [];
		const olderBatch = maxLlm > 0 ? pending.slice(0, Math.max(0, pending.length - maxLlm)) : pending;

		const frozen: LessonStationSummary[] = [];
		if (opts.deterministicFallback) {
			for (const span of olderBatch) {
				const s = await freezeSingleStation(deps, chatId, span, { deterministicOnly: true });
				if (s) frozen.push(s);
			}
		}

		// Freeze up to 2 stations in parallel to keep rebuild latency snappy.
		const concurrency = 2;
		for (let i = 0; i < llmBatch.length; i += concurrency) {
			const group = llmBatch.slice(i, i + concurrency);
			const results = await Promise.all(
				group.map((span) => freezeSingleStation(deps, chatId, span, {
					deterministicOnly: process.env.NODE_ENV === "test" && !deps.summarize,
				})),
			);
			for (const s of results) {
				if (s) frozen.push(s);
			}
		}
		return frozen;
	})();

	runtimeState().inFlight.set(chatId, run);
	try {
		return await run;
	} finally {
		if (runtimeState().inFlight.get(chatId) === run) runtimeState().inFlight.delete(chatId);
	}
}

/** Fire-and-forget station freeze at turn settle (mirrors kickCompaction). */
export function kickStationMemoryFreeze(
	buildDeps: () => LessonMemoryServiceDeps | null,
	chatId: string,
): void {
	if (process.env.NODE_ENV === "test") return;
	if (runtimeState().inFlight.has(chatId)) return;
	const deps = buildDeps();
	if (!deps || deps.canStart?.() === false) return;
	const record = deps.chatStore.getChat(chatId);
	if (!record || unfrozenVisitedStations(record).length === 0) return;
	void freezeVisitedStations(deps, chatId, { maxLlmStations: 2 }).catch((err) => {
		console.error(`[chat ${chatId}] background station memory freeze failed:`, err);
	});
}
