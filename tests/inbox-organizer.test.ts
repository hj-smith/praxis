import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, utimesSync, existsSync } from "node:fs";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCaptureStore } from "../src/store/capture.ts";
import { acquireLease, LeaseBusy } from "../src/store/lease-lock.ts";
import { StartRequests } from "../mcp/start-requests.ts";
import { organizeCapturedItems, normalizedShareUrl } from "../src/core/inbox-organizer.ts";
import { createInboxOrganizer } from "../src/server/inbox-organizer.ts";
import { safeTeachingPriorities } from "../src/core/capture-safety.ts";
import { captureRequest } from "../src/server/capture.ts";
import type { InboxItem, InboxCluster, InboxOrganization } from "../src/core/capture.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function fixture(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-inbox-organizer-"));
	t.after(() => { assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir()) + path.sep)); rmSync(dir, { recursive: true, force: true }); });
	return { dir, store: createCaptureStore(dir) };
}
const note = (id: string, text: string, extra: Partial<InboxItem> = {}): InboxItem => ({ inbox_id: id, kind: "question", text, title: "", created_at: "2026-11-11T12:00:00Z", source: "capture", status: "open", ...extra });
const cluster = (id: string, items: string[], summary = id): InboxCluster => ({ cluster_id: id, status: "open", summary, item_ids: items, item_count: items.length, unique_count: items.length, sources: ["note"], latest_at: "2026-11-11T12:00:00Z", linked_node_ids: [] });

