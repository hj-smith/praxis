import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createCaptureStore } from "../src/store/capture.ts";
import { positiveCaptureSetting } from "../src/core/capture-settings.ts";
import { StartRequests } from "../mcp/start-requests.ts";
import { CaptureByteBudget } from "../mcp/capture-budget.ts";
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

test("session raw extra fields and parsed retries share one charge and session", async t => {
 const starts = new StartRequests(path.join(fixture(t), "starts"));
 const args = { mode: "review", event_id: "retry" };
 let charges = 0, sessions = 0;
 await starts.charge("owner", { ...args, extra: "ignored" }, async () => { charges++; return 0; });
 assert.equal(await starts.execute("owner", args, async identified => { sessions++; identified("session"); return "session"; }, async id => id), "session");
 await starts.charge("owner", { ...args, extra: "different" }, async () => { charges++; return 0; });
 assert.equal(await starts.execute("owner", args, async () => { sessions++; return "wrong"; }, async id => id), "session");
 assert.equal(charges, 1); assert.equal(sessions, 1);
 assert.equal(starts.automaticEvent("owner", { mode: "review", extra: 1 }), starts.automaticEvent("owner", { mode: "review" }));
});

test("invalid capture environment overrides warn and use defaults", t => {
 const warning = t.mock.method(console, "warn");
 for (const value of ["", " ", "0", "-1", "bad", "1.5", "Infinity"]) {
  assert.equal(positiveCaptureSetting({ NODE_ENV: "test", LH_CAPTURE_DAILY_BYTES: value }, "LH_CAPTURE_DAILY_BYTES", 1024 ** 3), 1024 ** 3);
  const store = createCaptureStore(fixture(t), { NODE_ENV: "test", LH_CAPTURE_BLOB_MAX_BYTES: value, LH_CAPTURE_MIN_FREE_BYTES: value, LH_CAPTURE_LOCK_STALE_SECONDS: value, LH_CAPTURE_EVENT_TTL_DAYS: value, LH_CAPTURE_TICKET_TTL_DAYS: value, LH_CAPTURE_MAX_ACTIVE_TICKETS: value, LH_CAPTURE_MAX_TOKEN_TICKETS: value });
  assert.ok(store.capture(note).inbox_id);
 }
 assert.equal(warning.mock.callCount(), 35);
 assert.ok(warning.mock.calls.every(call => !String(call.arguments[0]).match(/LH_CAPTURE_(TICKET_TTL_DAYS|MAX_ACTIVE_TICKETS|MAX_TOKEN_TICKETS)/)));
 assert.equal(positiveCaptureSetting({ NODE_ENV: "test" }, "LH_CAPTURE_DAILY_BYTES", 12), 12);
 assert.equal(positiveCaptureSetting({ NODE_ENV: "test", LH_CAPTURE_DAILY_BYTES: "8" }, "LH_CAPTURE_DAILY_BYTES", 12), 8);
});

test("rejected attachments refund new reservations, successful replays keep theirs", async t => {
 const dir = fixture(t);
 type Handler = (input: unknown) => Promise<{ isError?: boolean }>;
 for (const status of [400, 413, 415, 507]) {
  const budget = new CaptureByteBudget(path.join(dir, String(status)), 4);
  const handlers = new Map<string, Handler>(); let responseStatus = status;
  const server = { registerTool(name: string, _config: unknown, handler: Handler) { handlers.set(name, handler); } } as unknown as McpServer;
  registerCaptureTools(server, { budget, request: async () => Response.json({ data: responseStatus === 200 ? { inbox_id: "saved" } : { code: "rejected" } }, { status: responseStatus }) });
  const input = { ...note, event_id: "attachment", attachment: { filename: "n.txt", mime: "text/plain", base64: "YWJjZA==" } };
  assert.equal((await handlers.get("capture")!(input)).isError, true);
  responseStatus = 200;
  assert.ok(!(await handlers.get("capture")!(input)).isError);
  responseStatus = status;
  assert.equal((await handlers.get("capture")!(input)).isError, true);
  assert.throws(() => budget.reserve("local", 1, "new"), { status: 429 });
  responseStatus = 200;
  assert.ok(!(await handlers.get("capture")!(input)).isError);
 }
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

test("capture fences a replacement lease immediately before blob and journal writes", t => {
 const dir = fixture(t), lock = path.join(dir, "capture", "write.lock");
 const store = createCaptureStore(dir, { NODE_ENV: "test", LH_CAPTURE_MIN_FREE_BYTES: "1" }, Date.now, () => {
  writeFileSync(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce: "successor" }));
  return 1024;
 });
 assert.throws(() => store.capture({ ...note, attachment: { filename: "n.txt", mime: "text/plain", base64: "YQ==" } }), LeaseBusy);
 assert.equal(readdirSync(path.join(dir, "capture", "blobs")).length, 0);
 assert.equal(existsSync(path.join(dir, "capture", "items.jsonl")), false);
 assert.equal(JSON.parse(readFileSync(lock, "utf8")).nonce, "successor");
});
