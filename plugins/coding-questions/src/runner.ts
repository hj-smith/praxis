import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CodingTestResult, CodingTests } from "./test-result.ts";

const HEAD_LIMIT = 64 * 1024;
const TAIL_LIMIT = 192 * 1024;
const OUTPUT_LIMIT = HEAD_LIMIT + TAIL_LIMIT;

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Test run aborted", "AbortError");
}

function trimUtf8End(buffer: Buffer): Buffer {
  let end = buffer.length;
  if (end === 0) return buffer;
  let start = end - 1;
  while (start > 0 && (buffer[start]! & 0xc0) === 0x80) start--;
  const lead = buffer[start]!;
  const width = lead >= 0xf0 && lead <= 0xf4 ? 4
    : lead >= 0xe0 && lead <= 0xef ? 3
    : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
  if (end - start < width) end = start;
  return buffer.subarray(0, end);
}

function trimUtf8Start(buffer: Buffer): Buffer {
  let start = 0;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start);
}

function capture() {
  const chunks: Buffer[] = [];
  let head: Buffer | undefined;
  let tail = Buffer.alloc(0);
  let totalBytes = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      if (!chunk.length) return;
      totalBytes += chunk.length;
      if (!truncated && totalBytes <= OUTPUT_LIMIT) {
        chunks.push(Buffer.from(chunk));
        return;
      }
      if (!truncated) {
        truncated = true;
        const combined = Buffer.concat([...chunks, chunk]);
        chunks.length = 0;
        head = Buffer.from(combined.subarray(0, HEAD_LIMIT));
        tail = Buffer.from(combined.subarray(combined.length - TAIL_LIMIT));
        return;
      }
      if (chunk.length >= TAIL_LIMIT) {
        tail = Buffer.from(chunk.subarray(chunk.length - TAIL_LIMIT));
      } else {
        const keep = Math.min(tail.length, TAIL_LIMIT - chunk.length);
        const next = Buffer.allocUnsafe(keep + chunk.length);
        tail.copy(next, 0, tail.length - keep);
        chunk.copy(next, keep);
        tail = next;
      }
    },
    text() {
      if (!truncated) return Buffer.concat(chunks).toString("utf8");
      const cleanHead = trimUtf8End(head!);
      const cleanTail = trimUtf8Start(tail);
      const omitted = Math.max(0, totalBytes - cleanHead.length - cleanTail.length);
      return `${cleanHead.toString("utf8")}\n… (${omitted} bytes omitted) …\n${cleanTail.toString("utf8")}`;
    },
    truncated: () => truncated,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function observeProcess(
  cwd: string,
  tests: CodingTests,
  signal?: AbortSignal,
): Promise<CodingTestResult> {
  checkAbort(signal);
  const stdout = capture();
  const stderr = capture();
  const result = (status: CodingTestResult["status"], exitCode: number | null, message?: string): CodingTestResult => ({
    status, exitCode, stdout: stdout.text(), stderr: stderr.text(),
    stdoutTruncated: stdout.truncated(), stderrTruncated: stderr.truncated(),
    ...(message === undefined ? {} : { message }),
  });

  let child;
  try {
    child = spawn(tests.program, tests.args, {
      cwd,
      shell: false,
      // A separate POSIX process group lets us kill descendants even when the
      // driver exits first and its descendants still hold our output pipes.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    checkAbort(signal);
    return result("error", null, `Could not launch test process: ${errorMessage(error)}`);
  }

  return new Promise<CodingTestResult>((resolve, reject) => {
    let timedOut = false;
    let launchError: Error | undefined;
    let rootExited = false;
    let pipesClosed = false;
    let finishing = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let termination: Promise<void> | undefined;
    const terminate = (): Promise<void> => {
      if (termination) return termination;
      if (child.pid === undefined) return Promise.resolve();
      if (process.platform !== "win32") {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { /* The group may already be gone or have escaped. */ }
        if (!rootExited) child.kill("SIGKILL");
        termination = Promise.resolve();
      } else {
        // Best effort on Windows: taskkill cannot recover a process tree after
        // its root has already exited. POSIX group cleanup is stronger.
        termination = new Promise<void>((done) => {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, shell: false });
          killer.on("error", () => { child.kill("SIGKILL"); });
          killer.on("close", () => { child.kill("SIGKILL"); done(); });
        });
      }
      return termination;
    };
    const finalize = () => {
      // On deadline/cancellation, pipe EOF is not an authority to wait on:
      // an escaped descendant can retain inherited descriptors indefinitely.
      if (finishing || !rootExited || (!pipesClosed && !timedOut && !signal?.aborted)) return;
      finishing = true;
      clearTimeout(timer);
      void (async () => {
        try {
          await terminate();
          checkAbort(signal);
          if (timedOut) resolve(result("error", exitCode, `Test process exceeded the ${tests.timeoutMs! / 1000} second timeout`));
          else if (launchError) resolve(result("error", null, `Could not launch test process: ${launchError.message}`));
          else if (exitSignal !== null) resolve(result("error", exitCode, `Test process terminated by signal ${exitSignal}`));
          else if (exitCode === null) resolve(result("error", null, "Test process exited without an exit code"));
          else resolve(result(exitCode === 0 ? "passed" : "failed", exitCode));
        } catch (error) { reject(error); }
        finally { signal?.removeEventListener("abort", onAbort); }
      })();
    };
    const stop = () => {
      void terminate();
      // We can only kill our group/tree best-effort, not processes that create
      // another session. Release our handles even if those processes survive.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      finalize();
    };
    const onAbort = () => { stop(); };
    const timer = tests.timeoutMs !== undefined && Number.isFinite(tests.timeoutMs) && tests.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; stop(); }, tests.timeoutMs)
      : undefined;
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => { stdout.append(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr.append(chunk); });
    // A driver is allowed to stop reading stdin (and still return a valid exit
    // status). In particular, EPIPE must not become an unhandled stream error.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      launchError = error;
      if (child.pid === undefined) rootExited = true;
      void terminate();
      finalize();
    });
    child.on("exit", (code, observedSignal) => {
      rootExited = true;
      exitCode = code;
      exitSignal = observedSignal;
      void terminate();
      finalize();
    });
    child.on("close", (code, observedSignal) => {
      if (!rootExited) {
        rootExited = true;
        exitCode = code;
        exitSignal = observedSignal;
      }
      pipesClosed = true;
      finalize();
    });
    child.stdin.end(tests.code, "utf8");
    // Account for a signal that became aborted before listener registration.
    if (signal?.aborted) onAbort();
  });
}

