import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request as rawRequest } from "node:http";
import { once } from "node:events";
import { Auth, Bucket, DailyCap, REVIEW_RETENTION_MS, ReviewRegistryUnavailable, ReviewSessions, TOOL_SCOPES, canCall, capabilityRoute, clientIp, installToolPolicy } from "../mcp/auth";
import { TokenStore, hashToken, readTokens, renameWithRetry, verifyHash } from "../mcp/token-store";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VoiceJobs } from "../mcp/voice-jobs";
import { handleVoiceRequest } from "../mcp/voice-http";
import { VOICE_TOOL_SCOPES } from "../mcp/voice-capability";

async function poll<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
	const deadline = Date.now() + 5000;
	for (;;) { const value = await read(); if (ready(value)) return value; if (Date.now() > deadline) throw new Error("Poll timed out"); await new Promise((r) => setTimeout(r, 20)); }
}

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
	const dir = await mkdtemp(path.join(tmpdir(), "lh-mcp-auth-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, "tokens.json"); const legacy = path.join(dir, "legacy-fixture");
	return { dir, file, legacy, store: new TokenStore(file, legacy) };
}
function isolatedEnv(f: { file: string; legacy: string; dir: string }): NodeJS.ProcessEnv {
	return { ...process.env, LH_VOICE_DATA_DIR: path.join(f.dir, "voice"), LH_MCP_TOKENS_FILE: f.file, LH_MCP_TOKEN_FILE: f.legacy, LH_MCP_AUDIT_FILE: path.join(f.dir, "audit.jsonl"), LH_MCP_QUOTA_FILE: path.join(f.dir, "daily-usage.json"), LH_MCP_REVIEW_SESSIONS_FILE: path.join(f.dir, "review-sessions.json"), LH_MCP_DISABLE_LEGACY: "1", LH_MCP_TRUST_LOOPBACK_PROXY: "0" };
}
test("hash verification rejects malformed hashes and differing token lengths", () => {
	assert.equal(verifyHash("fixture", hashToken("fixture")), true);
	for (const bad of ["", "f".repeat(64), "a".repeat(63), "g".repeat(64)]) assert.equal(verifyHash("fixture", bad), false);
	assert.equal(verifyHash("fixture-longer", hashToken("fixture")), false);
});
test("legacy fallback works before and after migration, can be disabled, never auto-creates", async (t) => {
	const f = await fixture(t); const legacy = "legacy-fixture-".repeat(4);
	assert.equal(await f.store.authenticate("Bearer unknown"), undefined);
	await assert.rejects(readFile(f.legacy));
	await writeFile(f.legacy, "short"); assert.equal(await f.store.authenticate("Bearer short"), undefined);
	await writeFile(f.legacy, legacy);
	assert.equal((await f.store.authenticate(`Bearer ${legacy}`))?.scope, "full");
	await f.store.create("reader", "read");
	assert.equal((await f.store.authenticate(`Bearer ${legacy}`))?.name, "legacy");
	assert.equal(await new TokenStore(f.file, f.legacy, true).authenticate(`Bearer ${legacy}`), undefined);
	await writeFile(f.file, "{broken");
	await assert.rejects(f.store.authenticate(`Bearer ${legacy}`));
});
test("store persists hashes only; revocation, expiry, deletion and duplicate names", async (t) => {
	const f = await fixture(t); const token = await f.store.create("xueban", "review");
	if (process.platform === "win32") {
		const acl = spawnSync("icacls.exe", [f.file], { encoding: "utf8" }); assert.equal(acl.status, 0); assert.equal(acl.stdout.includes("(I)"), false);
	}
	assert.equal((await f.store.authenticate(`Bearer ${token}`))?.scope, "review");
	assert.equal((await readFile(f.file, "utf8")).includes(token), false);
	await assert.rejects(f.store.create("xueban", "full"));
	await assert.rejects(f.store.create("legacy", "full"));
	await f.store.change("xueban", "disable");
	assert.equal(await f.store.authenticate(`Bearer ${token}`), undefined);
	await f.store.change("xueban", "delete"); assert.equal((await readTokens(f.file)).length, 0);
	const expiring = await f.store.create("short", "read", new Date(Date.now() + 60_000).toISOString());
	assert.equal(await f.store.authenticate(`Bearer ${expiring}`, Date.now() + 120_000), undefined);
});
test("CLI outputs plaintext once, list never exposes hash or plaintext", async (t) => {
	const f = await fixture(t);
	const run = (...args: string[]) => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "mcp/token-cli.ts", ...args], { encoding: "utf8", env: { ...process.env, LH_MCP_TOKENS_FILE: f.file, LH_MCP_TOKEN_FILE: f.legacy } });
	const created = run("create", "--name", "cli", "--scope", "review");
	assert.equal(created.status, 0); assert.match(created.stdout, /^[\w-]{43}\r?\n$/); assert.equal(created.stderr, "");
	const token = created.stdout.trim(); const listed = run("list");
	assert.equal(listed.status, 0); assert.equal(listed.stdout.includes(token), false); assert.equal(listed.stdout.includes(hashToken(token)), false);
	assert.equal(run("disable", "--name", "cli").status, 0);
	assert.equal(await f.store.authenticate(`Bearer ${token}`), undefined);
	assert.equal(run("delete", "--name", "cli").status, 0);
});
test("minimum scope for every existing/reserved tool, unknown tools require full", () => {
	for (const [tool, min] of Object.entries(TOOL_SCOPES)) for (const scope of ["read", "review", "full"] as const) {
		assert.equal(canCall(scope, tool), scope === "full" || min === "read" || (scope === "review" && min === "review"), `${scope}: ${tool}`);
	}
	assert.equal(canCall("review", "future_tool"), false); assert.equal(canCall("full", "future_tool"), true);
	assert.equal(canCall("full", "toString"), true);
});
test("token bucket isolates keys and refills with accurate Retry-After", () => {
	const b = new Bucket(2);
	assert.equal(b.take("a", 0), 0); assert.equal(b.take("a", 0), 0); assert.equal(b.take("a", 0), 30);
	assert.equal(b.take("b", 0), 0); assert.equal(b.take("a", 15_000), 15); assert.equal(b.take("a", 30_000), 0);
});
test("daily cap persists across restart, serializes reservations and resets at UTC midnight", async (t) => {
	const f = await fixture(t); const file = path.join(f.dir, "quota.json"); const key = hashToken("fixture"); const now = Date.parse("2026-11-11T23:59:30Z");
	const cap = new DailyCap(file, 2);
	assert.deepEqual(await Promise.all([cap.take(key, now), cap.take(key, now), cap.take(key, now)]), [0, 0, 30]);
	assert.equal(await new DailyCap(file, 2).take(key, now), 30);
	assert.equal(await cap.take(key, now + 30_000), 0);
});
test("capability allow-list is method and path specific", () => {
	for (const [method, route] of [["GET", "/r/a.b-c"], ["GET", "/r/a/status"], ["POST", "/upload/a"], ["GET", "/upload/a/status"]]) assert.equal(capabilityRoute(method, route!), true);
	for (const [method, route] of [["POST", "/r/a"], ["GET", "/upload/a"], ["GET", "/r/"], ["GET", "/r/a/extra"], ["GET", "/upload/a/status/extra"], ["GET", "/mcp"]]) assert.equal(capabilityRoute(method, route!), false);
});
test("proxy IP is opt-in and uses only rightmost valid hop from loopback", () => {
	const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2" } };
	assert.equal(clientIp(req as never, false), "127.0.0.1"); assert.equal(clientIp(req as never, true), "2.2.2.2");
	req.socket.remoteAddress = "3.3.3.3"; assert.equal(clientIp(req as never, true), "3.3.3.3");
});
test("default failed-auth exhaustion never blocks valid tokens from the same Funnel IP", async (t) => {
	const f = await fixture(t); const token = await f.store.create("reader", "read");
	const healthyToken = await f.store.create("owner", "full");
	const auth = new Auth({ ...isolatedEnv(f), LH_MCP_RATE_PER_MINUTE: "1", LH_MCP_CAPABILITY_PER_MINUTE: "1", LH_MCP_FAILED_AUTH_PER_MINUTE: "1" });
	const server = createServer(async (req, res) => { const ctx = await auth.authorizeHttp(req, res, new URL(req.url!, "http://localhost").pathname, () => true); if (ctx) res.writeHead(204).end(); });
	server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	assert.equal((await fetch(base + "/r/secret-capability")).status, 204);
	const limited = await fetch(base + "/upload/secret-capability", { method: "POST" }); assert.equal(limited.status, 429); assert.ok(Number(limited.headers.get("retry-after")) > 0);
	assert.equal((await fetch(base + "/r/other-capability")).status, 204);
	assert.equal((await fetch(base + "/mcp", { headers: { Authorization: `Bearer ${token}` } })).status, 204);
	const tokenLimited = await fetch(base + "/mcp", { headers: { Authorization: `Bearer ${token}` } });
	assert.equal(tokenLimited.status, 429); assert.ok(Number(tokenLimited.headers.get("retry-after")) > 0);
	assert.equal((await fetch(base + "/mcp")).status, 401);
	let reads = 0; const authenticate = auth.store.authenticate.bind(auth.store);
	auth.store.authenticate = async (...args) => { reads++; return authenticate(...args); };
	assert.equal((await fetch(base + "/mcp", { headers: { Authorization: "Bearer bad" } })).status, 429);
	assert.equal(reads, 1);
	assert.equal((await fetch(base + "/mcp", { headers: { Authorization: `Bearer ${healthyToken}` } })).status, 204);
	assert.equal(reads, 2);
	await auth.flushAudit();
});
test("real MCP server: tools/list filtering, all seven tool permissions, quotas, audit redaction", async (t) => {
	const f = await fixture(t);
	const read = await f.store.create("reader", "read"); const review = await f.store.create("xueban", "review"); const full = await f.store.create("owner", "full");
	let teacherInputs = 0;
	const backend = createServer((req, res) => {
		if (req.url === "/api/chat" && req.method === "POST") teacherInputs++;
		const review = { dueReviews: [], dueNew: [], groups: [{ picks: [], due: 0 }], stats: {} };
		const data = req.url === "/api/chats" ? (req.method === "POST" ? { id: "review-created" } : { chats: [] }) : req.url === "/api/review" ? review : req.url === "/api/graph" ? { propositions: [], chains: [] } : req.url === "/api/profile" ? {} : { id: req.url?.split("/").at(-1), title: "Fixture", kind: "practice", messages: [], turnInFlight: false };
		res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data));
	});
	backend.listen(0, "127.0.0.1"); await once(backend, "listening");
	t.after(async () => { backend.closeAllConnections(); await new Promise<void>((r) => backend.close(() => r())); });
	const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening"); const port = (probe.address() as { port: number }).port; await new Promise<void>((r) => probe.close(() => r()));
	const child = spawn(process.execPath, ["--import", "tsx", "mcp/learnharness-mcp.ts"], { env: { ...isolatedEnv(f), LH_MCP_PORT: String(port), LH_MCP_RATE_PER_MINUTE: "100", LH_MCP_FAILED_AUTH_PER_MINUTE: "100", LH_MCP_DAILY_CAP: "2", LH_WAIT_MS: "1", LH_URL: `http://127.0.0.1:${(backend.address() as { port: number }).port}` }, stdio: ["ignore", "pipe", "pipe"] });
	const exited = once(child, "exit"); let logs = ""; child.stdout.on("data", (b) => { logs += b; }); child.stderr.on("data", (b) => { logs += b; });
	t.after(async () => { child.kill(); await exited; });
	await new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error("MCP did not start")), 20_000); child.stdout.on("data", (b) => { if (String(b).includes("LearnHarness MCP on")) { clearTimeout(timeout); resolve(); } }); child.once("exit", () => { clearTimeout(timeout); reject(new Error("MCP exited")); }); });
	const request = (token: string, body: unknown, route = "/mcp") => fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
	const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
	assert.equal((await request("invalid", rpc("tools/list"))).status, 401);
	assert.equal((await request(full, [rpc("tools/call", { name: "start_session", arguments: { mode: "lesson" } })])).status, 400);
	for (const [token, count] of [[read, 11], [review, 26], [full, 26]] as const) {
		const result = await (await request(token, rpc("tools/list"))).json(); assert.equal(result.result.tools.length, count);
		for (const voice of Object.keys(VOICE_TOOL_SCOPES)) assert.equal(result.result.tools.some((tool: { name: string }) => tool.name === voice), token !== read);
		for (const tool of ["get_learning_card", "list_teaching_priorities"]) assert.equal(result.result.tools.some((entry: { name: string }) => entry.name === tool), true);
		for (const tool of Object.keys(TOOL_SCOPES).slice(0, 7)) {
			const args = tool === "start_session" ? { mode: "lesson" } : ["get_session", "send_message"].includes(tool) ? { session_id: "fixture", message: "private-answer-fixture" } : {};
			const response = await request(token, rpc("tools/call", { name: tool, arguments: args }));
			assert.equal(response.status, 200); const body = await response.json();
			if (token !== full && ["start_session", "send_message"].includes(tool)) { assert.equal(body.result.isError, true); assert.equal(body.result._meta.status, 403); }
			else { assert.equal(body.result?.isError, undefined, JSON.stringify(body)); }
		}
	}
	const registry = path.join(f.dir, "review-sessions.json");
	await writeFile(registry, "corrupt-registry");
	assert.equal((await request(review, rpc("tools/call", { name: "send_message", arguments: { session_id: "fixture", message: "fixture" } }))).status, 503);
	await writeFile(registry, "[]");
	// Review tokens can create and write tracked reviews, never pre-existing practice chats.
	assert.equal((await (await request(review, rpc("tools/call", { name: "start_session", arguments: { mode: "review" } }))).json()).result.isError, undefined);
	const recorded = JSON.parse(await readFile(registry, "utf8"));
	assert.deepEqual(recorded.map((entry: { id: string }) => entry.id), ["review-created"]);
	assert.ok(Number.isFinite(Date.parse(recorded[0].created_at)));
	assert.equal((await (await request(review, rpc("tools/call", { name: "send_message", arguments: { session_id: "review-created", message: "private-answer-fixture" } }))).json()).result.isError, undefined);
	assert.equal((await request(review, rpc("tools/call", { name: "send_message", arguments: { session_id: "review-created", message: "again" } }))).status, 429);
	const beforeUnknown = await readFile(path.join(f.dir, "daily-usage.json"), "utf8");
	assert.equal((await (await request(full, rpc("tools/call", { name: "not_registered", arguments: {} }))).json()).result.isError, true);
	assert.equal(await readFile(path.join(f.dir, "daily-usage.json"), "utf8"), beforeUnknown);
	const daily = await request(full, rpc("tools/call", { name: "start_session", arguments: { mode: "lesson", event_id: "distinct-over-cap" } }));
	assert.equal(daily.status, 429); assert.ok(Number(daily.headers.get("retry-after")) > 0);
	const malformed = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${read}`, "Content-Type": "application/json" }, body: '{"secret": "private-malformed-fixture"' });
	assert.equal(malformed.status, 400); assert.equal((await malformed.json()).error.message, "Invalid request");
	// Use raw HTTP so client-side URL canonicalization cannot hide path mistakes.
	for (const [method, route, status] of [["GET", "/mcp/", 404], ["GET", "/MCP", 404], ["GET", "/r/%2e%2e/mcp", 401], ["GET", "//mcp", 404], ["POST", "/mcp?x", 401], ["GET", "/mcp", 401], ["HEAD", "/mcp", 401], ["OPTIONS", "/mcp", 401]] as const) {
		const actual = await new Promise<number>((resolve, reject) => { const req = rawRequest({ host: "127.0.0.1", port, path: route, method }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode!)); }); req.on("error", reject); req.end(); });
		assert.equal(actual, status, `${method} ${route}`);
	}
	assert.equal((await request(full, rpc("tools/list"), "/mcp?x")).status, 200);
	await writeFile(path.join(f.dir, "daily-usage.json"), "broken-quota");
	assert.equal((await request(full, rpc("tools/call", { name: "start_session", arguments: { mode: "lesson", event_id: "new-with-broken-quota" } }))).status, 503);
	await writeFile(path.join(f.dir, "daily-usage.json"), beforeUnknown);
	const savedStore = await readFile(f.file, "utf8"); await writeFile(f.file, "broken-token-store");
	assert.equal((await request(full, rpc("tools/list"))).status, 503); await writeFile(f.file, savedStore);
	// Make staging unwritable after creation: the chat exists, but enrollment
	// must fail clearly and no first teacher input may be sent.
	const failedRecorder = await f.store.create("registry-failure", "review");
	await writeFile(registry, "[]");
	await rm(registry + ".private", { recursive: true }); await writeFile(registry + ".private", "blocked");
	const beforeRecordingFailure = teacherInputs;
	const recordingFailed = await (await request(failedRecorder, rpc("tools/call", { name: "start_session", arguments: { mode: "review" } }))).json();
	assert.equal(recordingFailed.result._meta.status, 503); assert.match(recordingFailed.result.content[0].text, /created but could not be recorded.*first teacher input was not sent/);
	assert.equal(teacherInputs, beforeRecordingFailure);
	await request(read, {}, "/r/capability-secret-fixture/status");
	await f.store.change("reader", "disable"); assert.equal((await request(read, rpc("tools/list"))).status, 401);
	// Drain pending audit writes before asserting both valid and failed events.
	const audit = await poll(() => readFile(path.join(f.dir, "audit.jsonl"), "utf8"), (text) => {
		const events = text.trim().split("\n").map((s) => JSON.parse(s));
		return events.filter((e) => e.status === 503).length === 3 && events.at(-1)?.status === 401;
	});
	for (const secret of [read, review, full, failedRecorder, "private-answer-fixture", "capability-secret-fixture", "private-malformed-fixture", "Authorization"]) assert.equal((audit + logs).includes(secret), false, "secret absent");
	const events = audit.trim().split("\n").map((s) => JSON.parse(s));
	assert.ok(events.some((e) => e.token_name === "owner" && e.tool === "send_message" && e.result === "ok"));
	assert.ok(events.some((e) => e.result === "scope_denied")); assert.ok(events.some((e) => e.result === "daily_limit"));
});

test("SDK wrapped handlers independently enforce review arguments and tracked sessions", async (t) => {
	const f = await fixture(t); const auth = new Auth(isolatedEnv(f));
	const identity = { name: "reviewer", key: hashToken("fixture"), scope: "review" as const };
	const context = { capability: false, identity }; const server = new McpServer({ name: "fixture", version: "1" });
	installToolPolicy(server, context, auth); t.after(() => server.close());
	let calls = 0;
	const callback = async () => { calls++; return { content: [] }; };
	const start = server.registerTool("start_session", { inputSchema: { mode: z.string() } }, callback);
	const send = server.registerTool("send_message", { inputSchema: { session_id: z.string() } }, callback);
	const invoke = async (tool: typeof start, args: unknown) => {
		assert.equal(typeof tool.handler, "function");
		return Reflect.apply(tool.handler as (...args: unknown[]) => Promise<{ isError?: boolean }>, undefined, [args, {}]);
	};
	for (const mode of ["lesson", "practice", undefined]) assert.equal((await invoke(start, { mode })).isError, true);
	assert.equal((await invoke(start, { mode: "review" })).isError, undefined);
	assert.equal((await invoke(start, { mode: "language" })).isError, undefined);
	assert.equal((await invoke(send, { session_id: "untracked" })).isError, true);
	await auth.reviewSessions.add("tracked");
	assert.equal((await invoke(send, { session_id: "tracked" })).isError, undefined);
	assert.equal(await new Auth(isolatedEnv(f)).canInvoke(identity, "send_message", { session_id: "tracked" }), true);
	assert.equal(await auth.canInvoke({ ...identity, scope: "full" }, "send_message", { session_id: "untracked" }), true);
	assert.equal(calls, 3);
	await writeFile(auth.reviewSessions.file, "corrupt-registry");
	assert.equal((await invoke(send, { session_id: "tracked" }) as { _meta: { status: number } })._meta.status, 503);
	assert.equal(calls, 3);
});

test("failed-auth precheck requires trusted real forwarded IP; fallback still authenticates first", async (t) => {
	const f = await fixture(t); const token = await f.store.create("owner", "full");
	const auth = new Auth({ ...isolatedEnv(f), LH_MCP_TRUST_LOOPBACK_PROXY: "1", LH_MCP_FAILED_AUTH_PER_MINUTE: "1" });
	let reads = 0; const authenticate = auth.store.authenticate.bind(auth.store);
	auth.store.authenticate = async (...args) => { reads++; return authenticate(...args); };
	const server = createServer(async (req, res) => { if (await auth.authorizeHttp(req, res, "/mcp")) res.writeHead(204).end(); });
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await auth.flushAudit(); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
	const request = (ip: string, bearer: string) => fetch(base, { headers: { "X-Forwarded-For": ip, Authorization: `Bearer ${bearer}` } });
	assert.equal((await request("203.0.113.2", "bad")).status, 401); const before = reads;
	assert.equal((await request("203.0.113.2", token)).status, 429); assert.equal(reads, before);
	assert.equal((await request("203.0.113.3", token)).status, 204);
	assert.equal((await request("invalid", "bad")).status, 401);
	for (const ip of ["", "invalid", "127.0.0.1", "::ffff:127.0.0.1", "::1"]) assert.equal((await request(ip, token)).status, 204);
	await auth.flushAudit();
});

test("review registry prunes after 30 days without renewal and migrates string IDs by mtime", async (t) => {
	const f = await fixture(t); const file = path.join(f.dir, "reviews.json"); const registry = new ReviewSessions(file); const now = Date.now();
	const recent = { id: "recent", created_at: new Date(now - 86_400_000).toISOString() };
	await writeFile(file, JSON.stringify([{ id: "old", created_at: new Date(now - REVIEW_RETENTION_MS - 1).toISOString() }, recent]));
	assert.equal(await registry.has("old", now), false); assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [recent]);
	await registry.add("recent", now); assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [recent]);
	assert.equal(await registry.has("recent", now + REVIEW_RETENTION_MS), false); assert.deepEqual(JSON.parse(await readFile(file, "utf8")), []);
	await writeFile(file, '["legacy"]'); const old = new Date(now - REVIEW_RETENTION_MS - 1000); await utimes(file, old, old);
	assert.equal(await registry.has("legacy", now), false);
	await writeFile(file, '["legacy-fresh"]'); const modified = (await stat(file)).mtime.toISOString();
	assert.equal(await registry.has("legacy-fresh", now), true); assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [{ id: "legacy-fresh", created_at: modified }]);
	await writeFile(file, "broken"); await assert.rejects(registry.has("legacy-fresh"), ReviewRegistryUnavailable);
});

test("capability global ceiling bounds distinct tokens without using proxy IP", async (t) => {
	const f = await fixture(t); const auth = new Auth({ ...isolatedEnv(f), LH_MCP_CAPABILITY_PER_MINUTE: "1", LH_MCP_CAPABILITY_GLOBAL_PER_MINUTE: "2" });
	const server = createServer(async (req, res) => { const ctx = await auth.authorizeHttp(req, res, new URL(req.url!, "http://localhost").pathname, () => true); if (ctx) res.writeHead(204).end(); });
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await auth.flushAudit(); });
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	assert.equal((await fetch(url + "/r/one")).status, 204); assert.equal((await fetch(url + "/r/two")).status, 204);
	const denied = await fetch(url + "/r/three"); assert.equal(denied.status, 429); assert.ok(Number(denied.headers.get("retry-after")) > 0);
	await auth.flushAudit();
});

test("duplicate X-Forwarded-For and mapped IPv4 use normalized rightmost hop only", () => {
	const req = { socket: { remoteAddress: "::ffff:127.0.0.1" }, headers: { "x-forwarded-for": ["1.1.1.1", "::ffff:2.2.2.2"] } };
	assert.equal(clientIp(req as never, true), "2.2.2.2"); assert.equal(clientIp(req as never, false), "127.0.0.1");
	req.headers["x-forwarded-for"] = ["1.1.1.1", "invalid"]; assert.equal(clientIp(req as never, true), "127.0.0.1");
	req.socket.remoteAddress = "::ffff:3.3.3.3"; assert.equal(clientIp(req as never, true), "3.3.3.3");
});

test("stale lock and concurrent CLI writers fail safely with useful secret-free errors", async (t) => {
	const f = await fixture(t); const env = { ...process.env, LH_MCP_TOKENS_FILE: f.file, LH_MCP_TOKEN_FILE: f.legacy };
	const run = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
		const child = spawn(process.execPath, ["--import", "tsx", "mcp/token-cli.ts", "create", "--name", "concurrent", "--scope", "review"], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "", stderr = ""; child.stdout.on("data", (b) => { stdout += b; }); child.stderr.on("data", (b) => { stderr += b; }); child.on("exit", (status) => resolve({ status, stdout, stderr }));
	});
	await writeFile(f.file + ".lock", ""); const locked = await run(); assert.equal(locked.status, 1); assert.match(locked.stderr, /locked.*stale/); assert.equal(locked.stdout, "");
	await rm(f.file + ".lock"); const results = await Promise.all([run(), run()]);
	assert.equal(results.filter((r) => r.status === 0).length, 1); assert.equal((await readTokens(f.file)).length, 1);
	assert.match(results.find((r) => r.status !== 0)!.stderr, /locked|already exists/);
	const secret = results.find((r) => r.status === 0)!.stdout.trim(); assert.equal(results.some((r) => r.stderr.includes(secret)), false);
	await writeFile(f.file, '{"private-parse-fixture'); const broken = await run(); assert.match(broken.stderr, /Invalid token store JSON/); assert.equal(broken.stderr.includes("private-parse-fixture"), false);
});

test("atomic rename retries transient EPERM and stops on permanent errors", async () => {
	let attempts = 0;
	await renameWithRetry("from", "to", async () => { if (++attempts < 3) throw Object.assign(new Error("busy"), { code: "EPERM" }); }); assert.equal(attempts, 3);
	attempts = 0; await assert.rejects(renameWithRetry("from", "to", async () => { attempts++; throw Object.assign(new Error("missing"), { code: "ENOENT" }); })); assert.equal(attempts, 1);
});

test("audit records aborted requests once, skips unauthenticated 404s and refreshes existing file ACL", async (t) => {
	const f = await fixture(t); const token = await f.store.create("owner", "full");
	const file = path.join(f.dir, "audit.jsonl"); await writeFile(file, "");
	if (process.platform === "win32") assert.equal(spawnSync("icacls.exe", [file, "/inheritance:e"]).status, 0);
	else await chmod(file, 0o666);
	const auth = new Auth(isolatedEnv(f));
	let admit!: () => void; const admitted = new Promise<void>((r) => { admit = r; });
	let closed!: () => void; const didClose = new Promise<void>((r) => { closed = r; });
	const server = createServer(async (req, res) => {
		const ctx = await auth.authorizeHttp(req, res, new URL(req.url!, "http://localhost").pathname);
		if (!ctx) return;
		if (req.url === "/mcp") { res.once("close", closed); admit(); } else res.writeHead(404).end();
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await auth.flushAudit(); });
	const port = (server.address() as { port: number }).port;
	await fetch(`http://127.0.0.1:${port}/unknown`); await auth.flushAudit(); assert.equal(await readFile(file, "utf8"), "");
	const req = rawRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { Authorization: `Bearer ${token}` } }); req.on("error", () => {}); req.end(); await admitted; req.destroy(); await didClose; await auth.flushAudit();
	const events = (await readFile(file, "utf8")).trim().split("\n").map((s) => JSON.parse(s)); assert.equal(events.length, 1); assert.equal(events[0].result, "aborted"); assert.equal(events[0].status, 499);
	assert.equal(events[0].token_name, "owner");
	if (process.platform === "win32") {
		const acl = spawnSync("icacls.exe", [file], { encoding: "utf8" }); assert.equal(acl.status, 0); assert.equal(acl.stdout.includes("(I)"), false);
	} else assert.equal((await stat(file)).mode & 0o777, 0o600);
});


