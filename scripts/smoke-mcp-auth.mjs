// Isolated localhost smoke: no application discovery, real profile or live tokens.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";

const dir = await mkdtemp(path.join(tmpdir(), "lh-mcp-smoke-"));
const env = { ...process.env, LH_VOICE_DATA_DIR: path.join(dir, "voice"), LH_MCP_PORT: "10011", LH_MCP_TOKENS_FILE: path.join(dir, "tokens.json"), LH_MCP_TOKEN_FILE: path.join(dir, "unused-legacy"), LH_MCP_AUDIT_FILE: path.join(dir, "audit.jsonl"), LH_MCP_QUOTA_FILE: path.join(dir, "usage.json"), LH_MCP_DISABLE_LEGACY: "1", LH_MCP_RATE_PER_MINUTE: "8", LH_MCP_DAILY_CAP: "2", LH_MCP_CAPABILITY_PER_MINUTE: "2", LH_MCP_REVIEW_SESSIONS_FILE: path.join(dir, "reviews.json"), LH_MCP_CAPABILITY_GLOBAL_PER_MINUTE: "10", LH_MCP_TRUST_LOOPBACK_PROXY: "0", LH_WAIT_MS: "1" };
let child; let exited;
const probe = createServer();
const backend = createServer((req, res) => {
	const data = req.url === "/api/chats" ? (req.method === "POST" ? { id: "smoke-review" } : { chats: [] }) : req.url === "/api/review" ? { dueReviews: [], dueNew: [], groups: [{ picks: [], due: 0 }], stats: {} } : { id: "smoke-review", title: "Smoke fixture", kind: "practice", messages: [], turnInFlight: false };
	res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data));
});
try {
	probe.listen(10011, "127.0.0.1"); await once(probe, "listening"); await new Promise((r) => probe.close(r));
	backend.listen(0, "127.0.0.1"); await once(backend, "listening"); env.LH_URL = "http://127.0.0.1:" + backend.address().port;
	const tokens = {};
	for (const scope of ["read", "review", "full"]) {
		const result = spawnSync(process.execPath, ["--import", "tsx", "mcp/token-cli.ts", "create", "--name", scope, "--scope", scope], { env, encoding: "utf8" });
		assert.equal(result.status, 0, "temporary token creation"); tokens[scope] = result.stdout.trim();
	}
	child = spawn(process.execPath, ["--import", "tsx", "mcp/learnharness-mcp.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
	exited = once(child, "exit");
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Startup timed out")), 20_000);
		child.stdout.on("data", (b) => { if (String(b).includes("LearnHarness MCP on")) { clearTimeout(timer); resolve(); } });
		child.once("exit", () => { clearTimeout(timer); reject(new Error("Smoke instance exited")); });
	});
	async function curl(token, method = "tools/list", params, route = "/mcp", verb = "POST") {
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
		// Send credentials through stdin, never process arguments or output.
		const config = [`url = "http://127.0.0.1:10011${route}"`, `request = "${verb}"`, 'header = "Content-Type: application/json"', 'header = "Accept: application/json, text/event-stream"', ...(token ? [`header = "Authorization: Bearer ${token}"`] : []), `data = ${JSON.stringify(body)}`].join("\n");
		const stdout = await new Promise((resolve, reject) => {
			const p = spawn(process.platform === "win32" ? "curl.exe" : "curl", ["--silent", "--show-error", "--max-time", "15", "--include", "--config", "-"], { stdio: ["pipe", "pipe", "pipe"] });
			let output = ""; p.stdout.on("data", (b) => { output += b; }); p.stderr.resume(); p.on("error", reject); p.on("exit", (code) => { if (code === 0) resolve(output); else reject(new Error("curl failed")); }); p.stdin.end(config);
		});
		const [headers, ...parts] = stdout.split(/\r?\n\r?\n/);
		return { status: Number(/^HTTP\/\S+ (\d+)/.exec(headers)?.[1]), headers, body: JSON.parse(parts.join("\n\n") || "null") };
	}
	assert.equal((await curl()).status, 401); console.log("Missing Bearer: HTTP 401");
	for (const scope of ["read", "review", "full"]) {
		const listed = await curl(tokens[scope]); assert.equal(listed.status, 200); assert.equal(listed.body.result.tools.length, scope === "read" ? 5 : 10);
		const call = await curl(tokens[scope], "tools/call", { name: "start_session", arguments: { mode: "lesson" } });
		assert.equal(call.status, 200);
		if (scope === "full") assert.equal(call.body.result.isError, undefined);
		else assert.equal(call.body.result._meta.status, 403);
		console.log(`${scope}: tools/list ${listed.body.result.tools.length} tools; start_session(mode=lesson) ${scope === "full" ? "allowed (no teacher invoked)" : "MCP 403"}`);
	}
	assert.equal((await curl(tokens.review, "tools/call", { name: "send_message", arguments: { session_id: "untracked", message: "fixture" } })).body.result._meta.status, 403);
	assert.equal((await curl(tokens.review, "tools/call", { name: "start_session", arguments: { mode: "review" } })).body.result.isError, undefined);
	assert.equal((await curl(tokens.review, "tools/call", { name: "send_message", arguments: { session_id: "smoke-review", message: "private-smoke-answer" } })).body.result.isError, undefined);
	console.log("Review write: created tracked review and answered via mock backend; untracked chat denied");
	const daily = await curl(tokens.review, "tools/call", { name: "send_message", arguments: { session_id: "smoke-review", message: "again" } });
	assert.equal(daily.status, 429); assert.match(daily.headers, /Retry-After: [1-9]\d*/i); console.log("Daily cap: HTTP 429 with Retry-After");
	let limited;
	for (let i = 0; i < 8; i++) { limited = await curl(tokens.read); if (limited.status === 429) break; }
	assert.equal(limited.status, 429); assert.match(limited.headers, /Retry-After: [1-9]\d*/i); console.log("Token minute bucket: HTTP 429 with Retry-After");
	assert.equal((await curl(undefined, "", undefined, "/r/temporary-capability", "GET")).status, 404);
	assert.equal((await curl(undefined, "", undefined, "/r/temporary-capability/status", "GET")).status, 404);
	console.log("Forged capability routes rejected before per-capability allocation (HTTP 404)");
	assert.equal((await curl(undefined, "", undefined, "/r/different-capability", "GET")).status, 404);
	const audit = await readFile(env.LH_MCP_AUDIT_FILE, "utf8");
	for (const token of [...Object.values(tokens), "temporary-capability", "different-capability", "private-smoke-answer"]) assert.equal(audit.includes(token), false);
	console.log("Audit: temporary token strings and signed path token absent");
} finally {
	if (child) { child.kill(); await exited; }
	if (probe.listening) await new Promise((r) => probe.close(r));
	backend.closeAllConnections(); if (backend.listening) await new Promise((r) => backend.close(r));
	await rm(dir, { recursive: true, force: true });
}
const check = createServer(); check.listen(10011, "127.0.0.1"); await once(check, "listening"); await new Promise((r) => check.close(r));
console.log("Smoke instance stopped; port 10011 is free; temporary credential directory removed");