/** Run the teacher's process recipe verbatim, without interpreting its language. */
export async function runTests({ dataDirectory, questionId, answer, tests, signal }: {
  dataDirectory: string;
  questionId: string;
  answer: string;
  tests: CodingTests;
  signal?: AbortSignal;
}): Promise<CodingTestResult> {
  checkAbort(signal);
  if (!questionId || questionId === "." || questionId === ".." || /[/\\\0]/u.test(questionId) || path.isAbsolute(questionId)) {
    throw new Error("questionId must be a single safe path segment");
  }
  const runsDirectory = path.resolve(dataDirectory, "test-runs");
  const questionDirectory = path.resolve(runsDirectory, questionId);
  if (path.dirname(questionDirectory) !== runsDirectory) {
    throw new Error("questionId must be a single safe path segment");
  }
  let workspace: string | undefined;
  try {
    await mkdir(questionDirectory, { recursive: true });
    checkAbort(signal);
    workspace = await mkdtemp(path.join(questionDirectory, "attempt-"));
    checkAbort(signal);
    await writeFile(path.join(workspace, "answer.txt"), answer, "utf8");
    checkAbort(signal);
    return await observeProcess(workspace, tests, signal);
  } finally {
    try {
      if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
    } finally { checkAbort(signal); }
  }
}
