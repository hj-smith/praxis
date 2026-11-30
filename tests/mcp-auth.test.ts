import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request as rawRequest } from "node:http";
import { once } from "node:events";
import { Auth, REVIEW_RETENTION_MS, ReviewRegistryUnavailable, ReviewSessions, TOOL_SCOPES, canCall, capabilityRoute, installToolPolicy } from "../mcp/auth";
import { TokenStore, hashToken, readTokens, renameWithRetry, verifyHash } from "../mcp/token-store";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VoiceJobs } from "../mcp/voice-jobs";
import { handleVoiceRequest } from "../mcp/voice-http";
import { VOICE_TOOL_SCOPES } from "../mcp/voice-capability";
import { storeFileErrorResponse, readJsonIfExists } from "../src/store/read-file";
import { createCaptureStore } from "../src/store/capture";
import { captureRequest } from "../src/server/capture";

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
test("store persists hashes only; revocation, expiry and deletion", async (t) => {
	const f = await fixture(t); const token = await f.store.create("xueban", "review");
	assert.equal((await f.store.authenticate(`Bearer ${token}`))?.scope, "review");
	assert.equal((await readFile(f.file, "utf8")).includes(token), false);
	await assert.rejects(f.store.create("legacy", "full"));
	await f.store.change("xueban", "disable");
	assert.equal(await f.store.authenticate(`Bearer ${token}`), undefined);
	await f.store.change("xueban", "delete"); assert.equal((await readTokens(f.file)).length, 0);
	const expiring = await f.store.create("short", "read", new Date(Date.now() + 60_000).toISOString());
	assert.equal(await f.store.authenticate(`Bearer ${expiring}`, Date.now() + 120_000), undefined);
});
test("CLI lists same-name tokens with distinct IDs and revokes each independently despite a stale lock", async (t) => {
	const f = await fixture(t);
	await writeFile(f.file + ".lock", "stale");
	const run = (...args: string[]) => spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "mcp/token-cli.ts", ...args], { encoding: "utf8", env: { ...process.env, LH_MCP_TOKENS_FILE: f.file, LH_MCP_TOKEN_FILE: f.legacy } });
	const created = ["review", "full"].map(scope => run("create", "--name", "手机", "--scope", scope));
	for (const result of created) {
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /^[\w-]{43}\r?\n$/);
		assert.equal(result.stderr, "");
	}
	const [first, second] = created.map(result => result.stdout.trim()) as [string, string];
	assert.equal((await f.store.authenticate(`Bearer ${first}`))?.scope, "review");
	assert.equal((await f.store.authenticate(`Bearer ${second}`))?.scope, "full");
	const listed = run("list");
	assert.equal(listed.status, 0, listed.stderr);
	for (const token of [first, second]) {
		assert.equal(listed.stdout.includes(token), false);
		assert.equal(listed.stdout.includes(hashToken(token)), false);
	}
	const records = JSON.parse(listed.stdout) as { id: string; name: string }[];
	assert.deepEqual(records.map(record => record.name), ["手机", "手机"]);
	assert.notEqual(records[0]!.id, records[1]!.id);
	assert.equal(run("delete", "--id", records[0]!.id).status, 0);
	assert.equal(await f.store.authenticate(`Bearer ${first}`), undefined);
	assert.equal((await f.store.authenticate(`Bearer ${second}`))?.scope, "full");
	assert.equal(run("disable", "--id", records[1]!.id).status, 0);
	assert.equal(await f.store.authenticate(`Bearer ${second}`), undefined);
	assert.equal(run("delete", "--id", records[1]!.id).status, 0);
	assert.deepEqual(await readTokens(f.file), []);
	assert.equal(await readFile(f.file + ".lock", "utf8"), "stale");
	const broken = '{"private-parse-fixture';
	await writeFile(f.file, broken);
	const failed = run("create", "--name", "手机", "--scope", "review");
	assert.match(failed.stderr, /Invalid token store JSON/);
	assert.equal(failed.stderr.includes("private-parse-fixture"), false);
	assert.equal(await readFile(f.file, "utf8"), broken);
});
test("minimum scope for every existing/reserved tool, unknown tools require full", () => {
	for (const [tool, min] of Object.entries(TOOL_SCOPES)) for (const scope of ["read", "review", "full"] as const) {
		assert.equal(canCall(scope, tool), scope === "full" || min === "read" || (scope === "review" && min === "review"), `${scope}: ${tool}`);
	}
	assert.equal(canCall("review", "future_tool"), false); assert.equal(canCall("full", "future_tool"), true);
	assert.equal(canCall("full", "toString"), true);
});
test("capability allow-list is method and path specific", () => {
	for (const [method, route] of [["GET", "/r/a.b-c"], ["GET", "/r/a/status"], ["POST", "/upload/a"], ["GET", "/upload/a/status"]]) assert.equal(capabilityRoute(method, route!), true);
	for (const [method, route] of [["POST", "/r/a"], ["GET", "/upload/a"], ["GET", "/r/"], ["GET", "/r/a/extra"], ["GET", "/upload/a/status/extra"], ["GET", "/mcp"]]) assert.equal(capabilityRoute(method, route!), false);
});
test("failed authentication never throttles valid tokens from the same forwarded IP", async (t) => {
	const f = await fixture(t);
	const token = await f.store.create("reader", "read");
	const auth = new Auth({ ...isolatedEnv(f), LH_MCP_TRUST_LOOPBACK_PROXY: "1", LH_MCP_FAILED_AUTH_PER_MINUTE: "1" });
	const server = createServer(async (req, res) => { if (await auth.authorizeHttp(req, res, "/mcp")) res.writeHead(204).end(); });
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
	const call = (bearer: string) => fetch(base, { headers: { Authorization: `Bearer ${bearer}`, "X-Forwarded-For": "203.0.113.2" } });
	for (let i = 0; i < 12; i++) assert.equal((await call("bad")).status, 401);
	assert.equal((await call(token)).status, 204);
});
test("real MCP server: tool scopes, batches, 300 reads, and original errors", async (t) => {
	const f = await fixture(t);
	const read = await f.store.create("reader", "read"); const review = await f.store.create("xueban", "review"); const full = await f.store.create("owner", "full");
	const dataDir = path.join(f.dir, "app-data");
	const voiceState = path.join(dataDir, "language", "voice");
	await mkdir(path.dirname(voiceState), { recursive: true });
	await writeFile(voiceState, "existing file in place of practice directory");
	let teacherInputs = 0, lessonStarts = 0;
	const inboxDir = path.join(f.dir, "inbox-data"), captureStore = createCaptureStore(inboxDir);
	const cardFile = path.join(f.dir, "learning-card-fixture.json");
	await writeFile(cardFile, "{broken-card");
	let cardError = "";
	try { readJsonIfExists(cardFile); }
	catch (error) { cardError = (error as Error).message; }
	assert.match(cardError, /不是有效的 JSON/);
	const brokenBackendJson = "";
	const backendReason = await new Response(brokenBackendJson).json().catch(error => error.message) as string;
	const backend = createServer(async (req, res) => {
		if (req.url?.startsWith("/api/inbox/cards?")) {
			let response: Response;
			try { readJsonIfExists(cardFile); throw new Error("Expected damaged fixture"); }
			catch (error) { response = storeFileErrorResponse(error)!; }
			res.writeHead(response.status, { "content-type": "application/json" });
			res.end(await response.text());
			return;
		}
		if (req.url === "/api/review/snapshot?scope=all" || req.url === "/api/plan") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(brokenBackendJson);
			return;
		}
		if (req.url === "/api/inbox") {
			if (req.method === "POST") {
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(chunk);
				const owner = String(req.headers["x-lh-capture-owner"] ?? "local");
				const response = await captureRequest(new Request("http://fixture/api/inbox", {
					method: "POST", headers: { "x-lh-capture-owner": owner }, body: Buffer.concat(chunks).toString("utf8"),
				}), "capture", () => {}, captureStore);
				res.writeHead(response.status, { "content-type": "application/json" });
				res.end(await response.text());
				return;
			}
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ spoken: "Inbox fixture", data: {} }));
			return;
		}
		if (req.url === "/api/chats" && req.method === "POST") {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const { title } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			const id = typeof title === "string" && title.startsWith("手机开课") ? `lesson-${++lessonStarts}` : "review-created";
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id }));
			return;
		}
		if (req.url === "/api/chat" && req.method === "POST") teacherInputs++;
		const review = { dueReviews: [], dueNew: [], groups: [{ picks: [], due: 0 }], stats: {} };
		const data = req.url === "/api/chats" ? (req.method === "POST" ? { id: "review-created" } : { chats: [] }) : req.url === "/api/review" ? review : req.url === "/api/graph" ? { propositions: [], chains: [] } : req.url === "/api/profile" ? {} : { id: req.url?.split("/").at(-1), title: "Fixture", kind: "practice", messages: [], turnInFlight: false };
		res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data));
	});
	backend.listen(0, "127.0.0.1"); await once(backend, "listening");
	t.after(async () => { backend.closeAllConnections(); await new Promise<void>((r) => backend.close(() => r())); });
	const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening"); const port = (probe.address() as { port: number }).port; await new Promise<void>((r) => probe.close(() => r()));
	const child = spawn(process.execPath, ["--import", "tsx", "mcp/learnharness-mcp.ts"], { env: { ...isolatedEnv(f), LH_DATA_DIR: dataDir, LH_MCP_PORT: String(port), LH_MCP_RATE_PER_MINUTE: "100", LH_MCP_FAILED_AUTH_PER_MINUTE: "100", LH_MCP_DAILY_CAP: "2", LH_CAPTURE_DAILY_BYTES: "1", LH_WAIT_MS: "1", LH_URL: `http://127.0.0.1:${(backend.address() as { port: number }).port}` }, stdio: ["ignore", "pipe", "pipe"] });
	const exited = once(child, "exit"); let logs = ""; child.stdout.on("data", (b) => { logs += b; }); child.stderr.on("data", (b) => { logs += b; });
	t.after(async () => { child.kill(); await exited; });
	await new Promise<void>((resolve, reject) => { const timeout = setTimeout(() => reject(new Error("MCP did not start")), 20_000); child.stdout.on("data", (b) => { if (String(b).includes("LearnHarness MCP on")) { clearTimeout(timeout); resolve(); } }); child.once("exit", () => { clearTimeout(timeout); reject(new Error("MCP exited")); }); });
	const request = (token: string, body: unknown, route = "/mcp") => fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
	const rpc = (method: string, params?: unknown, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
	const tool = (name: string, args = {}, id = 1) => rpc("tools/call", { name, arguments: args }, id);
	const invalid = await request("invalid", rpc("tools/list"));
	assert.equal(invalid.status, 401);
	assert.equal((await invalid.json()).error, "invalid bearer token");
	const beforeBatch = teacherInputs;
	const batch = await request(review, [tool("list_sessions", {}, 1), tool("start_session", { mode: "lesson", topic: "blocked" }, 2), tool("send_message", { session_id: "untracked", message: "blocked" }, 3)]);
	assert.equal(batch.status, 200);
	const results = await batch.json() as { id: number; result: { isError?: boolean; _meta?: { status: number } } }[];
	assert.equal(results.length, 3);
	assert.equal(results.find(result => result.id === 1)?.result?.isError, undefined);
	for (const id of [2, 3]) assert.equal(results.find(result => result.id === id)?.result?._meta?.status, 403);
	assert.equal(teacherInputs, beforeBatch);
	for (let i = 0; i < 300; i++) {
		const inbox = await request(read, tool("list_teaching_priorities"));
		assert.equal(inbox.status, 200);
		assert.equal((await inbox.json()).result.structuredContent.spoken, "Inbox fixture");
	}
	const failedCard = await (await request(read, tool("get_learning_card", { cluster_id: "fixture" }))).json();
	assert.equal(failedCard.result.isError, true);
	assert.equal(failedCard.result.content[0].text, cardError);
	const failedVoice = await (await request(full, tool("prepare_audio_upload", { session_id: "fixture" }))).json();
	assert.equal(failedVoice.result.isError, true);
	assert.equal(failedVoice.result._meta.status, 503);
	assert.match(failedVoice.result.content[0].text, /EEXIST.*mkdir.*app-data/);
	for (const [name, args] of [["learner_snapshot", { scope: "all" }], ["get_daily_plan", {}]] as const) {
		const failure = await (await request(read, tool(name, args))).json();
		assert.equal(failure.result.isError, true);
		assert.equal(failure.result.content[0].text, backendReason);
	}
	for (const [token, count] of [[read, 11], [review, 26], [full, 26]] as const) {
		const result = await (await request(token, rpc("tools/list"))).json(); assert.equal(result.result.tools.length, count);
		if (token === review) {
			const tools = result.result.tools as { name: string; description: string }[];
			const description = (name: string) => tools.find(tool => tool.name === name)!.description;
			assert.match(description("record_review"), /remain available.*before queue creation.*server now/);
			assert.doesNotMatch(description("record_review"), /24 hours|120 seconds|queue_expired/);
			assert.doesNotMatch(description("export_offline_pack"), /max 7/);
			assert.doesNotMatch(description("sync_events"), /Maximum 200/);
		}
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
	const start = tool("start_session", { mode: "review", event_id: "review-retry" });
	assert.equal((await (await request(review, start)).json()).result.isError, undefined);
	const afterStart = teacherInputs;
	assert.equal((await (await request(review, start)).json()).result.isError, undefined);
	assert.equal(teacherInputs, afterStart);
	const recorded = JSON.parse(await readFile(registry, "utf8"));
	assert.deepEqual(recorded.map((entry: { id: string }) => entry.id), ["review-created"]);
	assert.ok(Number.isFinite(Date.parse(recorded[0].created_at)));
	assert.equal((await (await request(review, rpc("tools/call", { name: "send_message", arguments: { session_id: "review-created", message: "private-answer-fixture" } }))).json()).result.isError, undefined);
	const again = await request(review, tool("send_message", { session_id: "review-created", message: "again" }));
	assert.equal(again.status, 200);
	assert.equal((await again.json()).result.isError, undefined);
	assert.equal((await (await request(full, tool("not_registered"))).json()).result.isError, true);
	await assert.rejects(stat(path.join(f.dir, "daily-usage.json")), { code: "ENOENT" });
	const phoneStart = async (event_id?: string, topic = "手机开课：傅里叶变换") => {
		const response = await request(full, tool("start_session", { mode: "lesson", topic, wait: false, event_id }));
		assert.equal(response.status, 200);
		const { result } = await response.json();
		assert.equal(result.isError, undefined);
		return result.structuredContent.data.session_id;
	};
	assert.equal(await phoneStart(), "lesson-1");
	assert.equal(await phoneStart(), "lesson-2");
	assert.equal(await phoneStart("retry"), "lesson-3");
	assert.equal(await phoneStart("retry"), "lesson-3");
	assert.equal(await phoneStart("retry", "手机开课：卷积"), "lesson-4");
	assert.equal(await phoneStart("retry"), "lesson-3");
	const malformedBody = '{"private-malformed-fixture": "incomplete"';
	let parserMessage = "";
	try { JSON.parse(malformedBody); } catch (error) { parserMessage = (error as Error).message; }
	const malformed = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${read}`, "Content-Type": "application/json" }, body: malformedBody });
	assert.equal(malformed.status, 400);
	assert.deepEqual((await malformed.json()).error, { code: -32700, message: parserMessage });
	for (const [filename, mime, bytes] of [
		["phone.heic", "image/heic", Buffer.alloc(60 * 1024 * 1024, 0xa7)],
		["notes.zip", "application/zip", Buffer.from("504b0506000000000000000000000000000000000000", "hex")],
	] as const) {
		const response = await request(review, tool("capture", { kind: "resource", attachment: { filename, mime, base64: bytes.toString("base64") } }));
		const result = await response.json();
		assert.equal(response.status, 200, JSON.stringify(result));
		assert.equal(result.result.isError, undefined, JSON.stringify(result));
		const { item } = result.result.structuredContent.data;
		assert.equal(item.attachment.original_filename, filename);
		assert.equal(item.attachment.size, bytes.length);
		const actual = await readFile(path.join(inboxDir, "capture", "blobs", item.attachment.sha256));
		assert.ok(actual.equals(bytes), `${filename} returned different bytes`);
	}
	assert.equal(createCaptureStore(inboxDir).readPriorities().inbox.length, 2);
	// Use raw HTTP so client-side URL canonicalization cannot hide path mistakes.
	for (const [method, route, status] of [["GET", "/mcp/", 404], ["GET", "/MCP", 404], ["GET", "/r/%2e%2e/mcp", 401], ["GET", "//mcp", 404], ["POST", "/mcp?x", 401], ["GET", "/mcp", 401], ["HEAD", "/mcp", 401], ["OPTIONS", "/mcp", 401]] as const) {
		const actual = await new Promise<number>((resolve, reject) => { const req = rawRequest({ host: "127.0.0.1", port, path: route, method }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode!)); }); req.on("error", reject); req.end(); });
		assert.equal(actual, status, `${method} ${route}`);
	}
	assert.equal((await request(full, rpc("tools/list"), "/mcp?x")).status, 200);
	await writeFile(path.join(f.dir, "daily-usage.json"), "broken-quota");
	const lesson = await request(full, tool("start_session", { mode: "lesson", event_id: "new-with-broken-quota" }));
	assert.equal(lesson.status, 200);
	assert.equal((await lesson.json()).result.isError, undefined);
	assert.equal(await readFile(path.join(f.dir, "daily-usage.json"), "utf8"), "broken-quota");
	const savedStore = await readFile(f.file, "utf8"); await writeFile(f.file, "broken-token-store");
	const unavailable = await request(full, rpc("tools/list"));
	assert.equal(unavailable.status, 503);
	assert.equal((await unavailable.json()).error, "Invalid token store JSON");
	await writeFile(f.file, savedStore);
	// Use a directory in place of the file to force a registry I/O error during enrollment.
	const failedRecorder = await f.store.create("registry-failure", "review");
	await rm(registry);
	await mkdir(registry);
	const beforeRecordingFailure = teacherInputs;
	const recordingFailed = await (await request(failedRecorder, tool("start_session", { mode: "review", event_id: "failed-enrollment" }))).json();
	assert.equal(recordingFailed.result._meta.status, 503); assert.match(recordingFailed.result.content[0].text, /created but could not be recorded.*first teacher input was not sent/);
	assert.equal(teacherInputs, beforeRecordingFailure);
	await request(read, {}, "/r/capability-secret-fixture/status");
	await f.store.change("reader", "disable"); assert.equal((await request(read, rpc("tools/list"))).status, 401);
	await assert.rejects(stat(path.join(f.dir, "audit.jsonl")), { code: "ENOENT" });
	assert.match(logs, /MCP readBody SyntaxError/);
	assert.match(logs, /MCP startVoiceJobs Error/);
	assert.doesNotMatch(logs, /\b(?:GET|POST) \/mcp\b|EEXIST|app-data/);
	for (const secret of [read, review, full, failedRecorder, "private-answer-fixture", "capability-secret-fixture", "private-malformed-fixture", "Authorization"]) assert.equal(logs.includes(secret), false, "secret absent");
});

test("SDK wrapped handlers independently enforce review arguments and tracked sessions", async (t) => {
	const f = await fixture(t); const auth = new Auth(isolatedEnv(f));
	const identity = { name: "reviewer", key: hashToken("fixture"), scope: "review" as const };
	const context = { identity }; const server = new McpServer({ name: "fixture", version: "1" });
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

test("atomic rename retries transient EPERM and stops on permanent errors", async () => {
	let attempts = 0;
	await renameWithRetry("from", "to", async () => { if (++attempts < 3) throw Object.assign(new Error("busy"), { code: "EPERM" }); }); assert.equal(attempts, 3);
	attempts = 0; await assert.rejects(renameWithRetry("from", "to", async () => { attempts++; throw Object.assign(new Error("missing"), { code: "ENOENT" }); })); assert.equal(attempts, 1);
});

test("integrated voice gate: signed capabilities and bearer upload scopes without rate limits", async t => {
	const f = await fixture(t);
	const auth = new Auth({ ...isolatedEnv(f), LH_MCP_FAILED_AUTH_PER_MINUTE: "2", LH_MCP_CAPABILITY_PER_MINUTE: "1", LH_MCP_CAPABILITY_GLOBAL_PER_MINUTE: "1", LH_MCP_RATE_PER_MINUTE: "1" });
	const jobs = new VoiceJobs(path.join(f.dir, "voice"), {
		question: async session => ({ id: session, prompt: "Say hello" }),
		transcode: async () => { throw new Error("No analysis in auth integration test"); },
		analyze: async () => { throw new Error("No speech service in auth integration test"); },
		grade: async () => { throw new Error("No teacher in auth integration test"); },
	});
	const server = createServer(async (req, res) => {
		const pathname = new URL(req.url!, "http://localhost").pathname;
		const context = await auth.authorizeHttp(req, res, pathname, token => jobs.verifyCapability(token));
		if (context) await handleVoiceRequest(req, res, pathname, jobs, () => !!context.identity && canCall(context.identity.scope, "prepare_audio_upload"));
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await jobs.close(); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const prepared = await jobs.prepare({ session_id: "capability" }, base);
	const token = prepared.record_url.split("/").at(-1)!;
	const forged = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
	assert.equal((await fetch(`${base}/r/${forged}`)).status, 404);
	assert.equal((await fetch(`${base}/upload/${forged}/status`)).status, 404);
	assert.equal((await fetch(`${base}/upload/${forged}`, { method: "POST" })).status, 404);
	for (const route of [`/r/${token}`, `/r/${token}/status`, `/upload/${token}/status`]) assert.equal((await fetch(base + route)).status, 200);
	const unrelated = await jobs.prepare({ session_id: "unrelated" }, base);
	assert.equal((await fetch(unrelated.record_url)).status, 200);
	const audio = Buffer.from("RIFF0000WAVEfmt synthetic test bytes");
	assert.equal((await fetch(prepared.upload_url, { method: "POST", body: audio })).status, 202);
	assert.equal((await fetch(prepared.upload_url, { method: "POST", body: audio })).status, 202);
	for (const scope of ["read", "review", "full"] as const) {
		const bearer = await f.store.create(scope, scope);
		const p = await jobs.prepare({ session_id: scope }, base);
		const route = `${base}/audio-jobs/${p.job_id}/upload`;
		const response = await fetch(route, { method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: audio });
		assert.equal(response.status, scope === "read" ? 403 : 202);
	}
	const fullToken = await f.store.create("upload-owner", "full");
	for (const session_id of ["upload-one", "upload-two"]) {
		const prepared = await jobs.prepare({ session_id }, base);
		const response = await fetch(`${base}/audio-jobs/${prepared.job_id}/upload`, { method: "POST", headers: { Authorization: `Bearer ${fullToken}` }, body: audio });
		assert.equal(response.status, 202);
	}
	const p = await jobs.prepare({ session_id: "missing" }, base);
	assert.equal((await fetch(`${base}/audio-jobs/${p.job_id}/upload`, { method: "POST", body: audio })).status, 401);
});


test("disabled voice gate rejects capability routes", async t => {
	const f = await fixture(t); const auth = new Auth(isolatedEnv(f));
	const server = createServer(async (req, res) => {
		await auth.authorizeHttp(req, res, new URL(req.url!, "http://localhost").pathname, () => false);
	});
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const token = "a".repeat(32) + "." + "b".repeat(43);
	for (const [method, route] of [["GET", `/r/${token}`], ["GET", `/r/${token}/status`], ["GET", `/upload/${token}/status`], ["POST", `/upload/${token}`]]) {
		assert.equal((await fetch(base + route, { method })).status, 404);
	}
});


test("real MCP voice tools restrict review sessions and keep accepting preparations", async t => {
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
		return { status: response.status, body: await response.json() };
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
	const repeated = await call(review, "prepare_audio_upload", { session_id: "tracked-voice" });
	assert.equal(repeated.status, 200);
	assert.equal(repeated.body.result.isError, undefined);
	const submission = await call(review, "submit_spoken_answer", { session_id: "tracked-voice", audio_base64: Buffer.alloc(3 * 1024 * 1024).toString("base64") });
	assert.equal(submission.status, 200);
	assert.equal(submission.body.result.isError, undefined);
	const recording = JSON.parse(submission.body.result.content[0].text);
	assert.equal(recording.upload_used, true);
	assert.equal(recording.upload_offset, 3 * 1024 * 1024);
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
