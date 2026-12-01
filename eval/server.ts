import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, mkdtemp, open, readFile, readdir, copyFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { isValidSegmentPath } from "../src/core/prompt-segments.ts";
import type { EvalServer, ServerOptions } from "./types.ts";

type EvalSettings = Record<string, unknown> & { agent?: Record<string, unknown> };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function ensurePortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", error => reject(new Error(`Cannot use 127.0.0.1:${port}: ${error.message}`)));
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => probe.close(error => error ? reject(error) : resolve()));
  });
}

async function mirrorPrompts(source: string, destination: string, root: string): Promise<Record<string, boolean>> {
  const switches: Record<string, boolean> = {};
  const sourceRoot = path.resolve(source);
  const walk = async (directory: string, relative = ""): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`Prompt mirror cannot contain symlinks: ${entry.name}`);
      const key = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(absolute, key); continue; }
      if (!entry.isFile() || !isValidSegmentPath(key)) throw new Error(`Invalid prompt mirror segment: ${key}`);
      const original = key === "system-prompt.md" ? path.join(root, "src", "agent", key) : path.join(root, "src", "agent", "prompts", ...key.split("/"));
      await readFile(original); // Unknown/removed segments must fail instead of silently doing nothing.
      const target = path.join(destination, ...key.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(absolute, target);
      switches[key] = true;
    }
  };
  await walk(sourceRoot);
  if (!Object.keys(switches).length) throw new Error(`Prompt mirror is empty: ${sourceRoot}`);
  return switches;
}

/** Start an isolated production server and remove its working directory on stop. */
export async function startServer(options: ServerOptions): Promise<EvalServer> {
  const root = path.resolve(options.root);
  const appDir = path.resolve(options.appDir ?? process.env.LH_EVAL_APP_DIR ?? root);
  const buildId = await readFile(path.join(appDir, ".next", "BUILD_ID"), "utf8").catch(() => "");
  if (!buildId.trim()) throw new Error(`Missing .next/BUILD_ID under ${appDir}; select an already-built application with --app-dir`);
  const port = options.port ?? 3301;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid server port");
  await ensurePortFree(port);
  const scratchBase = path.resolve(options.scratchDir);
  await mkdir(scratchBase, { recursive: true });
  const scratch = await mkdtemp(path.join(scratchBase, "lh-eval-server-"));
  try {
    return await launchServer(options, appDir, port, scratch);
  } catch (error) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

async function launchServer(options: ServerOptions, appDir: string, port: number, scratch: string): Promise<EvalServer> {
  const dataDir = path.join(scratch, "data");
  await mkdir(dataDir, { recursive: true });
  const authFile = path.join(scratch, "auth.json");
  const settingsFile = process.env.LH_EVAL_SETTINGS_FILE;
  const settings: EvalSettings = settingsFile ? JSON.parse(await readFile(settingsFile, "utf8")) : {};
  // Baseline uses source prompts. A supplied mirror explicitly enables exactly its files.
  const switches = options.prompts ? await mirrorPrompts(options.prompts, path.join(dataDir, "prompts"), appDir) : {};
  settings.agent = { ...settings.agent, prompts: switches };
  let auth = {};
  if (process.env.EVAL_LLM_PROVIDER !== "claude" || process.env.EVAL_TEACHER_MODEL) {
    const baseUrl = (process.env.EVAL_LLM_BASE_URL || "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
    const id = "0123456789abcdef0123456789abcdef";
    const teacher = process.env.EVAL_TEACHER_MODEL || "group/smart-split";
    const cheap = process.env.EVAL_STUDENT_MODEL || "auto/deepseek-v4.1-flash";
    const vision = process.env.EVAL_VISION_MODEL ?? teacher;
    const ids = [...new Set([teacher, cheap, vision])];
    settings.customProvider = { baseUrl, authMode: "keyless", credentialBindingId: id,
      models: ids.map(model => ({ id: model, context: 128000, maxTokens: 8192, reasoning: true, image: model === vision })) };
    settings.models = Object.fromEntries([["strong", teacher], ["cheap", cheap], ["vision", vision]].map(([slot, model]) => [slot, { model: { provider: "custom", id: model }, thinkingLevel: "low" }]));
    settings.graph = { enabled: false };
    auth = { __learnharness_custom_provider_binding: JSON.stringify({ version: 1, id, baseUrl, authMode: "keyless" }) };
  }
  await writeFile(authFile, JSON.stringify(auth) + "\n", { mode: 0o600, flag: "wx" });
  await writeFile(path.join(dataDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx" });
  await using stdout = await open(path.join(scratch, "server.stdout.log"), "a");
  await using stderr = await open(path.join(scratch, "server.stderr.log"), "a");
  const child = spawn(process.execPath, [path.join(appDir, "node_modules", "next", "dist", "bin", "next"), "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: appDir, env: { ...process.env, NODE_ENV: "production", LH_DATA_DIR: dataDir, LH_AUTH_FILE: authFile, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", stdout.fd, stderr.fd], windowsHide: true, detached: process.platform !== "win32",
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let failure: string | undefined;
  child.once("error", error => { failure = error.message; });
  child.once("exit", (code, signal) => { failure = `Next exited with code ${code}, signal ${signal}`; });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") {
        // PID-scoped /T never targets unrelated node/Next processes.
        await new Promise<void>((resolve, reject) => {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          killer.once("error", reject);
          killer.once("exit", code => code === 0 || child.exitCode !== null ? resolve() : reject(new Error(`taskkill failed for owned PID ${child.pid}: ${code}`)));
        });
      } else {
        try { process.kill(-child.pid, "SIGTERM"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
        for (let i = 0; i < 30 && child.exitCode === null && child.signalCode === null; i++) await delay(100);
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
        }
      }
    }
    await closed;
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  };
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (failure) throw new Error(failure);
      try {
        const response = await fetch(`${baseUrl}/api/chats`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) {
          if (failure) throw new Error(failure);
          return { baseUrl, dataDir, stop };
        }
      } catch { /* readiness probe only; exit status is checked above */ }
      await delay(250);
    }
    throw new Error("Next server readiness timed out");
  } catch (error) {
    const detail = await readFile(path.join(scratch, "server.stderr.log"), "utf8").catch(() => "");
    await stdout.close();
    await stderr.close();
    await stop();
    if (detail.trim()) throw new Error(`${error instanceof Error ? error.message : String(error)}\n${detail.trim()}`, { cause: error });
    throw error;
  }
}
