import assert from "node:assert/strict";
import { spawnSync, type ChildProcessWithoutNullStreams, type spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectClaudeInstallation } from "../src/agent/claude-code/installation.ts";
import { ClaudeLaunchError, createClaudeLauncher } from "../src/agent/claude-code/launch.ts";

const binary = "/fake/claude";
const options = { cwd: "/fake/work", env: { NODE_ENV: "test" as const, ANTHROPIC_API_KEY: "native-test-key" } };

test("missing installation does not execute a command", async () => {
	assert.deepEqual(await inspectClaudeInstallation(() => null, async () => { throw new Error("must not run"); }), {
		state: "not-found", version: null, minimumVersion: "2.1.259",
	});
});

for (const [output, state, version] of [
	["2.1.258 (Claude Code)\n", "update-required", "2.1.258"],
	["2.1.259 (Claude Code)", "meets-minimum", "2.1.259"],
	["2.1.310 (Claude Code)", "meets-minimum", "2.1.310"],
	["2.2.0", "meets-minimum", "2.2.0"],
	["2.0.999", "update-required", "2.0.999"],
	["3.0.0", "meets-minimum", "3.0.0"],
	["unexpected output containing private details", "version-unchecked", null],
	["2.1.310-preview", "version-unchecked", null],
	["99999999999999999999999999.1.1", "version-unchecked", null],
] as const) test(`installation version output ${JSON.stringify(output)} gives ${state}`, async () => {
	const status = await inspectClaudeInstallation(() => binary, async (path) => { assert.equal(path, binary); return output; });
	assert.equal(status.state, state);
	assert.equal(status.version, version);
	assert.equal(status.minimumVersion, "2.1.259");
	if (state === "version-unchecked") assert.ok(status.error && status.error.length > 0);
	else assert.equal(status.error, undefined);
});

test("probe failures surface original error details on version-unchecked", async () => {
	const status = await inspectClaudeInstallation(() => binary, async () => { throw new Error("timeout /private/path secret-token"); });
	assert.equal(status.state, "version-unchecked");
	assert.equal(status.version, null);
	assert.equal(status.minimumVersion, "2.1.259");
	assert.match(status.error ?? "", /timeout/);
});

test("Windows npm shim starts with literal arguments even when the advisory version is unreadable", { skip: process.platform !== "win32" }, async t => {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-npm & shim-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const work = path.join(dir, "isolated work");
	mkdirSync(work);
	const shim = path.join(dir, "claude.cmd");
	writeFileSync(path.join(dir, "fixture.cjs"), 'const args = process.argv.slice(2); process.stdout.write(args[0] === "--version" ? "unknown version output" : JSON.stringify(args));');
	writeFileSync(shim, `@echo off\r\nsetlocal\r\nset "_prog=${process.execPath}"\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%~dp0fixture.cjs" %*\r\n`);
	assert.equal((spawnSync(shim, ["--version"]).error as NodeJS.ErrnoException | undefined)?.code, "EINVAL");
	assert.equal((await inspectClaudeInstallation(() => shim)).state, "version-unchecked");
	const args = ["-p", "--tools", "", path.join(work, "prompt & config.md"), '{"env":"%LH_FAKE% ! ^"}', "C:\\some path\\"];
	const child = await createClaudeLauncher({ findBinary: () => shim })(args, { cwd: work, env: { ...process.env, LH_FAKE: "NOT PART OF ARGV" } });
	assert.ok(child);
	const closed = once(child, "close");
	let stdout = "", stderr = "";
	child.stdout.on("data", chunk => { stdout += chunk; });
	child.stderr.on("data", chunk => { stderr += chunk; });
	assert.deepEqual(await closed, [0, null], stderr);
	assert.deepEqual(JSON.parse(stdout), args);
});

test("launcher directly preserves executable args and native env", async () => {
	const child = {} as ChildProcessWithoutNullStreams;
	let calls = 0;
	const launch = createClaudeLauncher({ findBinary: () => binary,
		spawnProcess: ((path: string, args: string[], opts: unknown) => {
			calls++;
			assert.equal(path, binary);
			assert.deepEqual(args, ["-p", "--tools", ""]);
			assert.deepEqual(opts, { ...options, stdio: "pipe" });
			return child;
		}) as typeof spawn,
	});
	assert.equal(await launch(["-p", "--tools", ""], options), child);
	assert.equal(calls, 1);
});

test("an already aborted request prevents process creation", () => {
	const controller = new AbortController();
	controller.abort();
	const launch = createClaudeLauncher({ findBinary: () => binary,
		spawnProcess: (() => { assert.fail("must not start after abort"); }) as typeof spawn,
	});
	assert.throws(() => launch([], { ...options, signal: controller.signal }), ClaudeLaunchError);
});

test("missing executable returns null", async () => {
	const launch = createClaudeLauncher({ findBinary: () => null });
	assert.equal(await launch([], options), null);
});
