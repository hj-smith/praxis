/** Real MCP -> isolated Next app commute smoke. Never discovers or uses live services. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { TOOL_SCOPES, canCall } from "../mcp/auth.ts";
import { seedCompanionReview } from "../tests/helpers/companion-review-fixture.ts";
import { TokenStore } from "../mcp/token-store.ts";
import type { CompanionItem, ReviewEnvelope } from "../src/core/companion-review.ts";
import { copyReviewData } from "./copy-review-data.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-companion-smoke-"));
const data = path.join(root, "data");
const appPort = 10016, mcpPort = 10015;
const copySource = process.env.LH_REVIEW_COPY_FROM;
const children: ChildProcess[] = [];
const logs: fs.WriteStream[] = [];
const isolated = {
	...process.env, NODE_ENV: "development" as const, NEXT_TELEMETRY_DISABLED: "1",
	LH_DATA_DIR: data, LH_AUTH_FILE: path.join(root, "empty-credentials-fixture"),
	LH_MCP_TOKEN_FILE: path.join(root, "absent-legacy-fixture"), LH_MCP_TOKENS_FILE: path.join(root, "mcp-credentials-fixture"),
	LH_MCP_DISABLE_LEGACY: "1", LH_VOICE_DATA_DIR: path.join(root, "synthetic-voice"),
	LH_MCP_QUOTA_FILE: path.join(root, "quota.json"), LH_MCP_AUDIT_FILE: path.join(root, "audit.jsonl"),
	LH_MCP_REVIEW_SESSIONS_FILE: path.join(root, "review-sessions.json"), LH_MCP_DAILY_CAP: "3",
	LH_MCP_PORT: String(mcpPort), LH_URL: `http://127.0.0.1:${appPort}`,
	LH_INBOX_DEBOUNCE_MS: "100", LH_INBOX_SUMMARY_DAILY_CALLS: "0",
	// Disable external embeddings in acceptance; organizer rules still run.
	LH_EMBED_URL: "http://127.0.0.1:1",
	LH_MCP_RATE_PER_MINUTE: "500", LH_MCP_TRUST_LOOPBACK_PROXY: "0",
};
// Do not inherit a desktop instance's private API gate or voice origin.
delete (isolated as NodeJS.ProcessEnv).LH_PUBLIC_BASE_URL;
for (const key of Object.keys(isolated)) if (key.startsWith("LH_DESKTOP")) delete (isolated as Record<string, string | undefined>)[key];
async function freePort(port: number) {
	const probe = createServer(); probe.listen(port, "127.0.0.1"); await once(probe, "listening"); await new Promise<void>((resolve) => probe.close(() => resolve()));
}
function launch(name: string, args: string[]) {
	const log = fs.createWriteStream(path.join(root, `${name}.log`)); logs.push(log);
	const child = spawn(process.execPath, args, { env: isolated, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	child.stdout!.pipe(log); child.stderr!.pipe(log); children.push(child); return child;
}
async function waitReady(url: string, child: ChildProcess) {
	const deadline = Date.now() + 180000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) throw new Error(`Isolated process exited; logs in ${root}`);
		try { const response = await fetch(url, { signal: AbortSignal.timeout(1000) }); await response.body?.cancel(); if (response.ok || response.status === 401) return; } catch { /* startup */ }
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`Isolated startup timed out; logs in ${root}`);
}
// Only the teacher is synthetic: all review/capture requests reach the real Next app.
const sessions = new Map<string, { id: string; title: string; messages: unknown[]; turnInFlight: boolean }>();
const bridge = httpServer(async (req, res) => {
 try {
  const pathname = new URL(req.url!, "http://localhost").pathname;
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const json = (value: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  if (pathname === "/api/chats" && req.method === "POST") {
   const id = "synthetic-session"; const chat = { id, title: "Isolated teacher", messages: [], turnInFlight: false };
   sessions.set(id, chat); json(chat); return;
  }
  if (pathname.startsWith("/api/chats/") && sessions.has(pathname.split("/").at(-1)!)) { json(sessions.get(pathname.split("/").at(-1)!)); return; }
  if (pathname === "/api/chat") {
   const input = JSON.parse(body.toString()); const chat = sessions.get(input.chatId)!;
   chat.turnInFlight = true;
   chat.messages.push({ role: "user", content: input.input.text, timestamp: Date.now() });
   setTimeout(() => { chat.messages.push({ role: "assistant", content: [{ type: "text", text: "Stress is force per area.\n|a|b|\n|---|---|\n|1|2|\n$$F/A$$" }], timestamp: Date.now() }); chat.turnInFlight = false; }, 300);
   json({ ok: true }); return;
  }
  const response = await fetch(`http://127.0.0.1:${appPort}${req.url}`, { method: req.method, headers: { "Content-Type": "application/json", ...(req.headers["x-lh-capture-owner"] ? { "x-lh-capture-owner": String(req.headers["x-lh-capture-owner"]) } : {}) }, ...(body.length ? { body } : {}) });
  res.writeHead(response.status, { "Content-Type": "application/json" }).end(await response.text());
 } catch { res.writeHead(500).end(); }
});
const latencies: Array<{ tool: string; ms: number }> = [];
let rpcId = 0;
const stats = (values: number[]) => {
	const sorted = [...values].sort((a, b) => a - b), middle = (sorted.length - 1) / 2;
	return { p50_ms: +((sorted[Math.floor(middle)]! + sorted[Math.ceil(middle)]!) / 2).toFixed(2), max_ms: +sorted.at(-1)!.toFixed(2) };
};
try {
	await freePort(appPort); await freePort(mcpPort);
	const copied = copySource ? copyReviewData(copySource, data) : undefined;
	if (!copySource) seedCompanionReview(data, 12);
	fs.writeFileSync(isolated.LH_AUTH_FILE, "{}");
	const credential = await new TokenStore(isolated.LH_MCP_TOKENS_FILE, isolated.LH_MCP_TOKEN_FILE, true).create("commute-fixture", "review");
	console.log(`Starting isolated Next app on ${appPort}; temporary artifacts: ${root}`);
	const app = launch("app", ["node_modules/next/dist/bin/next", "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(appPort)]);
	await waitReady(`${isolated.LH_URL}/api/health`, app);
	await fetch(`${isolated.LH_URL}/api/review/snapshot`, { signal: AbortSignal.timeout(120000) });
	// Warm compilation only. These create neither events nor sessions.
	for (const route of ["queue", "events"]) await fetch(`${isolated.LH_URL}/api/review/${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(120000) });
	for (const route of ["/api/inbox", "/api/review/flag"]) await fetch(`${isolated.LH_URL}${route}`, { method: "POST", body: "{}" });
 bridge.listen(0, "127.0.0.1"); await once(bridge, "listening");
 isolated.LH_URL = `http://127.0.0.1:${(bridge.address() as { port: number }).port}`;
 console.log("Next routes compiled; starting isolated MCP on 10015 with synthetic teacher only.");
	const mcp = launch("mcp", ["--import", "tsx", "mcp/learnharness-mcp.ts"]);
	await waitReady(`http://127.0.0.1:${mcpPort}/mcp`, mcp);
	const call = async <T>(tool: string, args: unknown): Promise<ReviewEnvelope<T>> => {
		const start = performance.now();
		const response = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: "POST", headers: {
			Authorization: `Bearer ${credential}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
		}, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: args } }), signal: AbortSignal.timeout(5000) });
		const rpc = await response.json();
		const ms = performance.now() - start; latencies.push({ tool, ms: +ms.toFixed(2) });
		assert.equal(response.status, 200); assert.ok(!rpc.error); assert.ok(!rpc.result.isError, JSON.stringify(rpc.result)); assert.ok(ms < 3000, `${tool} exceeded 3 seconds`);
		const result = rpc.result.structuredContent as ReviewEnvelope<T>;
		assert.equal(typeof result.spoken, "string"); assert.ok(result.data); return result;
	};
	const credentials = { review: credential,
 read: await new TokenStore(isolated.LH_MCP_TOKENS_FILE, isolated.LH_MCP_TOKEN_FILE, true).create("reader-fixture", "read"),
 full: await new TokenStore(isolated.LH_MCP_TOKENS_FILE, isolated.LH_MCP_TOKEN_FILE, true).create("full-fixture", "full") };
 const scopeCounts: Record<string, number> = {};
 for (const scope of ["read", "review", "full"] as const) {
  const response = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${credentials[scope]}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list" }) });
  const names = (await response.json()).result.tools.map((tool: { name: string }) => tool.name).sort();
  scopeCounts[scope] = names.length;
  assert.equal(names.length, scope === "read" ? 6 : 15);
  assert.deepEqual(names, Object.keys(TOOL_SCOPES).filter(name => canCall(scope, name) && !["sync_events"].includes(name)).sort());
 }
 const sessionsBefore = fs.readdirSync(path.join(data, "chats")).length;
	for (let attempt = 0; attempt < (copySource ? 5 : 1); attempt++) await call("learner_snapshot", {});
	let round: ReviewEnvelope<{ queue_token: string; items: CompanionItem[] }> | undefined;
	for (let attempt = 0; attempt < (copySource ? 5 : 1); attempt++) round = await call("get_review_queue", { budget_minutes: 10, modality: "voice", max_items: 10, ...(copySource ? { exclude_active_lessons: false } : {}) });
	assert.ok(round);
	assert.ok(round.data.items.length >= (copySource ? 1 : 10), "Copy must contain an eligible due question");
	const toRecord = copySource ? round.data.items.slice(0, 1) : round.data.items;
	for (const [index, item] of toRecord.entries()) {
		assert.ok(!round.spoken.includes(item.expected));
		await call("record_review", { event_id: `commute-${index}`, queue_token: round.data.queue_token, item_id: item.item_id,
			response_text: "Simulated learner answer", grade: index === 3 ? "again" : "good", outcome: index === 3 ? "surrendered" : "solved",
			miss_class: index === 3 ? "structural" : null, rung: null, latency_s: 8, modality: "voice", occurred_at: new Date().toISOString(),
			...(index === 2 ? { stated_confidence: 80 } : {}) });
	}
	const sessionsAfter = fs.readdirSync(path.join(data, "chats")).length;
	assert.equal(sessionsAfter, sessionsBefore);
	assert.equal(fs.existsSync(isolated.LH_MCP_QUOTA_FILE), false);
	const review = await (await fetch(`${isolated.LH_URL}/api/review`)).json();
	const persistedEvents = review.events.filter((event: { source: string }) => event.source === "xueban").length;
	assert.ok(persistedEvents >= toRecord.length);
	// Simulate a torn journal before a real HTTP capture and inbox read.
 fs.mkdirSync(path.join(data, "capture"), { recursive: true });
 fs.appendFileSync(path.join(data, "capture", "items.jsonl"), '{"type":"inbox"');
 const attachment = await call<{ item: { attachment: { size: number } } }>("capture", { kind: "resource", event_id: "combined-attachment", attachment: { filename: "commute.txt", mime: "text/plain", base64: Buffer.from("Isolated attachment").toString("base64") } });
 assert.equal(attachment.data.item.attachment.size, 19);
 // Wait for the actual Next capture debounce to persist the organized inbox.
 let organized = false;
 for (let n = 0; n < 100; n++) {
  const response = await fetch(`http://127.0.0.1:${appPort}/api/inbox`);
  const view = await response.json();
  if (view.data.clusters?.some((cluster: { sources: string[] }) => cluster.sources.includes("file"))) { organized = true; break; }
  await new Promise(resolve => setTimeout(resolve, 100));
 }
 assert.ok(organized, "Next startup/capture organizer did not persist attachment cluster");
 // Invoke the real prober tool over the same isolated app-owned capture store.
 const priorityStart = performance.now();
 const priorityCheck = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
  import assert from "node:assert/strict";
  import { proberGraphTools } from "./src/agent/tools/graph.ts";
  import { teachingPriorities } from "./src/server/capture.ts";
  import { stores } from "./src/server/stores.ts";
  const tool = proberGraphTools({ ...stores, readTeachingPriorities: teachingPriorities }).list_teaching_priorities;
  const listStart = performance.now();
  const result = await tool.execute("combined-organizer", {});
  const listMs = +(performance.now() - listStart).toFixed(2);
  const view = result.details;
  assert.ok(view.clusters.some(cluster => cluster.sources.includes("file")));
  assert.equal(view.items, undefined);
  const cluster = view.clusters.find(cluster => cluster.sources.includes("file"));
  const detailStart = performance.now();
  const detail = await tool.execute("combined-organizer-detail", { cluster_id: cluster.cluster_id });
  const detailMs = +(performance.now() - detailStart).toFixed(2);
  assert.ok(detail.details.items.length > 0);
  console.log(JSON.stringify({ clusters: view.clusters.length, items_in_attachment_cluster: detail.details.items.length, list_teaching_priorities_ms: listMs, cluster_expansion_ms: detailMs }));
 `], { env: isolated, encoding: "utf8", windowsHide: true, timeout: 15000 });
 assert.equal(priorityCheck.status, 0, priorityCheck.stderr);
 const organizerView = JSON.parse(priorityCheck.stdout);
 const priorityCheckMs = +(performance.now() - priorityStart).toFixed(2);
 const beforeFlag = await call<{ queue_token: string; items: CompanionItem[] }>("get_review_queue", { budget_minutes: 10, modality: "voice", max_items: 10 });
 const flaggedId = beforeFlag.data.items[0]!.prop_ids[0]!;
 await call("flag_for_teaching", { prop_ids: [flaggedId], evidence: "Please explain again", severity: "high", event_id: "combined-flag" });
 const afterFlag = await call<{ items: CompanionItem[] }>("get_review_queue", { budget_minutes: 10, modality: "voice", max_items: 10 });
 assert.ok(afterFlag.data.items.every(item => !item.prop_ids.includes(flaggedId)));
 const started = await call<{ session_id: string }>("start_session", { mode: "review", wait: false, render: "voice", event_id: "combined-start", ignored_extra_field: "stripped by schema" });
 const replayed = await call<{ session_id: string }>("start_session", { mode: "review", wait: false, render: "voice", event_id: "combined-start" });
 assert.equal(replayed.data.session_id, started.data.session_id);
 let finished;
 for (let n = 0; n < 30; n++) {
  finished = await call<{ status: string; full_text?: string }>("get_session", { session_id: started.data.session_id, wait: false, render: "voice" });
  if (finished.data.status === "done") break;
  await new Promise(resolve => setTimeout(resolve, 50));
 }
 assert.equal(finished!.data.status, "done"); assert.match(finished!.data.full_text!, /Stress/);
 const report = { mode: copySource ? "real MCP -> isolated Next app with copied real learning data" : "real MCP -> isolated Next app", mcp_url: `http://127.0.0.1:${mcpPort}/mcp`, ...(copied ? { copied } : { seeded_due_cards: 12 }),
		scope_counts: scopeCounts, organizer: { ...organizerView, list_teaching_priorities_process_ms: priorityCheckMs, debounce: "real Next capture scheduler", embeddings: "disabled; rule fallback", nightly_startup: "Next instrumentation register" },
		sessions_before: sessionsBefore, sessions_after: sessionsAfter, exclude_active_lessons: !copySource, recorded_items: toRecord.length, persisted_review_events: persistedEvents, daily_cap_charged_for_commute: false, combined_capture_flag_async_voice_scopes: "passed", teacher: "synthetic; review and capture use real isolated Next routes",
		calls: latencies, overall: stats(latencies.map((entry) => entry.ms)),
		by_tool: Object.fromEntries([...new Set(latencies.map((entry) => entry.tool))].map((tool) => [tool, stats(latencies.filter((entry) => entry.tool === tool).map((entry) => entry.ms))])) };
	fs.writeFileSync(path.join(root, "results.json"), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
} finally {
	for (const child of children.reverse()) {
		if (child.pid && child.exitCode === null) {
			if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
			else child.kill("SIGTERM");
		}
	}
	bridge.closeAllConnections(); if (bridge.listening) await new Promise<void>(resolve => bridge.close(() => resolve()));
 for (const log of logs) log.end();
}
