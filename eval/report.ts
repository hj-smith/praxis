import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { projectView } from "../src/core/view.ts";
import { derivePlanStatusesLh } from "../src/core/contracts/plan.ts";
import { failedOutputCallIds, userFacingTextOf } from "../src/core/native-messages.ts";
import { normalizeOptions, normalizeQuizType, seededRandom, shuffleOptions, type QuestionAnswerData } from "../src/core/question-core.ts";
import { answerForPresentation } from "../src/core/answer-presentation.ts";
import { parseAskInput, parseExplainInput, parseQuizInput } from "../src/core/tool-parts.ts";
import { DIMENSIONS, type DriverResult, type Metrics, type RunReport, type Scenario, type ScenarioScore } from "./types.ts";

/** Every dynamic value in HTML, including JSON and Markdown, passes this boundary. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const json = (value: unknown): string => JSON.stringify(value, null, 2) ?? "null";
const mdCell = (value: unknown): string => String(value ?? "未报告").replace(/\r?\n/g, " ").replace(/\|/g, "&#124;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const display = (value: unknown): string => value === null || value === undefined ? "未报告" : typeof value === "boolean" ? (value ? "是" : "否") : String(value);
function fence(text: string, language = ""): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), m => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${language}\n${text}\n${ticks}`;
}
export function markdownTable(headers: string[], rows: unknown[][]): string {
  return [headers, headers.map(() => "---"), ...rows].map(row => `| ${row.map(mdCell).join(" | ")} |`).join("\n");
}
export function htmlTable(headers: string[], rows: unknown[][]): string {
  return `<div class="table-scroll"><table><thead><tr>${headers.map(h => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(v => `<td>${escapeHtml(display(v))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
export function htmlDocument(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark;--bg:#f7f8fa;--card:#fff;--ink:#18212e;--muted:#526176;--line:#cbd3df;--accent:#155ca1;--warn:#815300}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 system-ui,"Microsoft YaHei",sans-serif}main{max-width:1200px;margin:auto;padding:32px 24px 80px}h1,h2,h3{line-height:1.3}h2{margin-top:40px}section{padding:24px;margin-top:24px;background:var(--card);border:1px solid var(--line);border-radius:12px}p{overflow-wrap:anywhere}.muted{color:var(--muted)}.notice{border-left:4px solid var(--warn);padding:10px 16px;background:var(--card)}a{color:var(--accent)}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%;margin:16px 0;font-size:14px}th,td{text-align:left;vertical-align:top;padding:10px 12px;border:1px solid var(--line);white-space:pre-wrap;overflow-wrap:anywhere}th{background:var(--bg)}pre{white-space:pre-wrap;overflow-wrap:anywhere;tab-size:2;font:13px/1.65 ui-monospace,Consolas,monospace}summary{cursor:pointer;color:var(--accent);font-weight:600}details{margin:16px 0}code{font-family:ui-monospace,Consolas,monospace}@media(prefers-color-scheme:dark){:root{--bg:#111821;--card:#1b2633;--ink:#edf2f7;--muted:#b1bfd0;--line:#46576c;--accent:#8ac7ff;--warn:#e8b86c}}@media print{body{background:white;color:black}main{max-width:none;padding:0}section{break-inside:avoid;border-radius:0}details{display:block}a{color:inherit}}
</style></head><body><main>${body}</main></body></html>`;
}

export const METRIC_NOTES = "学生回合只计 driver 的 text/answer/thinking/next 输入（含开场，不含 continue/retry）。讲解按 native assistant 消息计：一条消息至少有一段可见非空正文即计 1，同消息普通 text 与成功 send_to_user 合并；不再把工具调用及其投影各计一次。错误/中止生成不计讲解；工具错误或无法解析的题目不计。检查只计 quiz/explain 的 check；带 nodeId 但缺 type 的旧版题按 check，predict 不计检查；probe/recall 单列摸底，ask 不计。检查/讲解=checks÷explanations，分母为 0 时 null。visited 是 native 的先前停留节点集合（可能与 current 重叠）；走完仅指非空最终树所有节点均在 visited∪current 出现，不代表答对、理解或掌握。空响应按 driver.empty 标记。老师 token 只汇总 record.turns[].steps；评估 token 只汇总 llmUsage（学生+评审），不重复读 message.usage；任一调用缺失某用量字段，该字段总计为 null，零调用也为 null，显式 0 保留。durationMs 是教学阶段墙钟耗时（含学生模拟）；评审耗时另外汇总 llmUsage 中 judge.durationMs，总耗时为教学加评审，单位毫秒。";

/** Strict totals: an incomplete field cannot masquerade as a complete total. */
function tokens(rows: Array<{ inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }>): Metrics["teacherTokens"] {
  const sum = (key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"): number | null => rows.length && rows.every(row => typeof row[key] === "number" && Number.isFinite(row[key])) ? rows.reduce((n, row) => n + row[key]!, 0) : null;
  return { input: sum("inputTokens"), output: sum("outputTokens"), cacheRead: sum("cacheReadTokens"), cacheWrite: sum("cacheWriteTokens") };
}
export function computeMetrics(result: DriverResult): Metrics {
  const { record } = result;
  const failed = failedOutputCallIds(record.messages);
  let explanations = 0, checks = 0, probes = 0;
  const failedMessages = new Set(record.messages.filter(message => message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")).map(message => message.id));
  for (const message of record.messages) {
    if (message.role !== "assistant" || failedMessages.has(message.id)) continue;
    if (userFacingTextOf(message.content, failed).length > 0) explanations++;
  }
  for (const message of projectView(record.messages)) for (const part of message.parts) {
    if (part.state !== "input-available" && part.state !== "output-available") continue;
    if (part.sourceMessageId && failedMessages.has(part.sourceMessageId)) continue;
    const tool = part.type.slice(5);
    if (tool === "probe" && parseQuizInput(part.input) || tool === "recall" && parseExplainInput(part.input)) probes++;
    if ((tool === "quiz" && parseQuizInput(part.input)) || (tool === "explain" && parseExplainInput(part.input))) {
      const args = object(part.input), kind = normalizeQuizType(args.type);
      if (kind === "check" || (args.type === undefined && typeof args.nodeId === "string")) checks++;
    }
  }
  const tree = record.tree;
  const statuses = tree ? derivePlanStatusesLh(tree, record.messages) : { visited: new Set<string>(), current: null };
  const covered = new Set(statuses.visited);
  if (statuses.current !== null) covered.add(statuses.current);
  return {
    learnerTurns: result.turns.filter(turn => ["text", "answer", "thinking", "next"].includes(turn.input.type)).length,
    explanations, checks, probes, checkExplanationRatio: explanations ? checks / explanations : null,
    planNodes: tree?.nodes.length ?? 0, visitedPlanNodes: statuses.visited.size,
    planTraversed: !!tree?.nodes.length && tree.nodes.every(node => covered.has(node.id)),
    emptyTurns: result.turns.filter(turn => turn.empty).length, durationMs: result.durationMs,
    teacherTokens: tokens((record.turns ?? []).flatMap(turn => turn.steps)),
    evaluatorTokens: tokens(result.llmUsage), evaluatorCalls: result.llmUsage.length,
  };
}

function questionRole(tool: string, input: Record<string, unknown>): string {
  if (tool === "probe" || tool === "recall") return "摸底";
  const role = normalizeQuizType(input.type);
  return role === "predict" ? "预测" : role === "check" || typeof input.nodeId === "string" ? "检查" : "提问（角色未标明）";
}
export function renderTranscript(scenario: Scenario, result: DriverResult): string {
  const lines = [`# ${mdCell(scenario.title)}：教学实录`, "", `场景：${mdCell(scenario.id)}；会话：${mdCell(result.record.id)}；停止原因：${mdCell(result.stopReason)}`, "", `学习目标：${mdCell(scenario.goal)}`, "", "说明：以下供评审阅读，包含题目、回答和计划；隐藏思考不在正文展示。完整 native record（含所有工具参数、答案承诺与原始用量）保留在末尾 JSON 附录。", ""];
  for (const message of projectView(result.record.messages)) {
    const chunks: string[] = [];
    for (const part of message.parts) {
      if (part.type === "reasoning" || part.type === "step-start") continue;
      if (part.type === "text" && part.text?.trim()) chunks.push(part.text);
      else if (part.type === "data-plan-block") chunks.push(`#### 计划快照\n\n${fence(json(part.data), "json")}`);
      else if (part.type.startsWith("tool-")) {
        const tool = part.type.slice(5), input = object(part.input);
        if (["quiz", "explain", "probe", "recall", "ask_user_question"].includes(tool)) {
          chunks.push(`#### ${questionRole(tool, input)} · ${tool} · ${mdCell(part.toolCallId ?? "")}\n\n${String(input.question ?? "（题目缺失，见原始记录）")}`);
          if (input.details) chunks.push(String(input.details));
          const output = object(part.output);
          const answered = part.state === "output-available" && ["quiz", "ask", "explain"].includes(String(output.kind)) && Array.isArray(output.answers) ? answerForPresentation(output as unknown as QuestionAnswerData, part.input) : null;
          if (answered) {
            if (answered.options?.length) chunks.push(answered.options.map(option => `${option.index}. ${option.label}`).join("\n"));
            chunks.push(`**学生回答**：${answered.dismissed ? "已跳过" : answered.dontKnow ? "不知道" : [...answered.answers.map(answer => `${answer.index}. ${answer.label}`), answered.text, answered.other].filter(Boolean).join("；") || "（空回答）"}`);
            if (answered.thinking ?? answered.note) chunks.push(`学生作答理由：${answered.thinking ?? answered.note}`);
            if (answered.readingThinking) chunks.push(`学生阅读笔记：${answered.readingThinking}`);
            if (answered.confidence !== undefined) chunks.push(`学生自报信心：${answered.confidence}%`);
            if (answered.correct !== undefined) chunks.push(`浏览器反馈：${answered.correct ? "正确" : "错误"}`);
            if (answered.correctIndices?.length) chunks.push(`正确选项：${answered.correctIndices.map(index => `${index}. ${answered.options?.find(option => option.index === index)?.label ?? "（见原记录）"}`).join("；")}`);
            if (answered.explanation) chunks.push(`作答后讲解：${answered.explanation}`);
            if (answered.committed) chunks.push(`作答后答案承诺：${answered.committed}`);
          } else {
            const parsed = tool === "quiz" || tool === "probe" ? parseQuizInput(part.input) : tool === "ask_user_question" ? parseAskInput(part.input) : parseExplainInput(part.input);
            if (parsed && "options" in parsed) {
              const options = normalizeOptions(parsed.options);
              const ordered = tool === "quiz" || tool === "probe" ? shuffleOptions(options, seededRandom(part.toolCallId ?? "")) : options;
              if (ordered.length) chunks.push(ordered.map((option, i) => `${i + 1}. ${option.label}${option.description ? ` — ${option.description}` : ""}`).join("\n"));
            }
            chunks.push(part.state === "output-error" ? `**工具失败**：${part.errorText ?? "未知错误"}` : parsed ? "**状态：待回答。**" : "**状态：题目不完整或不合法，未作为有效题目计数；见原始记录。**");
          }
        } else if (tool === "plan_init") chunks.push(`#### 计划工具\n\n${fence(json(part.input), "json")}\n\n结果：\n\n${fence(json(part.output), "json")}`);
        else chunks.push(`#### 工具 · ${tool}\n\n状态：${part.state ?? "未报告"}；完整输入/输出见原始记录附录。${part.errorText ? `\n\n错误：${part.errorText}` : ""}`);
      } else if (part.type === "data-compaction-cut") chunks.push("**上下文压缩标记：模型曾压缩先前历史；原始 record 保留于附录。**");
      else if (part.data !== undefined) chunks.push(`#### ${mdCell(part.type)}\n\n${fence(json(part.data), "json")}`);
    }
    if (chunks.length) lines.push(`### ${message.role === "user" ? "学生" : "老师"} · ${mdCell(message.id)}`, "", ...chunks.flatMap(chunk => [chunk, ""]));
  }
  if (result.record.tree) lines.push("## 最终计划", "", markdownTable(["节点 ID", "教学内容", "摘要"], result.record.tree.nodes.map(node => [node.id, node.title, node.summary ?? ""])), "", "依赖关系：", "", ...result.record.tree.edges.map(edge => `- ${mdCell(edge.from)} → ${mdCell(edge.to)}`), "");
  lines.push("## 运行边界", "", `停止原因：${mdCell(result.stopReason)}。截断/异常：${isTruncated(result.stopReason) ? "是；仅对截至停止时的片段作评估。" : "未由停止原因标记；是否掌握仍须独立判断。"}`, "", ...result.issues.map(issue => `- ${mdCell(issue)}`), "", "<details>", "<summary>完整原始 native record JSON（评审可展开所有工具参数）</summary>", "", fence(json(result.record), "json"), "", "</details>", "");
  return lines.join("\n");
}

export function isTruncated(reason: string): boolean {
  return /max|limit|error|timeout|abort|empty|fail|truncat|budget|interrupted/i.test(reason);
}
function metricRows(metrics: Metrics): unknown[][] {
  return [["学生回合", metrics.learnerTurns], ["讲解", metrics.explanations], ["检查（不含预测/摸底）", metrics.checks], ["摸底（probe/recall）", metrics.probes], ["检查/讲解", metrics.checkExplanationRatio], ["最终计划节点", metrics.planNodes], ["已离开节点数（native visited）", metrics.visitedPlanNodes], ["位置遍历走完（非掌握）", metrics.planTraversed], ["空响应", metrics.emptyTurns], ["耗时（ms）", metrics.durationMs], ["评估模型调用", metrics.evaluatorCalls], ...(["teacherTokens", "evaluatorTokens"] as const).flatMap(kind => Object.entries(metrics[kind]).map(([key, value]) => [`${kind === "teacherTokens" ? "老师" : "评估"} token · ${key}`, value]))];
}
function dimensionRows(score: ScenarioScore): unknown[][] {
  return DIMENSIONS.map(([key, name]) => [name, score.judgement?.dimensions[key]?.score ?? null, score.judgement?.dimensions[key]?.evidence ?? "未评审"]);
}
/** Reads only the runner-owned per-scenario transcript; no path may escape outDir. */
async function loadTranscript(outDir: string, id: string): Promise<string | null> {
  const root = resolve(outDir), path = resolve(root, id, "transcript.md");
  if (!path.startsWith(root + sep)) return null;
  try { return await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export async function writeReport(outDir: string, report: RunReport): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const title = `教学评估报告：${report.label}`;
  const overview = report.scenarios.map(s => [s.scenario.id, s.scenario.title, s.stopReason, isTruncated(s.stopReason) ? "截断/异常片段" : "未标记截断", ...DIMENSIONS.map(([key]) => s.judgement?.dimensions[key]?.score ?? null)]);
  const headers = ["场景 ID", "名称", "停止原因", "边界", ...DIMENSIONS.map(([, name]) => name)];
  const md = [`# ${mdCell(title)}`, "", `开始时间：${mdCell(report.startedAt)}`, "", `Prompt 配置：${mdCell(report.prompts ?? "默认")}`, "", "## 八维评分总览", "", markdownTable(headers, overview), "", "分数缺失为未报告（JSON 中保持 null）；不将缺失评分当作 0。", "", "## 指标口径与局限", "", METRIC_NOTES, ""];
  const html = [`<h1>${escapeHtml(title)}</h1><p>开始时间：${escapeHtml(report.startedAt)}<br>Prompt 配置：${escapeHtml(report.prompts ?? "默认")}</p><h2>八维评分总览</h2>${htmlTable(headers, overview)}<p class="muted">缺失分数保持 null，不按零分参与比较。</p><h2>指标口径与局限</h2><p class="notice">${escapeHtml(METRIC_NOTES)}</p>`];
  for (const score of report.scenarios) {
    const name = `${score.scenario.id} · ${score.scenario.title}`;
    const boundary = `停止原因：${score.stopReason}；${isTruncated(score.stopReason) ? "截断/异常：仅评审已观察到的片段，不能据此判断完整教学结果。" : "未由停止原因标记截断；停止不等于学习目标已掌握。"}`;
    const judgeDurationMs = score.llmUsage.filter(usage => usage.role === "judge").reduce((total, usage) => total + usage.durationMs, 0);
    const reportedCosts = score.llmUsage.filter(usage => usage.estimatedCostUsd !== undefined);
    const estimatedCost = reportedCosts.length ? reportedCosts.reduce((sum, usage) => sum + usage.estimatedCostUsd!, 0) : null;
    const dimensions = dimensionRows(score), metrics = [...metricRows(score.metrics), ["评审耗时（ms）", judgeDurationMs], ["教学+评审总耗时（ms）", score.metrics.durationMs + judgeDurationMs],
      ["评估 CLI 已报告估算成本（USD，非订阅实扣）", estimatedCost], ["已报告成本的评估调用数", `${reportedCosts.length}/${score.llmUsage.length}`],
      ["老师实际货币成本", "未知；custom/订阅路径的 cost=0 不代表免费，保留 token 用量核查"]];
    const misconceptions = score.judgement?.misconceptions.map(m => [m.content, m.discovered, m.repaired, m.evidence]) ?? [];
    const issues = score.issues.length ? score.issues : ["未报告运行问题（不代表没有教学问题）"];
    const summary = score.judgement?.summary ?? "未完成评审，暂无总评。", improvement = score.judgement?.improvement ?? "暂无评审建议；先检查运行问题与原始记录。";
    md.push(`## ${mdCell(name)}`, "", boundary, "", `会话：${mdCell(score.chatId)}；学习目标：${mdCell(score.scenario.goal)}`, "", "### 八维分数与证据", "", markdownTable(["维度", "分数", "证据"], dimensions), "", "### 指标", "", markdownTable(["指标", "值"], metrics.map(([k, v]) => [k, display(v)])), "", "### 误解发现与修复", "", misconceptions.length ? markdownTable(["误解", "已发现", "已修复", "证据"], misconceptions.map(row => row.map(display))) : "未报告误解评审。", "", "### 问题", "", ...issues.map(issue => `- ${mdCell(issue)}`), "", "### 总评", "", summary, "", "### 改进建议", "", improvement, "");
    html.push(`<section><h2>${escapeHtml(name)}</h2><p class="notice">${escapeHtml(boundary)}</p><p>会话：${escapeHtml(score.chatId)}<br>学习目标：${escapeHtml(score.scenario.goal)}</p><h3>八维分数与证据</h3>${htmlTable(["维度", "分数", "证据"], dimensions)}<h3>指标</h3>${htmlTable(["指标", "值"], metrics)}<h3>误解发现与修复</h3>${misconceptions.length ? htmlTable(["误解", "已发现", "已修复", "证据"], misconceptions) : "<p>未报告误解评审。</p>"}<h3>问题</h3><ul>${issues.map(issue => `<li>${escapeHtml(issue)}</li>`).join("")}</ul><h3>总评</h3><p>${escapeHtml(summary)}</p><h3>改进建议</h3><p>${escapeHtml(improvement)}</p>`);
    const transcript = await loadTranscript(outDir, score.scenario.id);
    if (transcript !== null) {
      md.push("<details>", "<summary>教学实录（含完整原始记录附录）</summary>", "", transcript, "", "</details>", "");
      html.push(`<details><summary>教学实录与完整原始记录（Markdown 原文，可搜索全部工具参数）</summary><pre>${escapeHtml(transcript)}</pre></details>`);
    } else {
      md.push("教学实录未找到；预期位于本运行目录的场景子目录 transcript.md。", "");
      html.push("<p class=\"muted\">教学实录未找到；预期位于本运行目录的场景子目录 transcript.md。</p>");
    }
    html.push("</section>");
  }
  await Promise.all([writeFile(join(outDir, "report.json"), json(report) + "\n", "utf8"), writeFile(join(outDir, "report.md"), md.join("\n"), "utf8"), writeFile(join(outDir, "report.html"), htmlDocument(title, html.join("\n")), "utf8")]);
}
