import { Value } from "typebox/value";
import type { AssistantMessage, ImageContent, Usage } from "@earendil-works/pi-ai";
import type { PiEngine } from "../agent/models.ts";
import { activeCompactionOf, serializeForSummary } from "../core/compaction.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { subscribe } from "../core/events.ts";
import { formatLessonMemoryBlock } from "../core/lesson-memory.ts";
import { danglingQuestionOf, newMessageId, type LhMessage } from "../core/native-messages.ts";
import { buildAnswer, isAnswerReady, quizInputObject, type QuestionAnswerData } from "../core/question-core.ts";
import { questionDataFor } from "../core/question-data.ts";
import { parseQuizInput } from "../core/tool-parts.ts";
import { promptModelJson } from "./model-json.ts";
import { prefetchedStations } from "./recall-context.ts";
import { readSourceFigure } from "./source-figures.ts";

export interface PredictionSnapshot {
	chatId: string;
	toolCallId: string;
	modelKey: string;
	thinkingLevel: string;
	memoryVersion: string;
	sideChatCount: number;
	compactionId: string;
}

type Prediction = NonNullable<ReturnType<typeof pendingPrediction>>;
type CheckQuiz = NonNullable<ReturnType<typeof parseQuizInput>> & { type: "check"; nodeId: string };
export interface PreparedPrediction {
	explanation: string;
	checkQuiz: CheckQuiz;
	assumptions: string[];
}

export function pendingPrediction(record: ChatRecord) {
	const pending = danglingQuestionOf(record.messages);
	if (record.kind === "practice" || pending?.tool !== "quiz") return;
	const quiz = parseQuizInput(pending.input);
	const nodeId = (pending.input as { nodeId?: unknown } | undefined)?.nodeId;
	if (quiz?.type !== "predict" || typeof nodeId !== "string" || !record.tree?.nodes.some((node) => node.id === nodeId)) return;
	return { toolCallId: pending.toolCallId, quiz, nodeId };
}

export function predictionSnapshot(record: ChatRecord, prediction: Prediction, engine: Pick<PiEngine, "model" | "level">): PredictionSnapshot {
	return {
		chatId: record.id,
		toolCallId: prediction.toolCallId,
		modelKey: `${engine.model.provider}:${engine.model.id}`,
		thinkingLevel: engine.level ?? "off",
		memoryVersion: `${record.tree?.version ?? 0}:${record.memory?.updatedAt ?? ""}`,
		sideChatCount: (record.sideChats ?? []).reduce((count, thread) => count + 1 + thread.messages.length, 0),
		compactionId: activeCompactionOf(record.messages)?.id ?? "",
	};
}

export function validatePreparedPrediction(value: unknown, nodeId: string): PreparedPrediction | undefined {
	if (!value || typeof value !== "object") return;
	const { explanation, checkQuiz, assumptions } = value as Record<string, unknown>;
	if (typeof explanation !== "string" || !explanation.trim() || !Array.isArray(assumptions) ||
		!assumptions.length || !assumptions.every((item) => typeof item === "string" && item.trim())) return;
	if (!Value.Check(quizInputObject, checkQuiz) || checkQuiz.type !== "check" || checkQuiz.nodeId !== nodeId) return;
	const parsed = parseQuizInput(checkQuiz);
	if (parsed) return { explanation: explanation.trim(), checkQuiz: { ...parsed, type: "check", nodeId }, assumptions };
}

export function verifiedPredictionAnswer(record: ChatRecord, prediction: Prediction, answer: QuestionAnswerData): QuestionAnswerData | undefined {
	const reasoning = (answer as QuestionAnswerData & { reasoning?: unknown }).reasoning;
	if (answer.dismissed || answer.dontKnow || !Number.isFinite(answer.confidence) || answer.confidence! < 70 ||
		answer.thinking?.trim() || answer.note?.trim() || answer.readingThinking?.trim() ||
		answer.response?.thinking?.trim() || answer.response?.readingThinking?.trim() ||
		(typeof reasoning === "string" ? reasoning.trim() : reasoning !== undefined) ||
		answer.text?.trim() || answer.other?.trim() || answer.response?.sketch || answer.images?.answer?.length ||
		answer.images?.thinking?.length || answer.images?.readingThinking?.length ||
		record.memory?.misconceptions.some((item) => item.status === "recheck" && (!item.nodeId || item.nodeId === prediction.nodeId))) return;
	const data = questionDataFor(prediction.toolCallId, "quiz", prediction.quiz);
	if (data.mode === "text") return;
	const values = answer.answers.map((option) => option.value);
	if (!isAnswerReady(prediction.quiz, { values }) || new Set(values).size !== values.length ||
		values.some((value) => !data.options.some((option) => option.value === value))) return;
	const graded = buildAnswer(data, { values, confidence: answer.confidence }, "quiz");
	return graded.correct === true ? graded : undefined;
}

