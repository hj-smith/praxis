import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { runScenario, learnerHistory, awaitingHandoff } from "./driver.ts";
import { computeMetrics, escapeHtml, renderTranscript } from "./report.ts";
import { compareReports } from "./compare.ts";
import { newAnswerResult, newUserMessage } from "../src/core/native-messages.ts";
import type { ChatRecord } from "../src/core/contracts/chat.ts";
import type { ChatInput } from "../src/core/input-events.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { RunReport, Scenario, ScenarioScore } from "./types.ts";

const scenario: Scenario = { id: "fixture", title: "协议验证", language: "zh", opening: "我想学习", profile: "知道一加一", misconceptions: [], goal: "理解加法", maxLearnerTurns: 2 };
const question = { question: "1 + 1 = ?", options: [{ label: "2", value: "two" }, { label: "3", value: "three" }], correctAnswer: "two", explanation: "HIDDEN_FEEDBACK" };
const assistant = (content: unknown[], id: string): LhMessage => ({ id, role: "assistant", content, timestamp: 1, stopReason: "toolUse", api: "test", provider: "test", model: "test" } as unknown as LhMessage);

test("HTTP→分块 SSE→待答脱敏→浏览器洗牌评分→反馈留档", async () => {
  const record: ChatRecord = { id: "fixture-chat", title: "fixture", createdAt: "2026-01-01", updatedAt: "2026-01-01", messages: [] };
  const received: ChatInput[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.url === "/api/chats") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ id: record.id })); return; }
      const input = (JSON.parse(body) as { input: ChatInput }).input;
      received.push(input);
      if (input.type === "text") record.messages.push(newUserMessage(input.text), assistant([{ type: "thinking", thinking: "HIDDEN_THINKING" }, { type: "text", text: "先看这个问题。" }, { type: "toolCall", id: "q1", name: "probe", arguments: question }], "pose"));
      if (input.type === "answer") record.messages.push(newAnswerResult(input.toolCallId, "probe", input.answer), assistant([{ type: "text", text: "两个单位合起来就是二。" }], "reaction"));
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ ok: true })); return;
    }
    if (req.url?.endsWith("/stream")) {
      res.setHeader("Content-Type", "text/event-stream");
      res.write('data: {"type":"turn-settled"}\r\n\r\nda');
      setImmediate(() => res.end('ta: [DONE]\r\n\r\n'));
      return;
    }
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(record));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address === "object");
  let students = 0, checkpoints = 0;
  try {
    const result = await runScenario({ baseUrl: `http://127.0.0.1:${address.port}`, scenario, maxTurns: 2,
      student: async context => {
        students++;
        assert.ok(context.question);
        assert.doesNotMatch(context.history, /HIDDEN_FEEDBACK|HIDDEN_THINKING|correctAnswer/);
        assert.doesNotMatch(JSON.stringify(context.question), /correctAnswer|explanation|correctIndices/);
        return { value: { text: "应该是二", values: ["two"], confidence: 70, thinking: "一个再加一个。" }, usage: [] };
      }, onCheckpoint: async () => { checkpoints++; },
    });
    assert.equal(students, 1); assert.ok(checkpoints >= 2);
    assert.equal(result.stopReason, "max_turns"); assert.equal(result.turns.length, 2);
    const answer = received[1]; assert.equal(answer?.type, "answer");
    if (answer?.type !== "answer") return;
    assert.equal(answer.answer.correct, true); assert.equal(answer.answer.tool, "probe");
    assert.equal(answer.answer.confidence, 70);
    assert.equal(answer.answer.options?.find(o => o.index === answer.answer.answers[0]?.index)?.label, "2");
    assert.match(learnerHistory(result.record), /HIDDEN_FEEDBACK/);
    assert.doesNotMatch(learnerHistory(result.record), /HIDDEN_THINKING/);
    const metrics = computeMetrics(result);
    assert.equal(metrics.learnerTurns, 2); assert.equal(metrics.probes, 1); assert.equal(metrics.emptyTurns, 0);
    assert.equal(metrics.teacherTokens.input, null);
    assert.match(renderTranscript(scenario, result), /应该|一个再加一个|two/);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test("handoff 已有老师可见回复时不因漏掉 plan_init 而假超时", () => {
  const record: ChatRecord = { id: "handoff", title: "handoff", createdAt: "2026-01-01", updatedAt: "2026-01-01", messages: [
    assistant([{ type: "toolCall", id: "done", name: "probe_done", arguments: {} }], "probe"),
    { id: "done-result", role: "toolResult", toolCallId: "done", toolName: "probe_done", content: [], isError: false, timestamp: 1 } as LhMessage,
  ] };
  assert.equal(awaitingHandoff(record), true);
  record.messages.push(assistant([{ type: "text", text: "摸底结束。" }], "prober-close"));
  assert.equal(awaitingHandoff(record), true);
  record.messages.push({ id: "handoff-marker", role: "custom", customType: "probe-handoff", content: "Plan next", display: true, timestamp: 2 } as LhMessage);
  assert.equal(awaitingHandoff(record), true);
  record.messages.push(assistant([{ type: "text", text: "这是我的教学路线，你想调整吗？" }], "teacher"));
  assert.equal(awaitingHandoff(record), false);
});

test("A/B按场景ID匹配、缺失评分不冒充0；HTML正文转义", () => {
  const partial = (id: string): ScenarioScore => ({ scenario: { ...scenario, id }, chatId: id, label: "x", startedAt: "2026-01-01", stopReason: "max_turns", metrics: { learnerTurns: 2 } as ScenarioScore["metrics"], judgement: null, issues: [], llmUsage: [] });
  const a: RunReport = { label: "A", startedAt: "2026-01-01", scenarios: [partial("one"), partial("two")] };
  const b: RunReport = { ...a, label: "B", scenarios: [partial("two"), partial("one")] };
  const rows = compareReports(a, b);
  assert.ok(rows.filter(row => row.field.startsWith("评分")).every(row => row.delta === null));
  assert.ok(rows.filter(row => row.field.includes("learnerTurns")).every(row => row.delta === 0));
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
});
