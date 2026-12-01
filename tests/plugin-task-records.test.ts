import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginTaskRecord } from "../src/core/plugin-workers.ts";
import { createPluginTaskRecordStore, readPluginTaskRecord, recoverPluginTaskRecords } from "../src/store/plugin-task-records.ts";
import { dataPath } from "../src/store/data-path.ts";
function fixture(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "lh-task-records-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}
function record(extra: Partial<PluginTaskRecord> = {}): PluginTaskRecord {
	return { version: 1, id: "task_one", definitionId: "worker", requestId: "request_one", input: { source: "trusted" }, prompt: "Explicit instructions", model: { provider: "fixture", id: "offline" }, purpose: "background", maxTurns: 3,
		createdAt: "2026-10-31T00:00:00.000Z", updatedAt: "2026-10-31T00:00:00.000Z", status: "queued", turns: 0, messages: [{ role: "user", content: "Explicit instructions", timestamp: 1 }], ...extra };
}
const success = (result: unknown = false) => record({ status: "succeeded", result, completedAt: "2026-10-31T00:01:00.000Z" });

test("store is lazy on missing reads and atomically round-trips independent native records", t => {
	const root = fixture(t); const directory = join(root, "data", "tasks"); const store = createPluginTaskRecordStore(directory);
	assert.equal(store.get("missing"), null); assert.deepEqual(store.list(), []); assert(!existsSync(join(root, "data")));
	const value = success({ final: 0 }); store.save(value);
	assert.deepEqual(store.get(value.id), value); assert.deepEqual(store.list(), [value]);
	assert.deepEqual(readdirSync(directory), ["task_one.json"]);
	if (process.platform !== "win32") assert.equal(statSync(join(directory, "task_one.json")).mode & 0o777, 0o600);
	(store.get(value.id)!.result as { final: number }).final = 999;
	assert.deepEqual(store.get(value.id)?.result, { final: 0 });
	assert(!existsSync(join(root, "chats")));
});

test("unbounded tasks round-trip while legacy caps and max_turns outcomes remain unchanged", t => {
	const directory = fixture(t); const store = createPluginTaskRecordStore(directory);
	const unbounded = record(); delete unbounded.maxTurns;
	store.save(unbounded);
	assert.deepEqual(store.get(unbounded.id), unbounded);
	assert.equal(Object.hasOwn(store.get(unbounded.id)!, "maxTurns"), false);
	const legacy = record({ id: "legacy", status: "failed", completedAt: "2026-10-31T00:01:00.000Z", turns: 3,
		error: { code: "max_turns", message: "Worker exhausted maxTurns without an accepted result" } });
	store.save(legacy);
	const file = join(directory, "legacy.json"), before = readFileSync(file, "utf8");
	assert.deepEqual(store.get(legacy.id), legacy);
	assert.equal(store.list().length, 2);
	assert.equal(readFileSync(file, "utf8"), before);
});

test("serializes task data once and reports values JSON would lose", t => {
	const store = createPluginTaskRecordStore(fixture(t));
	for (const value of [false, 0, "", null]) { store.save(success(value)); assert.equal(store.get("task_one")?.result, value); }
	store.save({ ...success(), result: undefined }); assert.equal(store.get("task_one")?.result, null);
	store.save(record({ input: { item: undefined, kept: 1 } })); assert.deepEqual(store.get("task_one")?.input, { kept: 1 });
	store.save(success(null));
	for (const [value, reason] of [[Infinity, /Infinity.*result/], [NaN, /NaN.*result/], [() => {}, /function.*result/], [BigInt(3), /BigInt/], [new Map([["x", 1]]), /Map or Set.*result/]] as const) {
		assert.throws(() => store.save({ ...success(), result: value }), reason);
		assert.equal(store.get("task_one")?.result, null);
	}
	let reads = 0;
	store.save(success(new class { get value() { reads++; return 1; } toJSON() { return { value: this.value }; } }));
	assert.equal(reads, 1);
	assert.deepEqual(store.get("task_one")?.result, { value: 1 });
});

test("newer task records open, list and retain their stamp and extra fields on update", t => {
	const directory = fixture(t);
	const file = join(directory, "task_one.json");
	const stored = { ...record(), version: 2, future: { flags: [false, 0] } };
	writeFileSync(file, JSON.stringify(stored));
	const store = createPluginTaskRecordStore(directory);
	assert.deepEqual(store.list(), [stored]);
	const loaded = store.get(stored.id)!;
	store.save({ ...loaded, status: "running", turns: 1 });
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ...stored, status: "running", turns: 1 });
});

