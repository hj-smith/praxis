import type { ChatRecord, PlanBlockData } from "../src/core/contracts/chat.ts";
import type { ChatInput } from "../src/core/input-events.ts";
import { pendingQuestionOf, probeDoneResultIds } from "../src/core/native-messages.ts";
import { findPendingToolCall, toolQuestionKind, QUESTION_TOOLS } from "../src/core/pending.ts";
import { projectView, type LhViewPart } from "../src/core/view.ts";
import { parseAskInput, parseExplainInput, parseQuizInput } from "../src/core/tool-parts.ts";
import { answerForPresentation } from "../src/core/answer-presentation.ts";
import { buildAnswer, normalizeOptions, normalizeQuizType, resolveCorrect, seededRandom, shuffleOptions, toClientQuestion, type QuestionData, type QuestionAnswerData } from "../src/core/question-core.ts";
import type { DriverOptions, DriverResult, StudentReply, VisibleQuestion } from "./types.ts";
import { LlmError } from "./llm.ts";

/** The exact browser dock authority, including native occurrence identity. */
export function pendingQuestion(record: ChatRecord) {
  return findPendingToolCall(projectView(record.messages), pendingQuestionOf(record.messages));
}

function questionData(tool: string, id: string, input: unknown): QuestionData | undefined {
  const kind = toolQuestionKind(tool);
  const quiz = kind === "quiz" ? parseQuizInput(input) : undefined;
  const ask = kind === "ask" ? parseAskInput(input) : undefined;
  const explain = kind === "explain" ? parseExplainInput(input) : undefined;
  const parsed = quiz ?? ask ?? explain;
  if (!parsed) return undefined;
  const options = normalizeOptions(quiz?.options ?? ask?.options ?? []);
  const ordered = quiz ? shuffleOptions(options, seededRandom(id)) : options;
  const q: QuestionData = {
    id, kind, question: parsed.question, context: parsed.details,
    questionType: quiz ? normalizeQuizType(quiz.type) : undefined,
    mode: kind === "explain" || (kind === "ask" && !options.length) ? "text" : "multiSelect" in parsed && parsed.multiSelect === true ? "multi-select" : "single-select",
    options: ordered, createdAt: new Date().toISOString(),
  };
  if (quiz) {
    const resolved = resolveCorrect(quiz.correctAnswer, ordered);
    if (resolved.error) throw new Error(resolved.error);
    q.correctIndices = resolved.indices;
    q.explanation = quiz.explanation;
  }
  if (explain) q.committedAnswer = explain.correctAnswer;
  return q;
}

function questionLines(q: QuestionData): string[] {
  return [q.question, ...(q.context ? [q.context] : []), ...q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`)];
}

function visiblePart(part: LhViewPart): string[] {
  if (part.type === "text") return part.text?.trim() ? [part.text] : [];
  if (part.type === "data-plan-block") {
    const block = part.data as PlanBlockData | undefined;
    return block?.nodes?.map(n => `Plan: ${n.title}`) ?? [];
  }
  const tool = part.type.slice("tool-".length);
  if (!(QUESTION_TOOLS as readonly string[]).includes(tool)) return [];
  if (part.state === "input-available" && part.toolCallId) {
    const q = questionData(tool, part.toolCallId, part.input);
    return q ? questionLines(q) : [];
  }
  if (part.state !== "output-available" || !part.output || typeof part.output !== "object") return [];
  const raw = part.output as QuestionAnswerData;
  if (!["quiz", "ask", "explain"].includes(raw.kind) || !Array.isArray(raw.answers)) return [];
  const a = answerForPresentation(raw, part.input);
  const lines = [a.questionText, ...(a.options ?? []).map(o => `${o.index}. ${o.label}`), `Learner answer: ${a.dismissed ? "Skipped" : a.dontKnow ? "I don't know" : [...a.answers.map(x => x.label), a.text, a.other].filter(Boolean).join("; ")}`];
  // Only an answered card may reveal these fields. Never serialize raw input/output.
  if (a.thinking ?? a.note) lines.push(`Learner reasoning: ${a.thinking ?? a.note}`);
  if (a.readingThinking) lines.push(`Learner reading notes: ${a.readingThinking}`);
  if (a.correct !== undefined) lines.push(`Feedback: ${a.correct ? "Correct" : "Incorrect"}`);
  if (a.correctIndices?.length) lines.push(`Correct options: ${a.correctIndices.map(i => a.options?.find(o => o.index === i)?.label ?? i).join("; ")}`);
  if (a.committed) lines.push(`Answer feedback: ${a.committed}`);
  if (a.explanation) lines.push(`Explanation (available after answering): ${a.explanation}`);
  return lines;
}

/** A whitelist projection: no teacher reasoning, hidden plan args, or pending keys. */
export function learnerHistory(record: ChatRecord): string {
  return projectView(record.messages).flatMap(m => {
    const lines = m.parts.flatMap(visiblePart);
    return lines.length ? [`${m.role === "user" ? "Learner" : "Teacher"}:\n${lines.join("\n")}`] : [];
  }).join("\n\n");
}

async function checkedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${url}: HTTP ${response.status} ${(await response.text()).slice(0, 2000)}`);
  return response;
}

