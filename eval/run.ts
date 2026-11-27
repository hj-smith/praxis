import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { constants, setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.ts";
import { runScenario } from "./driver.ts";
import { simulateStudent } from "./student.ts";
import { judgeLesson } from "./judge.ts";
import { LlmError } from "./llm.ts";
import { computeMetrics, renderTranscript, writeReport } from "./report.ts";
import type { DriverResult, RunReport, Scenario, ScenarioScore } from "./types.ts";

interface Options { scenarios?: string[]; prompts?: string; label: string; maxTurns?: number; appDir?: string }
export function parseArgs(args: string[]): Options {
  const options: Options = { label: "baseline" };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!["--scenarios", "--prompts", "--label", "--max-turns", "--app-dir"].includes(flag!)) throw new Error(`未知参数：${flag}`);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${flag} 需要值`);
    if (flag === "--scenarios") options.scenarios = value.split(",").filter(Boolean);
    if (flag === "--prompts") options.prompts = path.resolve(value);
    if (flag === "--app-dir") options.appDir = path.resolve(value);
    if (flag === "--label") options.label = value;
    if (flag === "--max-turns") {
      options.maxTurns = Number(value);
      if (!Number.isInteger(options.maxTurns) || options.maxTurns < 1) throw new Error("--max-turns 必须为正整数");
    }
  }
  return options;
}

async function main() {
  if (process.argv.includes("--help")) {
    console.log("npx tsx eval/run.ts [--scenarios id1,id2] [--prompts 目录] [--label 名字] [--max-turns N] [--app-dir 已构建应用目录]");
    return;
  }
  setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
  const cli = process.env.EVAL_LLM_PROVIDER !== "claude" ? null : spawnSync(process.platform === "win32" ? "claude.exe" : "claude", ["--version"], { encoding: "utf8", timeout: 15000, windowsHide: true });
  if (cli && (cli.error || cli.status !== 0)) throw new Error(`Claude CLI preflight failed (${cli.status}): ${cli.error?.message ?? cli.stderr}; check CLI/resource availability before starting paid evaluation`);
  const options = parseArgs(process.argv.slice(2));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const appDir = path.resolve(options.appDir ?? process.env.LH_EVAL_APP_DIR ?? root);
  const scenarioDir = path.join(root, "eval/scenarios");
  const all = await Promise.all((await readdir(scenarioDir)).filter(f => f.endsWith(".json")).sort().map(async file => JSON.parse(await readFile(path.join(scenarioDir, file), "utf8")) as Scenario));
  const scenarios = options.scenarios ? options.scenarios.map(id => {
    const scenario = all.find(item => item.id === id);
    if (!scenario) throw new Error(`场景不存在：${id}`);
    return scenario;
  }) : all;
  if (!scenarios.length) throw new Error("没有选中的场景");
  const startedAt = new Date().toISOString();
  const label = options.label.replace(/[^\p{L}\p{N}_.-]/gu, "_") || "baseline";
  const outDir = path.join(root, "eval/out", `${startedAt.replace(/[:.]/g, "-")}-${label}`);
  await mkdir(outDir, { recursive: true });
  const report: RunReport = { label: options.label, startedAt, prompts: options.prompts, scenarios: [] };
  const buildId = (await readFile(path.join(appDir, ".next", "BUILD_ID"), "utf8")).trim();
  await writeFile(path.join(outDir, "run-options.json"), JSON.stringify({ ...options, appDir, startedAt, scenarios: scenarios.map(s => s.id), node: process.version, serverMode: "production", buildId, models: { teacher: process.env.EVAL_TEACHER_MODEL ?? "group/smart-split", student: process.env.EVAL_STUDENT_MODEL ?? "auto/deepseek-v4.1-flash", judge: process.env.EVAL_JUDGE_MODEL ?? "group/smart-split" }, evaluatorBaseUrl: process.env.EVAL_LLM_BASE_URL ?? "http://127.0.0.1:3425/v1" }, null, 2));
  console.log(`评测输出：${outDir}`);
  const server = await startServer({ root, appDir, scratchDir: path.join(outDir, "runtime"), prompts: options.prompts, port: 3301 });
  let failed = false;
  try {
    for (const scenario of scenarios) {
      const scenarioOut = path.join(outDir, scenario.id);
      await mkdir(scenarioOut, { recursive: true });
      console.log(`[${scenario.id}] 开始，最多 ${Math.min(options.maxTurns ?? scenario.maxLearnerTurns, scenario.maxLearnerTurns)} 个学生回合`);
      const checkpoint = async (result: DriverResult) => {
        await writeFile(path.join(scenarioOut, "record.json"), JSON.stringify(result.record, null, 2));
        await writeFile(path.join(scenarioOut, "driver.json"), JSON.stringify(result, null, 2));
        await writeFile(path.join(scenarioOut, "transcript.md"), renderTranscript(scenario, result));
        console.log(`[${scenario.id}] 回合 ${result.turns.length}，${(result.durationMs / 1000).toFixed(1)} 秒，${result.stopReason}`);
      };
      const result = await runScenario({ baseUrl: server.baseUrl, scenario, maxTurns: Math.min(options.maxTurns ?? scenario.maxLearnerTurns, scenario.maxLearnerTurns), student: simulateStudent, onCheckpoint: checkpoint });
      await checkpoint(result);
      console.log(`[${scenario.id}] 评审中`);
      let judgement: ScenarioScore["judgement"] = null;
      try {
        const judged = await judgeLesson(scenario, result);
        judgement = judged.value;
        result.llmUsage.push(...judged.usage);
      } catch (error) {
        if (error instanceof LlmError) result.llmUsage.push(...error.usage);
        result.issues.push(`评审失败：${error instanceof Error ? error.message : String(error)}`);
        failed = true;
      }
      const score: ScenarioScore = { scenario, chatId: result.record.id, label: options.label, startedAt: result.startedAt, stopReason: result.stopReason, metrics: computeMetrics(result), judgement, issues: result.issues, llmUsage: result.llmUsage };
      await writeFile(path.join(scenarioOut, "scores.json"), JSON.stringify(score, null, 2));
      await writeFile(path.join(scenarioOut, "driver.json"), JSON.stringify(result, null, 2));
      report.scenarios.push(score);
      await writeReport(outDir, report);
      if (result.stopReason === "error") failed = true;
      console.log(`[${scenario.id}] 已产出 scores.json`);
    }
  } finally {
    await server.stop();
  }
  console.log(`报告：${path.join(outDir, "report.md")}\nHTML：${path.join(outDir, "report.html")}`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