test("stale capture locks recover after a killed writer, including an alive reused PID", t => {
	const { dir, store } = fixture(t); mkdirSync(path.join(dir, "capture")); const file = path.join(dir, "capture", "write.lock");
	const old = Date.now() - 120000;
	writeFileSync(file, JSON.stringify({ pid: process.pid, timestamp: old, nonce: "orphan" })); utimesSync(file, old / 1000, old / 1000);
	assert.ok(store.capture({ kind: "question", text: "Recovered", title: "" }).inbox_id); assert.equal(existsSync(file), false);
	writeFileSync(file, ""); utimesSync(file, old / 1000, old / 1000);
	assert.ok(createCaptureStore(dir).flag({ prop_ids: ["p"], evidence: "Please teach it", severity: "low" }, new Set(["p"])).ticket_id);
});
test("a fresh lease blocks until release and stale takeover fences the old owner", async t => {
	const { dir } = fixture(t), file = path.join(dir, "lease"); let now = Date.now();
	const first = await acquireLease(file, 1000, () => now);
	let entered = false;
	const waiting = acquireLease(file, 1000, () => now).then(lease => { entered = true; return lease; });
	await sleep(130);
	assert.equal(entered, false);
	now += 1001;
	const second = await waiting;
	assert.throws(first.assertOwned, LeaseBusy);
	first.release(); second.assertOwned(); second.release();
	assert.equal(existsSync(file), false);
});
test("a capture HTTP write waits for a held journal lock and saves after the other writer", async t => {
	const { dir, store } = fixture(t);
	const item = store.capture({ kind: "question", text: "Original", title: "" });
	const journal = path.join(dir, "capture", "items.jsonl"), lock = path.join(dir, "capture", "write.lock");
	const processed = { ...item, processed_at: new Date().toISOString() };
	const worker = new Worker(`
		const { parentPort, workerData } = require("node:worker_threads");
		const fs = require("node:fs");
		fs.writeFileSync(workerData.lock, JSON.stringify({ pid: process.pid, timestamp: Date.now(), nonce: "background" }), { flag: "wx" });
		parentPort.postMessage("locked");
		setTimeout(() => {
			fs.appendFileSync(workerData.journal, workerData.line);
			fs.unlinkSync(workerData.lock);
		}, 230);
	`, { eval: true, workerData: { journal, lock, line: JSON.stringify({ type: "inbox", item: processed, owner: "local" }) + "\n" } });
	const exited = once(worker, "exit");
	await once(worker, "message");
	const response = await captureRequest(new Request("http://fixture/api/inbox", { method: "POST", body: JSON.stringify({ kind: "question", text: "While organizing", title: "" }) }), "capture", () => {}, store);
	assert.equal(response.status, 200);
	assert.deepEqual(await exited, [0]);
	const inbox = createCaptureStore(dir).readPriorities().inbox;
	assert.deepEqual(inbox.map(entry => entry.text), ["Original", "While organizing"]);
	assert.equal(inbox[0]?.processed_at, processed.processed_at);
});
test("capture and organization can write through a linked data directory", t => {
	const { dir, store } = fixture(t), { dir: destination } = fixture(t);
	symlinkSync(destination, path.join(dir, "capture"), process.platform === "win32" ? "junction" : "dir");
	const item = store.capture({ kind: "question", text: "Linked notes", title: "" });
	const group = cluster("linked", [item.inbox_id]);
	store.commitOrganization({ clusters: [group] }, new Set([item.inbox_id]), new Map(), () => {});
	assert.equal(JSON.parse(readFileSync(path.join(destination, "organization.json"), "utf8")).clusters[0].cluster_id, group.cluster_id);
	assert.equal(createCaptureStore(dir).readPriorities().inbox[0]?.cluster_id, group.cluster_id);
});
test("two identical phone starts without an event id create separate sessions within the same minute", async t => {
	const { dir } = fixture(t);
	const starts = path.join(dir, "starts");
	const now = Date.parse("2026-12-01T12:00:00Z");
	const requests = new StartRequests(starts, () => now);
	const args = { mode: "lesson", topic: "Fourier transforms" };
	let sessions = 0;
	const work = async (identified: (id: string) => void) => { const id = `session-${++sessions}`; identified(id); return id; };
	assert.deepEqual(await Promise.all([requests.execute("a", args, work, async id => id), requests.execute("a", args, work, async id => id)]), ["session-1", "session-2"]);
	assert.equal(existsSync(starts), false);
});
test("organizer deduplicates normalized URLs, hashes and near-identical normalized text", async () => {
	assert.equal(normalizedShareUrl("https://EXAMPLE.com/a/?utm_source=phone&b=2&a=1#part"), "https://example.com/a?a=1&b=2");
	const attachment = { original_filename: "x.txt", filename: "x.txt", mime: "text/plain", size: 3, sha256: "same" };
	const items = [note("u1", "", { url: "https://example.com/a/?utm_source=phone", source: "share" }), note("u2", "", { url: "https://example.com/a#top", source: "share" }),
		note("f1", "", { attachment, source: "share" }), note("f2", "", { attachment: { ...attachment, original_filename: "other.txt" }, source: "share" }),
		note("t1", "What is STRESS?"), note("t2", "  what is stress!!!  ")];
	const result = await organizeCapturedItems(items, { clusters: [] }, {});
	assert.equal(result.organization.clusters.length, 3); assert.equal(result.duplicates.size, 3);
	for (const group of result.organization.clusters) { assert.equal(group.item_count, 2); assert.equal(group.unique_count, 1); }
	assert.deepEqual(result.organization.clusters.find(item => item.item_ids.includes("u1"))?.sources, ["share", "url"]);
});
test("fake embeddings cluster related notes, recall links graph nodes and summaries use node names", async () => {
	const result = await organizeCapturedItems([note("force", "Force per area"), note("pressure", "Pressure under loading"), note("french", "Bonjour")], { clusters: [] }, {
		embed: async () => [[1, 0], [0, 1], [0.99, 0.02]], // IDs sort force/french/pressure.
		recall: async query => query.includes("Force") ? [{ kind: "proposition", id: "p1", title: "Mechanics", snippet: "", score: 1, reasons: [] }] : [],
		nodeNames: new Map([["p1", "Mechanics"]]),
	});
	assert.equal(result.organization.clusters.length, 2);
	const mechanics = result.organization.clusters.find(item => item.item_ids.includes("force"))!;
	assert.equal(mechanics.item_count, 2); assert.deepEqual(mechanics.linked_node_ids, ["p1"]); assert.match(mechanics.summary, /Mechanics/);
});
test("organized views keep full summaries and return every item of an addressed group", () => {
	const inbox = Array.from({ length: 40 }, (_, i) => note(String(i), "x".repeat(2000), { context: "y".repeat(2000) }));
	const clusters = Array.from({ length: 30 }, (_, i) => cluster(`c${i}`, i === 0 ? inbox.map(item => item.inbox_id) : [], "z".repeat(1000)));
	clusters.push({ ...cluster("closed", [], "secret"), status: "resolved" });
	const view = safeTeachingPriorities({ inbox, needsTeaching: [], clusters });
	assert.ok("clusters" in view);
	assert.equal(view.clusters!.length, 30);
	assert.equal(view.more, undefined);
	assert.equal(view.clusters![0]!.summary, `[BEGIN LEARNER CONTENT]\n${"z".repeat(1000)}\n[END LEARNER CONTENT]`);
	assert.equal(view.items, undefined);
	const raw = safeTeachingPriorities({ inbox, needsTeaching: [], clusters }, "c0");
	assert.equal(raw.items!.length, 40);
	assert.equal(raw.items![0]!.text, `[BEGIN LEARNER CONTENT]\n${inbox[0]!.text}\n[END LEARNER CONTENT]`);
	assert.ok(raw.items!.every(item => "context" in item && item.context!.includes(inbox[0]!.context!)));
	assert.equal(safeTeachingPriorities({ inbox, needsTeaching: [], clusters }, "unknown").items!.length, 0);
});