async function prepare(record: ChatRecord, prediction: Prediction, engine: PiEngine, signal: AbortSignal): Promise<PreparedPrediction | undefined> {
	const references = prefetchedStations(record, prediction.toolCallId)
		.find((entry) => (entry.details as { recallTrigger?: string }).recallTrigger === `station:${prediction.toolCallId}:${prediction.nodeId}`)?.content ?? "";
	const prompt = [
		formatLessonMemoryBlock(record, { includeHeader: true, includePlanTree: false }),
		serializeForSummary(record.messages.slice(-8)).slice(-14_000),
		references,
		`Current station ID: ${prediction.nodeId}\nPrediction question: ${JSON.stringify(prediction.quiz)}`,
	].join("\n\n");
	const isolated: PiEngine = { ...engine,
		streamFn: (model, context, options) => engine.streamFn(model, context, {
			...options, sessionId: undefined, metadata: { ...options?.metadata, praxisPredictPrep: true },
		}),
	};
	const figures: Array<{ type: "text"; text: string } | ImageContent> = [];
	if (engine.model.input.includes("image")) {
		const matches = [...references.matchAll(/^(fig_[\w-]+)：[^\n]*（sourceId: ([\w-]+)）$/gm)].slice(0, 2);
		for (const [, figureId, sourceId] of matches) {
			signal.throwIfAborted();
			const figure = await readSourceFigure(sourceId!, figureId!);
			if (!figure || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(figure.mime) ||
				figure.bytes.length > 2_000_000) continue;
			figures.push({ type: "text", text: `Original figure ${figureId} (${sourceId})` },
				{ type: "image", mimeType: figure.mime, data: figure.bytes.toString("base64") });
		}
	}
	const result = await promptModelJson(isolated, { signal, requireStop: true },
		`Prepare optional teaching material for a Praxis prediction. Return only a JSON object with explanation (student-facing Markdown in the lesson language, beginning with brief acknowledgment of a correct prediction), assumptions (a nonempty array of the core premises), and checkQuiz (one transfer question applying this mechanism, type "check", exact current nodeId). Supply the question, stable options and values, value-keyed correctAnswer and explanation for multiple choice. Use the source figure references if relevant. The explanation must stand on its own and make no claims about the learner's reasoning. Quiz schema: ${JSON.stringify(quizInputObject)}`,
		[{ type: "text", text: prompt }, ...figures]);
	return validatePreparedPrediction(result, prediction.nodeId);
}

type Current = () => PredictionSnapshot | undefined;
type Entry = {
	snapshot: PredictionSnapshot;
	controller: AbortController;
	timer: ReturnType<typeof setTimeout>;
	unsubscribe: () => void;
	ready?: PreparedPrediction;
};
type PredictionState = { entries: Map<string, Entry>; running?: Entry };
const key = Symbol.for("lh.predict-prep");
const shared = globalThis as typeof globalThis & { [key]?: PredictionState };
const state: PredictionState = (shared[key] ??= { entries: new Map() });

export function samePredictionSnapshot(a: PredictionSnapshot, b: PredictionSnapshot | undefined): boolean {
	return b !== undefined && (Object.keys(a) as (keyof PredictionSnapshot)[]).every((field) => a[field] === b[field]);
}

export function invalidatePredictPrep(chatId?: string): void {
	if (chatId === undefined) {
		for (const id of state.entries.keys()) invalidatePredictPrep(id);
		return;
	}
	const entry = state.entries.get(chatId);
	if (!entry) return;
	state.entries.delete(chatId);
	clearTimeout(entry.timer);
	entry.unsubscribe();
	entry.controller.abort();
}

export function schedulePredictPrep(
	record: ChatRecord, prediction: Prediction, engine: PiEngine, current: Current, canStart: () => boolean,
	generate = prepare, delayMs = 2000,
): void {
	const chatId = record.id;
	invalidatePredictPrep(chatId);
	if (state.entries.size >= 50) invalidatePredictPrep(state.entries.keys().next().value!);
	const snapshot = predictionSnapshot(record, prediction, engine);
	const entry: Entry = {
		snapshot, controller: new AbortController(),
		unsubscribe: subscribe((event) => {
			if (!("chatId" in event) || event.chatId !== chatId) return;
			if (event.type === "side-chats-changed" || (event.type === "compaction-changed" && event.running) ||
				(event.type === "record-changed" && !samePredictionSnapshot(snapshot, current()))) invalidatePredictPrep(chatId);
		}),
		timer: setTimeout(() => {
			if (state.running || !samePredictionSnapshot(snapshot, current()) || !canStart()) {
				invalidatePredictPrep(chatId);
				return;
			}
			state.running = entry;
			entry.timer = setTimeout(() => invalidatePredictPrep(chatId), 120_000);
			entry.timer.unref();
			void generate(record, prediction, engine, entry.controller.signal).then((ready) => {
				if (state.entries.get(chatId) !== entry) return;
				if (!ready || !samePredictionSnapshot(snapshot, current())) { invalidatePredictPrep(chatId); return; }
				clearTimeout(entry.timer);
				entry.ready = ready;
				entry.timer = setTimeout(() => invalidatePredictPrep(chatId), 60 * 60_000);
				entry.timer.unref();
			}).catch((error: unknown) => {
				if (state.entries.get(chatId) !== entry) return;
				console.warn("[predict-prep] preparation failed:", error instanceof Error ? error.name : typeof error);
				invalidatePredictPrep(chatId);
			}).finally(() => { if (state.running === entry) state.running = undefined; });
		}, delayMs),
	};
	entry.timer.unref();
	state.entries.set(chatId, entry);
}

/** One-shot, synchronous read. A late generation loses its commit slot. */
export function takePreparedPrediction(snapshot: PredictionSnapshot): PreparedPrediction | undefined {
	const entry = state.entries.get(snapshot.chatId);
	if (!entry) return;
	const ready = samePredictionSnapshot(entry.snapshot, snapshot) ? entry.ready : undefined;
	invalidatePredictPrep(snapshot.chatId);
	return ready;
}

export function predictedAssistant(engine: PiEngine, ready: PreparedPrediction): LhMessage & AssistantMessage {
	const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	return {
		id: newMessageId(), role: "assistant", model: engine.model.id, provider: engine.model.provider, api: engine.model.api,
		timestamp: Date.now(), stopReason: "toolUse", usage,
		content: [
			{ type: "text", text: ready.explanation },
			{ type: "toolCall", id: `call_${crypto.randomUUID().replaceAll("-", "")}`, name: "quiz", arguments: ready.checkQuiz },
		],
	};
}
