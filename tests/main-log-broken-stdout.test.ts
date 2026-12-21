/** The REAL main-process log() and uncaughtException handler against a stdout
 *  pipe whose reader has gone (#1512/#1520): a child Node runs electron/main.cjs
 *  with fake Electron and its real process, console and stdout. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));

const child = String.raw`
const { EventEmitter, errorMonitor } = require("node:events");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const { runInNewContext } = require("node:vm");
const [mainFile, userData] = process.argv.slice(1);
const app = Object.assign(new EventEmitter(), {
	setName() {},
	getPath: () => userData,
	setPath() {},
	requestSingleInstanceLock: () => false,
	quit() {},
});
const requireMain = createRequire(mainFile);
const context = {
	require: (id) => (id === "electron" ? { app, dialog: { showErrorBox() {} } } : requireMain(id)),
	process, console, __dirname: path.dirname(mainFile), URL,
};
runInNewContext(fs.readFileSync(mainFile, "utf8"), context, { filename: mainFile });
const log = runInNewContext("log", context);
let mirrors = 0;
const originalLog = console.log;
console.log = (...args) => { mirrors++; return originalLog.apply(console, args); };
let sawError = "";
process.stdout.on(errorMonitor, (err) => { sawError = err.code ?? err.message; });
process.stdin.resume();
process.stdin.once("data", () => {
	log("first line");
	setTimeout(() => {
		log("second line");
		setTimeout(() => {
			process.stderr.write(sawError + "; mirrors: " + mirrors + "\n");
			process.exit(0);
		}, 50);
	}, 50);
});
process.stderr.write("READY\n");
`;

it("stops mirroring to a broken stdout pipe without an uncaught EPIPE loop", async () => {
	const userData = mkdtempSync(path.join(tmpdir(), "lh-main-log-epipe-"));
	try {
		const proc = spawn(process.execPath, ["-e", child, mainFile, userData], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const killer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
		const done = once(proc, "exit");
		try {
			let stderr = "";
			const ready = new Promise<void>((resolve) => {
				proc.stderr.setEncoding("utf8");
				proc.stderr.on("data", (chunk: string) => {
					stderr += chunk;
					if (stderr.includes("READY\n")) resolve();
				});
			});
			await ready;
			stderr = stderr.replace("READY\n", "");
			// Break the child's stdout pipe by closing our reader end.
			proc.stdout.destroy();
			proc.stdin.write("go\n");
			proc.stdin.end();
			const [code] = await done;
			assert.equal(code, 0, `child exited cleanly (stderr=${stderr})`);
			assert.equal(stderr, "EPIPE; mirrors: 1\n", "the first write failed and no second mirror was attempted");
			const lines = readFileSync(path.join(userData, "logs", "main.log"), "utf8").trimEnd().split("\n");
			assert.deepEqual(lines.map((line) => line.replace(/^\[[^\]]+\] /, "")), ["first line", "second line"]);
		} finally {
			clearTimeout(killer);
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			await done.catch(() => {});
		}
	} finally {
		rmSync(userData, { recursive: true, force: true });
	}
});

it("keeps the healthy mirror and records unexpected stdout and unrelated uncaught errors", () => {
	const stdout = new EventEmitter();
	const stderr = new EventEmitter();
	const runtime = Object.assign(new EventEmitter(), { argv: [], env: {} });
	let stdoutReads = 0;
	Object.defineProperty(runtime, "stdout", { get() { stdoutReads++; return stdout; } });
	Object.defineProperty(runtime, "stderr", { get() { return stderr; } });
	const file: string[] = [], mirrored: string[] = [], dialogs: string[] = [];
	const requireMain = createRequire(mainFile);
	const app = { setName() {}, getPath: () => "/fixture", setPath() {}, requestSingleInstanceLock: () => false, quit() {} };
	const context = {
		require: (id: string) => id === "electron"
			? { app, dialog: { showErrorBox: (t: string, m: string) => dialogs.push(`${t}:${m}`) } }
			: id === "node:fs"
				? { mkdirSync() {}, appendFileSync: (_: string, line: string) => file.push(line) }
				: requireMain(id),
		process: runtime,
		console: { log: (line: string) => mirrored.push(line), error() {} },
		__dirname: path.dirname(mainFile),
		URL,
	};
	runInNewContext(readFileSync(mainFile, "utf8"), context, { filename: mainFile });
	assert.equal(stdoutReads, 0, "loading the shell does not touch stdout before the logger is used");
	const log = runInNewContext("log", context) as (line: string) => void;
	log("healthy mirror");
	stdout.emit("error", Object.assign(new Error("stdout storage full"), { code: "ENOSPC" }));
	stdout.emit("error", Object.assign(new Error("stdout reader gone"), { code: "EPIPE" }));
	log("file only");
	assert.deepEqual(mirrored.map((line) => line.replace(/^\[lh [^\]]+\] /, "")), ["healthy mirror"]);
	assert.deepEqual(file.map((line) => line.slice(line.indexOf("] ") + 2).split("\n", 1)[0]), [
		"healthy mirror",
		"stdout failed: Error: stdout storage full",
		"file only",
	]);
	assert.equal(dialogs.length, 0);
});
