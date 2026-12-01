/**
 * SCHEMA STAMPS: chats use lazy v2 for side-conversation semantics, with
 * unstamped/v1 records readable. The graph family remains v1
 * (schema-versioning wave, owner 2026-10-10) (data/graph/format.json sidecar — ledgers, sources,
 * render-settings; positions deliberately unversioned, rebuildable).
 * Newer stamps and unknown fields survive a read and subsequent write.
 *
 * Runs under an isolated LH_DATA_DIR (the chat-birth-stamp discipline:
 * the seam is set before any config-loading import, so every app-module
 * import is dynamic).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { CompanionLedgerEntry } from "../src/core/companion-review.ts";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-stamps-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { readRenderSettings, writeRenderSettings } = await import("../src/store/render-settings.ts");
const { GRAPH_FORMAT_FILE, RENDER_SETTINGS_FILE, LEDGER_FILES } = await import("../config.ts");
const { createMissionStore } = await import("../src/store/missions.ts");
const { CompanionReviewStore } = await import("../src/store/companion-review.ts");
const { createPluginAgentRecordStore } = await import("../src/store/plugin-agent-records.ts");

test.after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

// ── chats: lazy stamp at the write choke point ──────────────────────────────

test("chats: createChat stamps version 2 on disk", () => {
	const r = chatStore.createChat("stamp test");
	assert.equal(r.version, 2, "the in-memory twin is stamped");
	const onDisk = JSON.parse(fs.readFileSync(path.join(TMP_DATA, "chats", `${r.id}.json`), "utf8"));
	assert.equal(onDisk.version, 2, "the record carries the stamp");
});

test("chats: an UNSTAMPED legacy record reads fine (absence = v1) and is stamped by its next write", () => {
	const id = "chat_legacy000_stamp0";
	fs.mkdirSync(path.join(TMP_DATA, "chats"), { recursive: true });
	fs.writeFileSync(
		path.join(TMP_DATA, "chats", `${id}.json`),
		JSON.stringify({ id, title: "legacy", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] }),
		"utf-8",
	);
	const r = chatStore.getChat(id);
	assert.ok(r, "unstamped record reads (lazy v1)");
	chatStore.saveMessages(id, []);
	const onDisk = JSON.parse(fs.readFileSync(path.join(TMP_DATA, "chats", `${id}.json`), "utf8"));
	assert.equal(onDisk.version, 2, "the write choke point upgraded the legacy stamp");
});

test("chats: a newer record opens and retains its stamp and additional fields after saving", () => {
	const id = "chat_future000_stamp0";
	const file = path.join(TMP_DATA, "chats", `${id}.json`);
	const futureField = { a: 1 };
	const original = { id, title: "from the future", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [], version: 99, futureField };
	const text = JSON.stringify(original);
	fs.writeFileSync(file, text, "utf-8");
	assert.deepEqual(chatStore.getChat(id), original);
	assert.ok(chatStore.listChats().some((s) => s.id === id));
	assert.equal(fs.readFileSync(file, "utf8"), text);
	const message = { id: "message_from_old_build", role: "user" as const, content: "Another message", timestamp: 1 };
	chatStore.saveMessages(id, [message]);
	const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(onDisk.version, 99);
	assert.deepEqual(onDisk.futureField, futureField);
	assert.deepEqual(onDisk.messages, [message]);
});

// ── the graph family: the lazy format.json sidecar ──────────────────────────

test("graph: reads never write — no sidecar appears from reading alone", () => {
	assert.ok(!fs.existsSync(GRAPH_FORMAT_FILE), "no sidecar before any write");
	assert.deepEqual(graphStore.readNodes(), [], "ledger reads fine without a sidecar");
	assert.equal(readRenderSettings(), null, "render-settings reads fine without a sidecar");
	assert.ok(!fs.existsSync(GRAPH_FORMAT_FILE), "reads did NOT create the sidecar (lazy = write-side only)");
});

test("graph: the first ledger append creates the sidecar at version 1", () => {
	graphStore.appendNode({
		id: "n_stamp0",
		name: "Stamps",
		statement: "The graph family carries one format sidecar.",
		aliases: [],
		createdAt: new Date().toISOString(),
		provenance: [],
	});
	assert.ok(fs.existsSync(GRAPH_FORMAT_FILE), "the first write stamped the family");
	assert.equal(JSON.parse(fs.readFileSync(GRAPH_FORMAT_FILE, "utf8")).version, 1);
	assert.equal(graphStore.readNodes().length, 1, "the ledger reads back with the sidecar present");
});

test("graph: reads and writes known data with a newer sidecar, preserving the stamp bytes", () => {
	const stamp = JSON.stringify({ version: 99, futureField: { feature: "new" } }) + "\n";
	fs.writeFileSync(GRAPH_FORMAT_FILE, stamp, "utf-8");
	assert.equal(graphStore.readNodes()[0]?.id, "n_stamp0");
	assert.deepEqual(graphStore.readSources(), []);
	assert.equal(readRenderSettings(), null);
	graphStore.appendNode({
		id: "n_added", name: "New node", statement: "Written by the older build.",
		aliases: [], createdAt: new Date().toISOString(), provenance: [],
	});
	const written = writeRenderSettings({ sizeUnits: "world", nodeSize: 3 });
	assert.equal(graphStore.readNodes().length, 2);
	assert.equal(written.nodeSize, 3);
	assert.equal(readRenderSettings()?.nodeSize, 3);
	assert.equal(fs.readFileSync(GRAPH_FORMAT_FILE, "utf8"), stamp);
});

test("render-settings: its write stamps the family sidecar too", () => {
	fs.rmSync(path.dirname(GRAPH_FORMAT_FILE), { recursive: true, force: true });
	assert.ok(!fs.existsSync(GRAPH_FORMAT_FILE));
	const written = writeRenderSettings({ sizeUnits: "world", nodeSize: 3 });
	assert.equal(written.nodeSize, 3);
	assert.equal(JSON.parse(fs.readFileSync(GRAPH_FORMAT_FILE, "utf8")).version, 1, "the render-settings write stamped the family");
});

test("graph render settings retain future keys while writing known values", () => {
	const future = { enabled: true, theme: ["accent"] };
	fs.writeFileSync(RENDER_SETTINGS_FILE, JSON.stringify({ sizeUnits: "world", nodeSize: 3, future, physics: { future }, regions: { future } }));
	assert.equal(readRenderSettings()?.nodeSize, 3);
	const written = writeRenderSettings({ sizeUnits: "world", nodeSize: 4 });
	const stored = JSON.parse(fs.readFileSync(RENDER_SETTINGS_FILE, "utf8"));
	assert.equal(stored.nodeSize, written.nodeSize);
	assert.deepEqual(stored.future, future);
	assert.deepEqual(stored.physics.future, future);
	assert.deepEqual(stored.regions.future, future);
});

test("graph source replacement retains unknown fields and uses the new known values", () => {
	const future = { title: "New metadata" };
	const source = { id: "src_stamp", filePath: "old.txt", importedAt: "fixture", contentFp: "legacy", future };
	graphStore.upsertSource(source);
	const replacement = { id: source.id, filePath: "new.txt", importedAt: "later" };
	graphStore.upsertSource(replacement);
	assert.deepEqual(graphStore.readSources().find((item) => item.id === source.id), { ...replacement, future });
});

test("graph epistemic rows retain unknown fields through normalization and ledger rewrite", () => {
	const future = { review: ["weighted"] };
	const direct = { nodeId: "node_one", status: "verified" as const, verifiedBy: "fixture", updatedAt: "fixture", conflictWith: ["c", "c"], future };
	const arena = { id: "arena-row", targetNodeId: "node_two", arenaSessionId: "a", verdict: "conditional" as const, refinedStatement: "Fixture", scopeConditions: [], rejectedFallacies: [], createdAt: "fixture", future };
	assert.ok(graphStore.appendEpistemic && graphStore.readEpistemic);
	graphStore.appendEpistemic(direct);
	graphStore.appendEpistemic(arena);
	graphStore.rewriteLedgers({ epistemic: graphStore.readEpistemic() });
	const rows = fs.readFileSync(LEDGER_FILES.epistemic, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(rows[0], { ...direct, conflictWith: ["c"] });
	assert.equal(rows[1]?.nodeId, "node_two");
	assert.equal(rows[1]?.status, "verified");
	assert.deepEqual(rows[1]?.future, future);
});

test("missions: list, update, trash and restore preserve a newer record and its additional fields", () => {
	const directory = path.join(TMP_DATA, "missions");
	fs.mkdirSync(directory, { recursive: true });
	const file = path.join(directory, "mission_future.json");
	const createdAt = "2026-11-30T00:00:00.000Z";
	const original = { id: "mission_future", version: 99, title: "Newer mission", objective: "Learn", deliverableType: "technical_memo", createdAt, updatedAt: createdAt, sourceIds: [], frontier: [], draftMarkdown: "# Original", future: { payload: [1, 2] } };
	fs.writeFileSync(file, JSON.stringify(original));
	const missions = createMissionStore(directory);
	const loaded = missions.getMission(original.id);
	assert.ok(loaded);
	assert.deepEqual(missions.listMissions(), [original]);
	missions.saveMission({ ...loaded, draftMarkdown: "# Updated" });
	assert.equal(missions.deleteMission(original.id), true);
	assert.equal(missions.restoreMission(original.id)?.version, 99);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...original, draftMarkdown: "# Updated" });
});

test("review: single, bulk and corrected events retain the newer ledger and its other fields", async () => {
	const directory = path.join(TMP_DATA, "review");
	fs.mkdirSync(directory, { recursive: true });
	const file = path.join(directory, "events.json");
	const entries = (id: string): CompanionLedgerEntry => ({
		event_id: id, source: "xueban", modality: "text", events: [],
		input: { event_id: id, queue_token: "queue", item_id: id, grade: "good", outcome: "solved", miss_class: null, rung: null, latency_s: 0, modality: "text", occurred_at: "2026-11-30T00:00:00.000Z" },
		result: { spoken: id, data: { next_due: "", routing: "recall" } },
	});
	const first = { ...entries("old"), futureItem: [1, 2] };
	const futureLedger = { sync: ["remote"] };
	const record = { version: 2, futureLedger, entries: [first] };
	fs.writeFileSync(file, JSON.stringify(record));
	const store = new CompanionReviewStore(directory);
	assert.deepEqual(store.entries(), [first]);
	const second = entries("single"), third = entries("bulk");
	await store.record(second.event_id, () => second);
	await store.recordMany(() => ({ added: [third], output: undefined }));
	await store.correct(second.event_id, (entry) => ({ ...entry, input: { ...entry.input, grade: "easy" } }));
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
		...record, entries: [first, { ...second, input: { ...second.input, grade: "easy" } }, third],
	});
});

test("plugin agent records retain newer stamps and unknown fields when updated", () => {
	const directory = path.join(TMP_DATA, "agents");
	const store = createPluginAgentRecordStore(directory);
	const original = { version: 2, id: "future_agent", definitionId: "agent", status: "idle", createdAt: "fixture", updatedAt: "fixture", messages: [], pending: [], acceptedInputs: [], future: { ids: [1] } };
	const file = path.join(directory, `${original.id}.json`);
	fs.writeFileSync(file, JSON.stringify(original));
	assert.deepEqual(store.list(), [original]);
	const loaded = store.get(original.id);
	assert.ok(loaded);
	store.save({ ...loaded, status: "interrupted" });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...original, status: "interrupted" });
});

// ── the fixtures stay the legacy pin: golden data reads unstamped ───────────

test("golden fixtures are deliberately the unstamped legacy shape (lazy v1 = current-valid)", () => {
	const here = import.meta.dirname;
	const teach = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "golden-data", "chats", "chat_mv27rrra_feff23b6.json"), "utf8"));
	assert.equal(teach.version, undefined, "fixture records pin the unstamped read path");
	assert.ok(!fs.existsSync(path.join(here, "fixtures", "golden-data", "graph", "format.json")), "no sidecar in the fixture graph dir");
});
