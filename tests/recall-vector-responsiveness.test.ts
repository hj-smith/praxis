import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

test("vector indexing and the cold Audio Walk overview keep health responsive", { timeout: 60_000 }, async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "lh-recall-vector-latency-"));
	try {
		const script = fileURLToPath(new URL("./helpers/recall-vector-benchmark.mjs", import.meta.url));
		const { stdout } = await exec(process.execPath, ["--import", "tsx", script, directory, "4", "test"], { timeout: 55_000 });
		assert.match(stdout, /"name":"cold-walk"/);
		assert.match(stdout, /"syncReads":0/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