test("corrupt JSON, invalid versions and malformed known fields never disappear from get/list", t => {
	const directory = fixture(t); const store = createPluginTaskRecordStore(directory); const file = join(directory, "task_one.json");
	for (const value of ["{", JSON.stringify({ ...record(), version: "2" }), JSON.stringify(record({ id: "different" })), JSON.stringify(record({ purpose: "other" } as never)), ...[0, -1, 1.5, null, "3", Number.MAX_SAFE_INTEGER + 1].map(maxTurns => JSON.stringify({ ...record(), maxTurns })), JSON.stringify(record({ messages: [] })), JSON.stringify(record({ status: "succeeded" })), JSON.stringify(record({ status: "failed", error: { code: "bogus", message: "x" } } as never))]) {
		writeFileSync(file, value); assert.throws(() => store.get("task_one"), /Corrupt|unsupported/); assert.throws(() => store.list(), /Corrupt|unsupported/);
	}
	for (const id of ["../escape", "with.dot", "", "a".repeat(129)]) {
		assert.throws(() => store.get(id), /Invalid/); assert.throws(() => store.save(record({ id })), /Invalid/);
	}
});

test("legacy task records with extra inference options can be reopened and updated", t => {
	const directory = fixture(t);
	const options = { temperature: -1, foo: 1 };
	writeFileSync(join(directory, "task_one.json"), JSON.stringify({ ...record(), options }));
	const store = createPluginTaskRecordStore(directory);
	const saved = store.get("task_one")!;
	assert.deepEqual(saved.options, options);
	store.save({ ...saved, status: "running", turns: 1 });
	assert.deepEqual(createPluginTaskRecordStore(directory).list(), [{ ...saved, status: "running", turns: 1 }]);
});

test("record shape is checked on read, and serialization or rename failures preserve the previous file", t => {
	const directory = fixture(t); const store = createPluginTaskRecordStore(directory); store.save(record());
	const before = readFileSync(join(directory, "task_one.json"), "utf8");
	store.save(record({ id: "unchecked", turns: -1 }));
	assert.equal(JSON.parse(readFileSync(join(directory, "unchecked.json"), "utf8")).turns, -1);
	assert.throws(() => store.get("unchecked"), /Corrupt or unsupported/);
	assert.throws(() => store.save(record({ input: { item: () => 1 } })), /function.*item/);
	assert.equal(readFileSync(join(directory, "task_one.json"), "utf8"), before);
	mkdirSync(join(directory, "blocked.json"));
	assert.throws(() => store.save(record({ id: "blocked" })));
	assert(!readdirSync(directory).some(name => name.endsWith(".tmp")));
	assert.equal(readFileSync(join(directory, "task_one.json"), "utf8"), before);
});

test("paths stay inside the data directory before links are followed", t => {
	const base = fixture(t), root = join(base, "data");
	assert.throws(() => dataPath(root, "../../Windows/system.ini"), /outside the data directory/);
	assert.throws(() => dataPath(root, join(base, "outside.json")), /outside the data directory/);
	assert.equal(dataPath(root, "..drafts", "task.json"), join(root, "..drafts", "task.json"));
});
test("get and save follow task file links and still refuse directories in place of a task file", t => {
	const directory = fixture(t); const store = createPluginTaskRecordStore(directory);
	mkdirSync(join(directory, "folder.json")); assert.throws(() => store.get("folder"), /Unsafe/); assert.throws(() => store.list(), /Unsafe/);
	rmSync(join(directory, "folder.json"), { recursive: true });
	const target = join(fixture(t), "existing.json"), file = join(directory, "task_one.json");
	writeFileSync(target, JSON.stringify(record())); symlinkSync(target, file, "file");
	assert.deepEqual(store.get("task_one"), record());
	store.save(success(0));
	assert.ok(lstatSync(file).isSymbolicLink());
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), success(0));
	assert.deepEqual(store.list(), [success(0)]);
});

