import assert from "node:assert/strict";
import { test } from "node:test";
import fs, { mkdtempSync, readFileSync, writeFileSync, appendFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createCaptureStore } from "../src/store/capture.ts";
import { captureRequest } from "../src/server/capture.ts";
import { StartRequests } from "../mcp/start-requests.ts";
import { registerCaptureTools } from "../mcp/capture-tools.ts";
import { safeTeachingPriorities } from "../src/core/capture-safety.ts";
import { createInboxOrganizer } from "../src/server/inbox-organizer.ts";
import { LeaseBusy } from "../src/store/lease-lock.ts";

function fixture(t: { after: (fn: () => void) => void }) {
 const dir = mkdtempSync(path.join(tmpdir(), "lh-p1-review-"));
 t.after(() => rmSync(dir, { recursive: true, force: true }));
 return dir;
}
const note = { kind: "question" as const, text: "Pressure", title: "" };

test("torn journal tail and corrupt lines survive reload and subsequent capture", t => {
 const dir = fixture(t), store = createCaptureStore(dir);
 store.capture(note);
 const journal = path.join(dir, "capture", "items.jsonl");
 appendFileSync(journal, 'not-json\n{"type":"inbox"');
 const warning = t.mock.method(console, "warn");
 const cold = createCaptureStore(dir);
 assert.equal(cold.readPriorities().inbox.length, 1);
 assert.equal(warning.mock.callCount(), 1);
 cold.readPriorities(); assert.equal(warning.mock.callCount(), 1);
 cold.capture({ ...note, text: "New note" });
 assert.equal(cold.readPriorities().inbox.length, 2);
 assert.equal(createCaptureStore(dir).readPriorities().inbox.length, 2);
 assert.ok(readFileSync(journal, "utf8").includes('"inbox"\n{"type"'));
});

test("raw extra fields and response format do not change an explicit opening retry", async t => {
 const starts = new StartRequests(path.join(fixture(t), "starts"));
 const args = { mode: "review", event_id: "retry" };
 let sessions = 0;
 assert.equal(await starts.execute("owner", { ...args, extra: "first" }, async identified => { sessions++; identified("session"); return "session"; }, async id => id), "session");
 assert.equal(await starts.execute("owner", { ...args, extra: "different", wait: false, render: "voice" }, async () => { sessions++; return "wrong"; }, async id => id), "session");
 assert.equal(sessions, 1);
});

test("invalid capture environment overrides warn and use defaults", t => {
 const warning = t.mock.method(console, "warn");
 for (const value of ["", " ", "0", "-1", "bad", "1.5", "Infinity"]) {
  const store = createCaptureStore(fixture(t), { NODE_ENV: "test", LH_CAPTURE_LOCK_STALE_SECONDS: value, LH_CAPTURE_EVENT_TTL_DAYS: value });
  assert.ok(store.capture(note).inbox_id);
 }
 assert.equal(warning.mock.callCount(), 14);
 assert.ok(warning.mock.calls.every(call => /LH_CAPTURE_(LOCK_STALE_SECONDS|EVENT_TTL_DAYS)/.test(String(call.arguments[0]))));
});

test("capture reports definitive HTTP errors and recommends the same event id only when delivery is unknown", async () => {
 type ToolResult = { isError?: boolean; structuredContent: { spoken: string; data: { error: string; http_status: number } } };
 type Handler = (input: unknown) => Promise<ToolResult>;
 const handlers = new Map<string, Handler>();
 const server = { registerTool(name: string, _config: unknown, handler: Handler) { handlers.set(name, handler); } } as unknown as McpServer;
 let respond = async (): Promise<Response> => Response.json({ data: { inbox_id: "saved" } });
 registerCaptureTools(server, { request: async () => respond() });
 const input = { ...note, event_id: "attachment", attachment: { filename: "n.zip", mime: "application/zip", base64: "YWJjZA==" } };
 const capture = handlers.get("capture")!;
 for (const [status, error, guidance] of [[400, "missing file name", /修正输入/], [413, "proxy upload limit", /入口的限制/], [500, "ENOSPC: no space left on device", /释放存储空间/]] as const) {
  respond = async () => Response.json({ data: { error } }, { status });
  const result = await capture(input);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.data.http_status, status);
  assert.equal(result.structuredContent.data.error, error);
  assert.match(result.structuredContent.spoken, guidance);
  assert.doesNotMatch(result.structuredContent.spoken, /相同的事件编号/);
 }
 respond = async () => { throw new DOMException("upload timeout", "TimeoutError"); };
 assert.match((await capture(input)).structuredContent.spoken, /upload timeout.*相同的事件编号/s);
 assert.match((await capture({ ...input, event_id: undefined })).structuredContent.spoken, /先检查收件箱/);
 respond = async () => { throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" }); };
 assert.match((await capture(input)).structuredContent.spoken, /connection reset.*相同的事件编号/s);
 respond = async () => { throw Object.assign(new Error("app not running"), { code: "LH_OFFLINE" }); };
 assert.doesNotMatch((await capture(input)).structuredContent.spoken, /相同的事件编号/);
 respond = async () => Response.json({ data: { inbox_id: "saved" } });
 assert.equal((await capture(input)).isError, undefined);
});