async function waitForDone(url: string): Promise<string[]> {
  const response = await checkedFetch(url, { signal: AbortSignal.timeout(15 * 60_000), headers: { Accept: "text/event-stream" } });
  if (!response.body) throw new Error("SSE response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const errors: string[] = [];
  const consume = (line: string): boolean => {
    if (!line.startsWith("data:")) return false;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return true;
    if (data) {
      const event = JSON.parse(data) as { type?: string; errorText?: string; error?: string; message?: string };
      if (event.type === "error" || event.type === "turn-error") errors.push(event.errorText ?? event.error ?? event.message ?? data);
    }
    return false;
  };
  try {
    while (true) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (consume(line)) return errors;
      }
      if (chunk.done) {
        if (buffer && consume(buffer.replace(/\r$/, ""))) return errors;
        throw new Error("SSE closed before [DONE]");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function answerInput(q: QuestionData, tool: string, reply: StudentReply): ChatInput {
  const values = [...new Set(reply.values ?? [])];
  if (values.some(v => !q.options.some(o => o.value === v))) throw new Error("Student selected an unknown option value");
  if (q.mode === "single-select" && values.length > 1) throw new Error("Student selected multiple options for single-select");
  if (q.mode === "text" && !reply.text?.trim()) throw new Error("Student returned an empty text answer; text questions require explicit learner wording even for uncertainty");
  if (q.mode !== "text" && !reply.dontKnow && !values.length && !(q.kind === "ask" && (reply.other?.trim() || reply.text?.trim()))) throw new Error("Student returned no selectable answer");
  return { type: "answer", toolCallId: q.id, answer: buildAnswer(q, {
    values, dontKnow: reply.dontKnow,
    text: q.mode === "text" ? reply.text : undefined,
    other: q.kind === "ask" && q.mode !== "text" ? reply.other ?? (!values.length ? reply.text : undefined) : undefined,
    thinking: q.mode !== "text" ? reply.thinking : undefined,
    confidence: q.kind === "quiz" ? reply.confidence ?? 50 : undefined,
  }, tool) };
}

const TURN_POLL_MS = 500;
const CONFLICT_WAIT_MS = 30_000;
const SETTLE_WAIT_MS = 15 * 60_000;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type SessionRecord = ChatRecord & { turnInFlight?: boolean; compacting?: boolean; turnError?: string };

/** The wake that follows probe_done starts a separate server-owned teacher run. */
export function awaitingHandoff(record: ChatRecord): boolean {
  if (record.tree?.nodes.length || pendingQuestion(record) || probeDoneResultIds(record.messages).size === 0) return false;
  const handoff = record.messages.findLastIndex(message => message.role === "custom" && message.customType === "probe-handoff");
  // A settled teacher reply is the handoff evidence even if it omitted plan_init.
  // Missing planning is a teaching-quality finding, not an unfinished HTTP turn.
  if (handoff >= 0 && record.messages.slice(handoff + 1).some(message => message.role === "assistant")) return false;
  const parts = projectView(record.messages).flatMap(m => m.parts);
  return !parts.some(p => p.type === "tool-plan_init" && p.state === "output-available" && (p.output as { ok?: boolean } | undefined)?.ok === true);
}

function inputContext(record: ChatRecord): string {
  // Visible changes or a new native question occurrence invalidate an unsent reply.
  return JSON.stringify([learnerHistory(record), pendingQuestion(record)?.key ?? null]);
}

export async function runScenario(options: DriverOptions): Promise<DriverResult> {
  if (!Number.isSafeInteger(options.maxTurns) || options.maxTurns < 1) throw new Error("maxTurns must be a positive integer");
  const start = Date.now();
  const base = options.baseUrl.replace(/\/$/, "");
  const created = await (await checkedFetch(`${base}/api/chats`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: options.scenario.title }) })).json() as { id: string };
  if (!created.id) throw new Error("Session creation returned no id");
  const recordUrl = `${base}/api/chats/${encodeURIComponent(created.id)}`;
  const readRecord = async () => {
    const record = await (await checkedFetch(recordUrl)).json() as SessionRecord;
    if (!Array.isArray(record.messages) || record.id !== created.id) throw new Error("Invalid session record response");
    return record;
  };
  const result: DriverResult = { record: await readRecord(), turns: [], stopReason: "max_turns", issues: [], startedAt: new Date(start).toISOString(), durationMs: 0, llmUsage: [] };
  const checkpoint = async () => { result.durationMs = Date.now() - start; await options.onCheckpoint?.(result); };
  // One trace includes every automatic teacher run caused by its accepted input.
  const settle = async (attachFirst = true): Promise<void> => {
    const deadline = Date.now() + SETTLE_WAIT_MS;
    let handoffDeadline: number | undefined;
    let attach = attachFirst;
    while (true) {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for teacher/compaction to settle");
      if (attach) {
        const errors = await waitForDone(`${recordUrl}/stream`);
        if (errors.length) throw new Error(errors.join("; "));
      }
      result.record = await readRecord();
      const state = result.record as SessionRecord;
      if (state.turnError) throw new Error(state.turnError);
      const lastAssistant = state.messages.findLast(m => m.role === "assistant");
      if (lastAssistant?.role === "assistant" && lastAssistant.stopReason === "error") throw new Error(lastAssistant.errorMessage ?? "Teacher provider failed");
      const busy = state.turnInFlight === true || state.compacting === true;
      if (!busy && !awaitingHandoff(state)) return;
      // There can be an idle registry gap before the probe→teacher wake claims its run.
      if (!busy) {
        handoffDeadline ??= Date.now() + CONFLICT_WAIT_MS;
        if (Date.now() >= handoffDeadline) throw new Error("Timed out waiting for probe→teacher handoff/plan");
      } else handoffDeadline = undefined;
      await delay(TURN_POLL_MS);
      attach = true;
    }
  };
  const nextStudentInput = async (): Promise<ChatInput | null> => {
    const pending = pendingQuestion(result.record);
    const q = pending ? questionData(pending.tool, pending.toolCallId, pending.input) : undefined;
    if (pending && !q) throw new Error("Pending question failed the browser display parser");
    const question: VisibleQuestion | undefined = q && pending ? { ...toClientQuestion(q), tool: pending.tool } : undefined;
    const student = await options.student({ scenario: options.scenario, history: learnerHistory(result.record), ...(question ? { question } : {}) });
    result.llmUsage.push(...student.usage);
    if (student.value.done && !pending) return null;
    if (q && pending) return answerInput(q, pending.tool, student.value);
    if (student.value.text.trim()) return { type: "text", text: student.value.text };
    throw new Error("Student returned empty text without done");
  };
  let input: ChatInput = { type: "text", text: options.scenario.opening };
  let preparedContext: string | undefined;
  for (let index = 0; index < options.maxTurns; index++) {
    const turnStart = Date.now();
    const before = new Set(result.record.messages.map(m => m.id));
    let error: string | undefined;
    try {
      let conflictDeadline: number | undefined;
      let conflicts = 0;
      while (true) {
        const response = await fetch(`${base}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: created.id, input }), signal: AbortSignal.timeout(120_000) });
        if (response.status !== 409) {
          if (!response.ok) throw new Error(`POST ${base}/api/chat: HTTP ${response.status} ${(await response.text()).slice(0, 2000)}`);
          await response.text(); // release the acknowledgement socket before attaching
          break;
        }
        await response.body?.cancel().catch(() => {});
        conflictDeadline ??= Date.now() + CONFLICT_WAIT_MS;
        if (++conflicts > 60 || Date.now() >= conflictDeadline) throw new Error("A turn is already running — bounded 409 recovery exhausted");
        // A refused input never landed. Wait for the owning run, then re-read its authority.
        await settle();
        const refreshedContext = inputContext(result.record);
        if (preparedContext !== undefined && preparedContext !== refreshedContext) {
          const refreshed = await nextStudentInput();
          if (refreshed === null) {
            result.stopReason = "learner_done";
            await checkpoint();
            return result;
          }
          input = refreshed;
          preparedContext = refreshedContext;
        }
        // If the context did not change, retry the exact same event/body.
      }
      await settle();
    } catch (e) {
      if (e instanceof LlmError) result.llmUsage.push(...e.usage);
      error = e instanceof Error ? e.message : String(e);
    }
    // Even a failed transport can have persisted input/output; keep that native evidence.
    if (error) {
      try { result.record = await readRecord(); } catch (e) { error = [error, `Record fetch: ${e instanceof Error ? e.message : String(e)}`].filter(Boolean).join("; "); }
    }
    const added = result.record.messages.filter(m => !before.has(m.id));
    const empty = !projectView(added.filter(m => m.role === "assistant")).some(m => m.parts.some(p => p.type !== "data-plan-block" && visiblePart(p).length));
    const providerErrors = added.filter(m => m.role === "assistant" && m.stopReason === "error").map(m => m.role === "assistant" ? m.errorMessage ?? "Teacher provider failed" : "");
    const savedError = (result.record as ChatRecord & { turnError?: string }).turnError;
    error = [error, ...providerErrors, savedError].filter(Boolean).join("; ") || undefined;
    result.turns.push({ index, input, startedAt: new Date(turnStart).toISOString(), durationMs: Date.now() - turnStart, newMessageIds: added.map(m => m.id), empty, ...(error ? { error } : {}) });
    if (empty) result.issues.push(`Turn ${index}: no learner-visible explanation or question`);
    if (error) { result.issues.push(`Turn ${index}: ${error}`); result.stopReason = "error"; }
    await checkpoint();
    if (error || index + 1 >= options.maxTurns) break;
    try {
      preparedContext = inputContext(result.record);
      const next = await nextStudentInput();
      if (next === null) { result.stopReason = "learner_done"; await checkpoint(); break; }
      input = next;
    } catch (e) {
      if (e instanceof LlmError) result.llmUsage.push(...e.usage);
      result.issues.push(`Student: ${e instanceof Error ? e.message : String(e)}`);
      result.stopReason = "error";
      await checkpoint();
      break;
    }
  }
  result.durationMs = Date.now() - start;
  return result;
}