test("recovery reads disabled plugin canonical outcomes by task or acceptance id without activating or mutating", t => {
	const root = fixture(t); const directory = join(root, "fixture-plugin", "data", "tasks"); const store = createPluginTaskRecordStore(directory); store.save(success(0));
	writeFileSync(join(root, "fixture-plugin", "backend.cjs"), "throw new Error('must never activate');");
	const before = readFileSync(join(directory, "task_one.json"), "utf8");
	assert.deepEqual(readPluginTaskRecord(root, "fixture-plugin", "task_one"), success(0));
	assert.deepEqual(readPluginTaskRecord(root, "fixture-plugin", undefined, "request_one"), success(0));
	assert.deepEqual(readPluginTaskRecord(root, "fixture-plugin", "task_one", "request_one"), success(0));
	assert.throws(() => readPluginTaskRecord(root, "fixture-plugin", "task_one", "different"), /mismatch/);
	assert.equal(readPluginTaskRecord(root, "fixture-plugin", "missing"), null);
	assert.equal(readPluginTaskRecord(root, "fixture-plugin", undefined, "missing"), null);
	assert.equal(readFileSync(join(directory, "task_one.json"), "utf8"), before);
	store.save(record({ id: "duplicate" })); assert.throws(() => readPluginTaskRecord(root, "fixture-plugin", undefined, "request_one"), /Duplicate/);
});

test("opaque Unicode/punctuation request ids are lookup keys only, never paths", t => {
	const root = fixture(t); const directory = join(root, "fixture-plugin", "data", "tasks"); const requestId = '../学習:chunk:["1",2]';
	createPluginTaskRecordStore(directory).save({ ...success(), requestId });
	assert.equal(readPluginTaskRecord(root, "fixture-plugin", undefined, requestId)?.id, "task_one");
	assert.deepEqual(readdirSync(directory), ["task_one.json"]);
	assert(!existsSync(join(root, "学習:chunk:[\"1\",2]")));
});

test("recovery missing paths return null without mkdir; unsafe ids and corrupt records throw", t => {
	const root = fixture(t); const absent = join(root, "absent");
	assert.equal(readPluginTaskRecord(absent, "fixture-plugin", "task_one"), null); assert(!existsSync(absent));
	assert.equal(readPluginTaskRecord(root, "fixture-plugin", undefined, "request_one"), null); assert.deepEqual(readdirSync(root), []);
	for (const plugin of ["../escape", "MixedCase", "with.dot", ""]) assert.throws(() => readPluginTaskRecord(root, plugin, "task_one"), /plugin id/);
	assert.throws(() => readPluginTaskRecord(root, "fixture-plugin", "../escape"), /task id/);
	assert.throws(() => readPluginTaskRecord(root, "fixture-plugin", undefined, ""), /request id/);
	assert.throws(() => readPluginTaskRecord(root, "fixture-plugin"), /required/);
	const directory = join(root, "fixture-plugin", "data", "tasks"); mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, "task_one.json"), "broken");
	assert.throws(() => readPluginTaskRecord(root, "fixture-plugin", "task_one"), /Corrupt/);
	assert.throws(() => readPluginTaskRecord(root, "fixture-plugin", undefined, "request_one"), /Corrupt/);
});