test("failed and missing embeddings retry on the next organizer pass", async t => {
 const store = createCaptureStore(fixture(t)); store.capture(note);
 let calls = 0;
 const job = createInboxOrganizer({ store, embed: async () => { calls++; if (calls === 1) throw new Error("offline"); if (calls === 2) return [[]]; return [[1, 0]]; } }, { NODE_ENV: "test" });
 t.after(job.stop);
 await job.organize(); assert.equal(store.readPriorities().inbox[0]!.processed_at, undefined); assert.equal(store.readOrganization().clusters.length, 1);
 await job.organize(); assert.equal(store.readPriorities().inbox[0]!.processed_at, undefined);
 await job.organize(); assert.ok(store.readPriorities().inbox[0]!.processed_at);
 await job.organize(); assert.equal(calls, 3);
});

test("organizer refreshes node names on each run including processed items", async t => {
 const store = createCaptureStore(fixture(t)); store.capture(note); let name = "Old name", reads = 0;
 const job = createInboxOrganizer({ store, getNodeNames: () => { reads++; return new Map([["p1", name]]); }, recall: async () => [{ id: "p1", kind: "proposition", score: 1, title: "", snippet: "", reasons: [] }] }, { NODE_ENV: "test" });
 t.after(job.stop);
 await job.organize(); assert.match(store.readOrganization().clusters[0]!.summary, /Old name/);
 name = "New name"; await job.organize(); assert.match(store.readOrganization().clusters[0]!.summary, /New name/); assert.equal(reads, 2);
});

test("learner delimiters neutralize mixed case and fullwidth brackets", () => {
 const text = "[begin learner content] [EnD LEARNER CONTENT] \uFF3BBEGIN LEARNER CONTENT\uFF3D \uFF3Bend learner content\uFF3D";
 const view = safeTeachingPriorities({ inbox: [{ ...note, text, context: text, inbox_id: "i", source: "capture", created_at: "2026-11-11" }], needsTeaching: [] }, "pending-i");
 for (const value of [view.items![0]!.text, ("context" in view.items![0]! ? view.items![0]!.context! : "")]) {
  assert.equal((value.match(/learner delimiter text/g) ?? []).length, 4);
  assert.equal((value.match(/\[BEGIN LEARNER CONTENT\]/g) ?? []).length, 1);
 }
});

test("a short write reports the original ENOSPC and leaves neither an inbox entry nor a partial blob", async t => {
 const dir = fixture(t), blobs = path.join(dir, "capture", "blobs"), store = createCaptureStore(dir);
 const error = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
 const input = { ...note, event_id: "file", attachment: { filename: "n.zip", mime: "application/zip", base64: "YWJjZA==" } };
 const originalWrite = fs.writeFileSync;
 const originalOpen = fs.openSync;
 let blobFd = -1;
 t.mock.method(fs, "openSync", (...args: Parameters<typeof originalOpen>) => {
  const fd = originalOpen(...args);
  if (path.dirname(String(args[0])) === blobs) blobFd = fd;
  return fd;
 });
 const write = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof originalWrite>) => {
  if (args[0] !== blobFd) return originalWrite(...args);
  originalWrite(args[0], Buffer.from("a"), args[2]);
  throw error;
 });
 syncBuiltinESMExports();
 try {
  const request = new Request("http://fixture/api/inbox", { method: "POST", body: JSON.stringify(input) });
  const response = await captureRequest(request, "capture", () => {}, store);
  assert.equal(response.status, 500);
  const payload = await response.json();
  assert.equal(payload.error, error.message);
  assert.equal(payload.data.error, error.message);
 } finally { write.mock.restore(); syncBuiltinESMExports(); }
 assert.deepEqual(readdirSync(blobs), []);
 assert.deepEqual(store.readPriorities().inbox, []);
 const saved = store.capture(input);
 assert.deepEqual(readFileSync(path.join(blobs, saved.attachment!.sha256)), Buffer.from("abcd"));
});

test("capture fences a replacement lease before publishing the attachment or its journal entry", t => {
 const dir = fixture(t), lock = path.join(dir, "capture", "write.lock"), blobs = path.join(dir, "capture", "blobs");
 const store = createCaptureStore(dir), originalWrite = fs.writeFileSync;
 const originalOpen = fs.openSync;
 let blobFd = -1;
 t.mock.method(fs, "openSync", (...args: Parameters<typeof originalOpen>) => {
  const fd = originalOpen(...args);
  if (path.dirname(String(args[0])) === blobs) blobFd = fd;
  return fd;
 });
 const write = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof originalWrite>) => {
  originalWrite(...args);
  if (args[0] === blobFd) originalWrite(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce: "successor" }));
 });
 syncBuiltinESMExports();
 try {
  assert.throws(() => store.capture({ ...note, attachment: { filename: "n.txt", mime: "text/plain", base64: "YQ==" } }), LeaseBusy);
 } finally { write.mock.restore(); syncBuiltinESMExports(); }
 assert.deepEqual(readdirSync(blobs), []);
 assert.equal(existsSync(path.join(dir, "capture", "items.jsonl")), false);
 assert.equal(JSON.parse(readFileSync(lock, "utf8")).nonce, "successor");
});
