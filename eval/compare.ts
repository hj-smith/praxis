import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DIMENSIONS, type RunReport, type ScenarioScore } from "./types.ts";
import { escapeHtml, htmlDocument, htmlTable, markdownTable } from "./report.ts";

type Value = number | boolean | null;
export interface ComparisonRow { scenarioId: string; field: string; before: Value; after: Value; delta: number | null }
const numeric = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const shown = (value: Value): string => value === null ? "null（未报告）" : typeof value === "boolean" ? value ? "是" : "否" : String(value);
function index(report: RunReport): Map<string, ScenarioScore> {
  if (!report || !Array.isArray(report.scenarios)) throw new Error("report.json 必须含 scenarios 数组");
  const found = new Map<string, ScenarioScore>();
  for (const scenario of report.scenarios) {
    const id = scenario?.scenario?.id;
    if (typeof id !== "string" || !id) throw new Error("report.json 的场景缺少 scenario.id");
    if (found.has(id)) throw new Error(`report.json 存在重复场景 ID：${id}`);
    found.set(id, scenario);
  }
  return found;
}
function flatten(value: unknown, prefix = ""): Map<string, Value> {
  const result = new Map<string, Value>();
  if (value === null || typeof value !== "object") return result;
  for (const [key, item] of Object.entries(value)) {
    const field = prefix ? `${prefix}.${key}` : key;
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      for (const [nested, scalar] of flatten(item, field)) result.set(nested, scalar);
    } else if (typeof item === "boolean") result.set(field, item);
    else result.set(field, numeric(item));
  }
  return result;
}
/** Union IDs are intentional: missing scenarios remain visible, never shift by row order. */
export function compareReports(before: RunReport, after: RunReport): ComparisonRow[] {
  const a = index(before), b = index(after), rows: ComparisonRow[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const left = a.get(id), right = b.get(id);
    const add = (field: string, beforeValue: Value, afterValue: Value) => rows.push({ scenarioId: id, field, before: beforeValue, after: afterValue, delta: typeof beforeValue === "number" && typeof afterValue === "number" ? afterValue - beforeValue : null });
    for (const [key, name] of DIMENSIONS) add(`评分 · ${name}`, numeric(left?.judgement?.dimensions?.[key]?.score), numeric(right?.judgement?.dimensions?.[key]?.score));
    const leftMisconceptions = new Map((left?.judgement?.misconceptions ?? []).map(item => [item.content, item]));
    const rightMisconceptions = new Map((right?.judgement?.misconceptions ?? []).map(item => [item.content, item]));
    const contents = new Set([...leftMisconceptions.keys(), ...rightMisconceptions.keys(), ...(left?.scenario.misconceptions ?? []).map(item => item.content), ...(right?.scenario.misconceptions ?? []).map(item => item.content)]);
    for (const content of [...contents].sort()) for (const [key, label] of [["discovered", "评审判定已发现"], ["repaired", "评审判定已修复"]] as const) {
      const beforeValue = leftMisconceptions.get(content)?.[key], afterValue = rightMisconceptions.get(content)?.[key];
      add(`误解 · ${content} · ${key}（${label}）`, typeof beforeValue === "boolean" ? beforeValue : null, typeof afterValue === "boolean" ? afterValue : null);
    }
    const allMetrics = (score: ScenarioScore | undefined) => {
      const fields = flatten(score?.metrics);
      if (score) {
        const judgeDuration = score.llmUsage.filter(usage => usage.role === "judge").reduce((total, usage) => total + usage.durationMs, 0);
        fields.set("judgeDurationMs", judgeDuration);
        fields.set("totalDurationMs", score.metrics.durationMs + judgeDuration);
      }
      return fields;
    };
    const leftMetrics = allMetrics(left), rightMetrics = allMetrics(right);
    for (const field of [...new Set([...leftMetrics.keys(), ...rightMetrics.keys()])].sort()) add(`指标 · ${field}`, leftMetrics.get(field) ?? null, rightMetrics.get(field) ?? null);
  }
  return rows;
}
export async function writeComparison(beforeDir: string, afterDir: string, outDir = afterDir): Promise<void> {
  const readReport = async (dir: string): Promise<RunReport> => JSON.parse(await readFile(join(dir, "report.json"), "utf8")) as RunReport;
  const [before, after] = await Promise.all([readReport(beforeDir), readReport(afterDir)]);
  const a = index(before), b = index(after);
  const rows = compareReports(before, after);
  const header = ["场景 ID", "字段", "A", "B", "差值 B−A"];
  const tableRows = rows.map(row => [row.scenarioId, row.field, shown(row.before), shown(row.after), row.delta === null ? typeof row.before === "boolean" && typeof row.after === "boolean" ? row.before === row.after ? "无变化" : `${shown(row.before)} → ${shown(row.after)}` : "null（不可计算）" : `${row.delta > 0 ? "+" : ""}${Number(row.delta.toFixed(6))}`]);
  const missing = [...new Set([...a.keys(), ...b.keys()])].sort().filter(id => !a.has(id) || !b.has(id)).map(id => `${id}：${!a.has(id) ? "A" : "B"} 缺少该场景，分数与指标差值保持 null`);
  const note = "按 scenario.id 匹配，使用场景 ID 并集；分差与指标差均为 B−A。任一侧未报告的分数或指标保持 null，不按 0 补齐。误解按 content 原文匹配，对比评审判定的 discovered（已发现）与 repaired（已修复），缺失保持 null；这些判定不等于客观掌握。布尔指标仅显示状态变化。计数、token、耗时的增加不自动代表教学改善；模型评审有随机性，截断片段与完整教学不可等同。";
  const title = `教学评估 A/B 对比：${before.label} → ${after.label}`;
  const source = `A：${resolve(beforeDir)}（${before.startedAt}）；B：${resolve(afterDir)}（${after.startedAt}）`;
  const md = [`# ${title.replace(/[<>\r\n]/g, " ")}`, "", source, "", note, "", "## 缺失场景", "", ...(missing.length ? missing : ["两次运行的场景 ID 集合一致。"]), "", "## 评分与指标差", "", markdownTable(header, tableRows), "", "## 停止边界", "", markdownTable(["场景 ID", "A 停止原因", "B 停止原因"], [...new Set([...a.keys(), ...b.keys()])].sort().map(id => [id, a.get(id)?.stopReason ?? null, b.get(id)?.stopReason ?? null])), ""].join("\n");
  const html = htmlDocument(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(source)}</p><p class="notice">${escapeHtml(note)}</p><h2>缺失场景</h2><ul>${(missing.length ? missing : ["两次运行的场景 ID 集合一致。"]).map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ul><h2>评分与指标差</h2>${htmlTable(header, tableRows)}<h2>停止边界</h2>${htmlTable(["场景 ID", "A 停止原因", "B 停止原因"], [...new Set([...a.keys(), ...b.keys()])].sort().map(id => [id, a.get(id)?.stopReason ?? null, b.get(id)?.stopReason ?? null]))}`);
  await mkdir(outDir, { recursive: true });
  await Promise.all([writeFile(join(outDir, "compare.md"), md, "utf8"), writeFile(join(outDir, "compare.html"), html, "utf8")]);
}
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    console.log("用法：tsx eval/compare.ts <A运行目录> <B运行目录> [--out 输出目录]\n默认写入 B目录/compare.md 与 compare.html，差值为 B−A。"); return;
  }
  if (!(args.length === 2 || args.length === 4 && args[2] === "--out") || args.slice(0, 2).some(arg => arg.startsWith("--"))) throw new Error("用法：tsx eval/compare.ts <A运行目录> <B运行目录> [--out 输出目录]");
  const outDir = resolve(args[3] ?? args[1]!);
  await writeComparison(resolve(args[0]!), resolve(args[1]!), outDir);
  console.log(`A/B 对比已写入：${join(outDir, "compare.md")}\n${join(outDir, "compare.html")}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