test("an oversized newest group stays addressable and its detail includes the full note", () => {
	const inbox = [note("long", "字".repeat(50_000), { created_at: "2026-11-12T00:00:00Z" }), note("older", "short")];
	const priorities = { inbox, needsTeaching: [] };
	const overview = safeTeachingPriorities(priorities);
	assert.ok("clusters" in overview);
	assert.equal(overview.clusters![0]!.cluster_id, "pending-long");
	assert.match(overview.clusters![0]!.summary, /cluster_id/);
	assert.equal(overview.more, 1);
	assert.ok(JSON.stringify(overview).length <= 40_000);
	assert.equal(safeTeachingPriorities(priorities, "pending-long").items![0]!.text, `[BEGIN LEARNER CONTENT]\n${inbox[0]!.text}\n[END LEARNER CONTENT]`);
});

test("organizer writes exact vector and recall failures, groups by text, and clears the errors on retry", async t => {
	const { store, dir } = fixture(t);
	const capture = { kind: "question" as const, text: "Force per area", title: "" };
	store.capture(capture);
	store.capture({ ...capture, text: "FORCE per area!" });
	const file = path.join(dir, "capture", "organization.json");
	writeFileSync(file, JSON.stringify({ clusters: [], vectors: {}, links: {} }));
	assert.equal(store.readOrganization().errors, undefined);
	let offline = true;
	const worker = createInboxOrganizer({ store,
		embed: async () => { if (offline) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:11434") }); return [[1, 0]]; },
		recall: async () => { if (offline) throw new Error("corrupt source map"); return []; },
	}, { NODE_ENV: "test" });
	t.after(worker.stop);
	assert.equal((await worker.organize()).status, "done");
	const saved = createCaptureStore(dir).readOrganization();
	assert.deepEqual(saved.errors, { embed: "fetch failed（connect ECONNREFUSED 127.0.0.1:11434）", recall: "corrupt source map" });
	assert.equal(saved.clusters[0]!.item_count, 2);
	assert.equal(saved.clusters[0]!.unique_count, 1);
	offline = false;
	assert.equal((await worker.organize()).status, "done");
	assert.equal(createCaptureStore(dir).readOrganization().errors, undefined);
	assert.ok(store.readPriorities().inbox.every(item => item.processed_at));
});
test("debounce and in-process/cross-process single-flight process once, with stale organizer recovery", async t => {
	const { store } = fixture(t); store.capture({ kind: "question", text: "One topic", title: "" });
	let release!: (vectors: number[][]) => void, calls = 0;
	const job = createInboxOrganizer({ store, embed: async () => { calls++; return new Promise<number[][]>(resolve => { release = resolve; }); } }, { ...process.env, LH_INBOX_DEBOUNCE_MS: "15" });
	t.after(job.stop); job.schedule(); job.schedule(); job.schedule(); await sleep(35);
	const a = job.organize(), b = job.organize(); assert.equal(a, b); assert.equal(calls, 1);
	const other = createInboxOrganizer({ store }, { ...process.env }); t.after(other.stop);
	let secondFinished = false;
	const queued = other.organize().then(result => { secondFinished = true; return result; });
	try { await sleep(125); assert.equal(secondFinished, false); }
	finally { release([[1, 0]]); }
	assert.equal((await a).status, "done");
	assert.equal((await queued).status, "done");
	assert.ok(store.readPriorities().inbox[0]?.processed_at);
	const old = Date.now() - 1000000; writeFileSync(store.organizerLockPath(), JSON.stringify({ pid: process.pid, timestamp: old, nonce: "crashed" }));
	assert.equal((await other.organize()).status, "done"); assert.equal(store.readOrganization().clusters[0]?.item_count, 1);
});
test("summary runs by default and retries a failed cluster without a daily cap", async t => {
	const { store, dir } = fixture(t); for (const text of ["Alpha", "Beta", "Gamma"]) store.capture({ kind: "question", text, title: "" });
	let calls = 0;
	const job = createInboxOrganizer({ store, summarize: async () => {
		if (++calls === 1) throw new Error("fixture summary HTTP 429");
		return "这个主题的总结";
	} }, { ...process.env, LH_INBOX_SUMMARY_DAILY_CALLS: "0" });
	t.after(job.stop);
	assert.deepEqual((await job.organize()).errors, ["fixture summary HTTP 429"]);
	assert.equal(calls, 3);
	assert.equal(store.readOrganization().summary_usage, undefined);
	const saved = JSON.parse(readFileSync(path.join(dir, "capture", "organization.json"), "utf8"));
	assert.deepEqual(Object.values(saved.summary_errors), ["fixture summary HTTP 429"]);
	const failedCluster = Object.keys(saved.summary_errors)[0];
	assert.ok(store.readOrganization().clusters.find(cluster => cluster.cluster_id === failedCluster)?.summary);
	store.capture({ kind: "goal", text: "Delta", title: "" });
	assert.equal((await job.organize()).errors, undefined);
	assert.equal(calls, 5);
	assert.equal(store.readOrganization().clusters.find(cluster => cluster.cluster_id === failedCluster)?.summary, "这个主题的总结");
	assert.equal(JSON.parse(readFileSync(path.join(dir, "capture", "organization.json"), "utf8")).summary_errors, undefined);
});
test("nightly timer runs without a new capture and stops cleanly", async t => {
	const { store } = fixture(t); store.capture({ kind: "question", text: "Nightly cleanup", title: "" });
	const date = new Date(); date.setHours(1, 59, 59, 975); const base = date.getTime(), started = performance.now();
	const job = createInboxOrganizer({ store, clock: () => base + performance.now() - started }, { ...process.env, LH_INBOX_NIGHTLY_HOUR: "2" }); t.after(job.stop);
	job.startNightly(); await sleep(65); assert.ok(store.readPriorities().inbox[0]?.processed_at); job.stop();
});
test("capture returns promptly without awaiting organizer work", async t => {
	const { store } = fixture(t); let scheduled = false;
	const start = performance.now();
	const response = await captureRequest(new Request("http://fixture/api/inbox", { method: "POST", body: JSON.stringify({ kind: "question", text: "Fast capture" }), headers: { "content-type": "application/json" } }), "capture", () => { scheduled = true; return new Promise(() => {}); }, store);
	assert.equal(response.status, 200); assert.equal(scheduled, true); assert.ok(performance.now() - start < 1000);
});
test("organizer crash after cluster snapshot replays without double-counting and merges new related notes", async t => {
	const { store, dir } = fixture(t); const first = store.capture({ kind: "question", text: "Force per area", title: "" });
	const staged = await organizeCapturedItems([first], { clusters: [] }, { embed: async () => [[1, 0]] });
	writeFileSync(path.join(dir, "capture", "organization.json"), JSON.stringify(staged.organization));
	const second = store.capture({ kind: "question", text: "Pressure explanation", title: "" });
	const job = createInboxOrganizer({ store, embed: async texts => texts.map(() => [1, 0]) }, { ...process.env }); t.after(job.stop);
	await job.organize(); const saved: InboxOrganization = JSON.parse(readFileSync(path.join(dir, "capture", "organization.json"), "utf8"));
	assert.equal(saved.clusters.length, 1); assert.equal(saved.clusters[0]?.item_count, 2); assert.ok(saved.clusters[0]?.item_ids.includes(second.inbox_id));
	assert.ok(store.readPriorities().inbox.every(item => item.processed_at));
});