test("integrated voice gate: forged signatures charge only IP; valid routes share capability limits; uploads require review", async t => {
	const f = await fixture(t);
	const auth = new Auth({ ...isolatedEnv(f), LH_MCP_FAILED_AUTH_PER_MINUTE: "2", LH_MCP_CAPABILITY_PER_MINUTE: "20", LH_MCP_RATE_PER_MINUTE: "1" });
	const jobs = new VoiceJobs(path.join(f.dir, "voice"), {
		question: async session => ({ id: session, prompt: "Say hello" }),
		transcode: async () => { throw new Error("No analysis in auth integration test"); },
		analyze: async () => { throw new Error("No speech service in auth integration test"); },
		grade: async () => { throw new Error("No teacher in auth integration test"); },
	});
	let capabilityCharges = 0, globalCharges = 0, ipCharges = 0, bearerCharges = 0;
	for (const [bucket, count] of [[auth.capability, () => capabilityCharges++], [auth.capabilityGlobal, () => globalCharges++], [auth.failures, () => ipCharges++], [auth.tokens, () => bearerCharges++]] as const) {
		const take = bucket.take.bind(bucket); bucket.take = (...args) => { count(); return take(...args); };
	}
	const server = createServer(async (req, res) => {
		const pathname = new URL(req.url!, "http://localhost").pathname;
		const context = await auth.authorizeHttp(req, res, pathname, token => jobs.verifyCapability(token));
		if (context) await handleVoiceRequest(req, res, pathname, jobs, () => !!context.identity && canCall(context.identity.scope, "prepare_audio_upload"));
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await jobs.close(); await auth.flushAudit(); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const prepared = await jobs.prepare({ session_id: "capability" }, base);
	const token = prepared.record_url.split("/").at(-1)!;
	const forged = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
	assert.equal((await fetch(`${base}/r/${forged}`)).status, 404);
	assert.equal((await fetch(`${base}/upload/${forged}/status`)).status, 404);
	assert.equal((await fetch(`${base}/upload/${forged}`, { method: "POST" })).status, 429);
	assert.deepEqual([capabilityCharges, globalCharges, ipCharges], [0, 0, 3]);
	for (const route of [`/r/${token}`, `/r/${token}/status`, `/upload/${token}/status`]) assert.equal((await fetch(base + route)).status, 200);
	assert.deepEqual([capabilityCharges, globalCharges, ipCharges], [3, 3, 3]);
	const audio = Buffer.from("RIFF0000WAVEfmt synthetic test bytes");
	assert.equal((await fetch(prepared.upload_url, { method: "POST", body: audio })).status, 202);
	assert.equal((await fetch(prepared.upload_url, { method: "POST", body: audio })).status, 409);
	assert.deepEqual([capabilityCharges, globalCharges, ipCharges], [5, 5, 3]);
	for (const scope of ["read", "review", "full"] as const) {
		const bearer = await f.store.create(scope, scope);
		const p = await jobs.prepare({ session_id: scope }, base);
		const route = `${base}/audio-jobs/${p.job_id}/upload`;
		const response = await fetch(route, { method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: audio });
		assert.equal(response.status, scope === "read" ? 403 : 202);
	}
	assert.equal(bearerCharges, 3);
	const fullToken = await f.store.create("limited-owner", "full");
	const limited = await jobs.prepare({ session_id: "limited" }, base);
	const requestUpload = () => fetch(`${base}/audio-jobs/${limited.job_id}/upload`, { method: "POST", headers: { Authorization: `Bearer ${fullToken}` }, body: audio });
	assert.equal((await requestUpload()).status, 202);
	assert.equal((await requestUpload()).status, 429);
	const p = await jobs.prepare({ session_id: "missing" }, base);
	assert.equal((await fetch(`${base}/audio-jobs/${p.job_id}/upload`, { method: "POST", body: audio })).status, 429); // same IP's failed-auth bucket exhausted
	const freshAuth = new Auth(isolatedEnv(f));
	const missingServer = createServer(async (req, res) => { await freshAuth.authorizeHttp(req, res, `/audio-jobs/${p.job_id}/upload`); });
	missingServer.listen(0, "127.0.0.1"); await once(missingServer, "listening");
	try { assert.equal((await fetch(`http://127.0.0.1:${(missingServer.address() as { port: number }).port}`, { method: "POST" })).status, 401); }
	finally { missingServer.closeAllConnections(); await new Promise<void>(resolve => missingServer.close(() => resolve())); await freshAuth.flushAudit(); }
});


test("disabled voice gate fails closed before capability or global bucket allocation", async t => {
	const f = await fixture(t); const auth = new Auth(isolatedEnv(f));
	auth.capability.take = auth.capabilityGlobal.take = () => { throw new Error("Disabled voice must not allocate capability state"); };
	const server = createServer(async (req, res) => {
		await auth.authorizeHttp(req, res, new URL(req.url!, "http://localhost").pathname, () => false);
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await auth.flushAudit(); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const token = "a".repeat(32) + "." + "b".repeat(43);
	for (const [method, route] of [["GET", `/r/${token}`], ["GET", `/r/${token}/status`], ["GET", `/upload/${token}/status`], ["POST", `/upload/${token}`]]) {
		assert.equal((await fetch(base + route, { method })).status, 404);
	}
});


test("real MCP voice tools restrict review sessions and charge preparations against the daily cap", async t => {
	const f = await fixture(t);
	const review = await f.store.create("voice-reviewer", "review");
	const full = await f.store.create("voice-owner", "full");
	const legacy = "isolated-legacy-voice-fixture-".repeat(2);
	await writeFile(f.legacy, legacy);
	const env = { ...isolatedEnv(f), LH_MCP_DISABLE_LEGACY: "0", LH_MCP_DAILY_CAP: "3" };
	await new Auth(env).reviewSessions.add("tracked-voice");
	const messages = [{ role: "assistant", id: "a", content: [{ type: "toolCall", id: "question", name: "probe", arguments: { question: "Say hello", answerType: "spoken", expected: "Hello world", referenceAnswer: "Say hello", explanation: "e", correctAnswer: "x" } }], timestamp: 1 }];
	const backend = createServer((req, res) => {
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ id: req.url?.split("/").at(-1), title: "Synthetic voice session", messages, turnInFlight: false }));
	});
	backend.listen(0, "127.0.0.1"); await once(backend, "listening");
	t.after(async () => { backend.closeAllConnections(); await new Promise<void>(resolve => backend.close(() => resolve())); });
	const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
	const port = (probe.address() as { port: number }).port; await new Promise<void>(resolve => probe.close(() => resolve()));
	const child = spawn(process.execPath, ["--import", "tsx", "mcp/learnharness-mcp.ts"], { env: { ...env, LH_MCP_PORT: String(port), LH_PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, LH_URL: `http://127.0.0.1:${(backend.address() as { port: number }).port}` }, stdio: ["ignore", "pipe", "pipe"] });
	const exited = once(child, "exit"); child.stderr.resume();
	t.after(async () => { child.kill(); await exited; });
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Isolated voice MCP startup timed out")), 20_000);
		child.stdout.on("data", b => { if (String(b).includes("LearnHarness MCP on")) { clearTimeout(timer); resolve(); } });
		child.once("exit", () => { clearTimeout(timer); reject(new Error("Isolated voice MCP exited")); });
	});
	const call = async (token: string, name: string, args: unknown) => {
		const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
		return { status: response.status, retry: response.headers.get("retry-after"), body: await response.json() };
	};
	for (const name of ["prepare_audio_upload", "submit_spoken_answer"]) {
		for (const session_id of ["untracked-voice", undefined, 42]) {
			const denied = await call(review, name, { session_id, audio_ref: "unused" });
			assert.equal(denied.status, 200); assert.equal(denied.body.result.isError, true); assert.equal(denied.body.result._meta.status, 403);
		}
	}
	const prepared = await call(review, "prepare_audio_upload", { session_id: "tracked-voice" });
	assert.equal(prepared.status, 200); assert.equal(prepared.body.result.isError, undefined);
	const job = JSON.parse(prepared.body.result.content[0].text);
	const submitted = await call(review, "submit_spoken_answer", { session_id: "tracked-voice", audio_ref: job.job_id });
	assert.equal(submitted.status, 200); assert.equal(submitted.body.result.isError, undefined);
	assert.equal((await call(review, "prepare_audio_upload", { session_id: "tracked-voice" })).body.result.isError, undefined);
	const exhausted = await call(review, "prepare_audio_upload", { session_id: "tracked-voice" });
	assert.equal(exhausted.status, 429); assert.ok(Number(exhausted.retry) > 0);
	const polled = await call(review, "get_spoken_result", { job_id: job.job_id });
	assert.equal(polled.status, 200); assert.equal(polled.body.result.isError, undefined);
	for (const token of [full, legacy]) {
		const unrestricted = await call(token, "prepare_audio_upload", { session_id: "untracked-voice" });
		assert.equal(unrestricted.status, 200); assert.equal(unrestricted.body.result.isError, undefined);
		const fullJob = JSON.parse(unrestricted.body.result.content[0].text);
		assert.equal((await call(token, "submit_spoken_answer", { session_id: "untracked-voice", audio_ref: fullJob.job_id })).body.result.isError, undefined);
		// Polling a non-review session's job is still permitted for review tokens.
		assert.equal((await call(review, "get_spoken_result", { job_id: fullJob.job_id })).body.result.isError, undefined);
	}
});