test("bootstrap recovery includes disabled packages, interrupts all unfinished records, preserves successes and isolates errors", t => {
	const root = fixture(t);
	const good = join(root, "disabled-plugin", "data", "tasks"); const store = createPluginTaskRecordStore(good);
	store.save(record()); store.save(record({ id: "running", requestId: "running", status: "running" })); store.save({ ...success(0), id: "success", requestId: "success" });
	const successBefore = readFileSync(join(good, "success.json"), "utf8");
	const bad = join(root, "bad-plugin", "data", "tasks"); mkdirSync(bad, { recursive: true }); writeFileSync(join(bad, "broken.json"), "corrupt");
	const absent = join(root, "empty-plugin"); mkdirSync(absent); writeFileSync(join(root, "plugins-state.json"), JSON.stringify({ enabled: { "disabled-plugin": false } }));
	const errors = recoverPluginTaskRecords(root);
	assert.deepEqual(Object.keys(errors), ["bad-plugin"]); assert.match(errors["bad-plugin"]!, /Corrupt/);
	assert.equal(store.get("task_one")?.status, "interrupted"); assert.equal(store.get("running")?.status, "interrupted");
	assert.equal(readPluginTaskRecord(root, "disabled-plugin", "task_one")?.error?.code, "interrupted");
	assert.equal(readFileSync(join(good, "success.json"), "utf8"), successBefore);
	assert.deepEqual(readdirSync(absent), []);
	const interruptedBefore = readFileSync(join(good, "task_one.json"), "utf8"); recoverPluginTaskRecords(root);
	assert.equal(readFileSync(join(good, "task_one.json"), "utf8"), interruptedBefore);
});

test("bootstrap accepts linked recovery roots and reports invalid plugin IDs", t => {
	const base = fixture(t); const missing = join(base, "missing"); assert.deepEqual(recoverPluginTaskRecords(missing), {}); assert(!existsSync(missing));
	const root = join(base, "root"), directory = join(root, "fixture-plugin", "data", "tasks");
	const store = createPluginTaskRecordStore(directory); store.save(record()); mkdirSync(join(root, "Invalid_ID"));
	const rootLink = join(base, "link"); symlinkSync(root, rootLink, process.platform === "win32" ? "junction" : "dir");
	assert.match(recoverPluginTaskRecords(rootLink).Invalid_ID!, /Invalid plugin id/);
	assert.equal(store.get("task_one")?.status, "interrupted");
});

test("core recovery uses only core-plugin-data, skips reserved community copies and includes disabled tasks", t => {
	const base = fixture(t), root = join(base, "plugins"), core = { directory: join(base, "core-plugin-data"), ids: ["official", "missing"] };
	const old = join(root, "official", "data", "tasks"); mkdirSync(old, { recursive: true }); writeFileSync(join(old, "broken.json"), "must not read legacy data");
	const coreStore = createPluginTaskRecordStore(join(core.directory, "official", "tasks")); coreStore.save(record());
	const community = createPluginTaskRecordStore(join(root, "other", "data", "tasks")); community.save(record());
	assert.deepEqual(recoverPluginTaskRecords(root, core), {});
	assert.equal(coreStore.get("task_one")?.status, "interrupted"); assert.equal(community.get("task_one")?.status, "interrupted");
	assert.equal(readPluginTaskRecord(root, "official", "task_one", undefined, core)?.status, "interrupted");
	assert.equal(readPluginTaskRecord(root, "official", undefined, "request_one", core)?.status, "interrupted");
	assert.equal(readPluginTaskRecord(root, "missing", "task_one", undefined, core), null);
	assert.equal(existsSync(join(core.directory, "missing")), false);
	assert.equal(readFileSync(join(old, "broken.json"), "utf8"), "must not read legacy data");
	const before = readFileSync(join(core.directory, "official", "tasks", "task_one.json"), "utf8");
	recoverPluginTaskRecords(root, core); assert.equal(readFileSync(join(core.directory, "official", "tasks", "task_one.json"), "utf8"), before);
});

test("recovery follows links at every root/plugin/data/tasks component and at the task file", t => {
	for (const component of ["root", "plugin", "data", "tasks", "file"]) {
		const base = fixture(t); const root = join(base, "plugins"); const directory = join(root, "fixture-plugin", "data", "tasks");
		createPluginTaskRecordStore(directory).save(success());
		const target = component === "root" ? root : component === "plugin" ? join(root, "fixture-plugin") : component === "data" ? join(root, "fixture-plugin", "data") : component === "tasks" ? directory : join(directory, "task_one.json");
		const moved = join(base, "moved"); renameSync(target, moved);
		symlinkSync(moved, target, component === "file" ? "file" : process.platform === "win32" ? "junction" : "dir");
		assert.deepEqual(readPluginTaskRecord(root, "fixture-plugin", "task_one"), success());
	}
});
