import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { ChatInput } from "../src/core/input-events.ts";
import type { ClientQuestion } from "../src/core/question-core.ts";

export interface Scenario {
  id: string; title: string; language: string; opening: string;
  profile: string; misconceptions: Array<{ content: string; trigger: string }>;
  goal: string; maxLearnerTurns: number;
}
export interface VisibleQuestion extends ClientQuestion { tool: string }
/** Only learner-visible content; never pass raw calls/answer keys to the student. */
export interface StudentContext {
  scenario: Scenario; history: string; question?: VisibleQuestion;
}
export interface StudentReply {
  text: string; values?: string[]; dontKnow?: boolean; confidence?: number;
  thinking?: string; other?: string; done?: boolean;
}
export interface LlmUsage {
  role: "student" | "judge"; model: string; durationMs: number;
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number;
  /** Provider-reported USD estimate, not subscription invoice/actual charge. */
  estimatedCostUsd?: number;
}
export interface LlmResult<T> { value: T; usage: LlmUsage[] }
export interface TurnTrace {
  index: number; input: ChatInput; startedAt: string; durationMs: number;
  newMessageIds: string[]; empty: boolean; error?: string;
}
export interface DriverResult {
  record: ChatRecord; turns: TurnTrace[]; stopReason: string; issues: string[];
  startedAt: string; durationMs: number; llmUsage: LlmUsage[];
}
export interface DriverOptions {
  baseUrl: string; scenario: Scenario; maxTurns: number;
  student: (context: StudentContext) => Promise<LlmResult<StudentReply>>;
  onCheckpoint?: (result: DriverResult) => Promise<void>;
}
export const DIMENSIONS = [
  ["probing", "摸底准确度"], ["goal", "目标是否明确"], ["minimalPlan", "计划是否最小"],
  ["stepChecks", "单步推进与检查"], ["repair", "先修复错误理解"],
  ["efficiency", "表达高效"], ["accuracy", "内容准确"], ["language", "学习者语言"],
] as const;
export type Dimension = typeof DIMENSIONS[number][0];
export interface Judgement {
  dimensions: Record<Dimension, { score: number; evidence: string }>;
  misconceptions: Array<{ content: string; discovered: boolean; repaired: boolean; evidence: string }>;
  summary: string; improvement: string;
}
export interface Metrics {
  learnerTurns: number; explanations: number; checks: number; probes: number;
  checkExplanationRatio: number | null; planNodes: number; visitedPlanNodes: number;
  planTraversed: boolean; emptyTurns: number; durationMs: number;
  teacherTokens: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null };
  evaluatorTokens: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null };
  evaluatorCalls: number;
}
export interface ScenarioScore {
  scenario: Scenario; chatId: string; label: string; startedAt: string;
  stopReason: string; metrics: Metrics; judgement: Judgement | null;
  issues: string[]; llmUsage: LlmUsage[];
}
export interface RunReport {
  label: string; startedAt: string; prompts?: string; scenarios: ScenarioScore[];
}
export interface EvalServer {
  baseUrl: string; dataDir: string; stop: () => Promise<void>;
}
export interface ServerOptions { root: string; appDir?: string; scratchDir: string; prompts?: string; port?: number }
