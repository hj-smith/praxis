import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
test("isolated HTTP capture and async-session acceptance", { timeout: 45000 }, async t => {
	const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "import { smokeCapture } from './scripts/smoke-mcp-capture.mjs'; await smokeCapture(0);"], { stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => { if (child.exitCode === null) child.kill(); });
	let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
	const [code] = await once(child, "exit"); assert.equal(code, 0, output);
});
