#!/usr/bin/env node
/**
 * Cross-platform test runner (fork addition).
 *
 *   npm test                         # everything
 *   npm test -- tests/review.test.ts # a focused run
 *
 * Two jobs the old inline `NODE_ENV=test tsx --test …` script could not do:
 *  1. Work from cmd.exe / PowerShell (no POSIX env prefix, no shell globs).
 *  2. Keep fixtures out of the learner's real profile: unless the caller
 *     already chose a data root, LH_DATA_DIR and LH_AUTH_FILE point at a
 *     fresh temp directory that is removed afterwards. Without this, suites
 *     that exercise the real stores leave "Fixture …" sessions in data/.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
let files = args.filter((a) => !a.startsWith("-"));
if (files.length === 0) {
	files = readdirSync(join(root, "tests"))
		.filter((name) => /\.test\.tsx?$/.test(name))
		.sort()
		.map((name) => join("tests", name));
}
if (!flags.some((f) => f.startsWith("--test-concurrency"))) flags.push("--test-concurrency=4");

if (args.length === 0) files.push("mcp/voice-speech.test.ts");

const env = { ...process.env, NODE_ENV: "test" };
let scratch;
if (!env.LH_DATA_DIR) {
	scratch = mkdtempSync(join(tmpdir(), "lh-test-"));
	env.LH_DATA_DIR = join(scratch, "data");
	if (!env.LH_AUTH_FILE) {
		env.LH_AUTH_FILE = join(scratch, "auth.json");
		writeFileSync(env.LH_AUTH_FILE, "{}\n");
	}
}

const tsx = join(root, "node_modules", "tsx", "dist", "cli.mjs");
const result = spawnSync(process.execPath, [tsx, "--test", ...flags, ...files], { cwd: root, env, stdio: "inherit" });
if (scratch) {
	try {
		rmSync(scratch, { recursive: true, force: true });
	} catch {
		/* a leftover temp directory is harmless */
	}
}
process.exit(result.status ?? 1);
