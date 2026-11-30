import assert from "node:assert/strict";
import { it } from "node:test";
import { createNotesImportQueue } from "../components/notes-import-queue.ts";
import { createT } from "../lib/i18n/translate.ts";
import type { NotesImportResult } from "../components/notes-import.tsx";
const tick = () => new Promise<void>((done) => setImmediate(done));
const file = (name: string, path?: string) => { const f = new File(["notes"], name); if (path) Object.defineProperty(f, "webkitRelativePath", { value: path }); return f; };
const success = (name: string): NotesImportResult => ({ requestIndex: 0, filePath: name, ok: true, outcome: "completed", stats: { nodes: 0 } });

it("one appendable queue stays three-wide across same-tick selections, refilling behind a slow first file", async () => {
	const calls: { file: File; resolve: (rows: NotesImportResult[]) => void; reject: (error: Error) => void }[] = [];
	const queue = createNotesImportQueue(async (files) => new Promise((resolve, reject) => { assert.equal(files.length, 1); calls.push({ file: files[0]!, resolve, reject }); }));
	queue.append([file("a.md"), file("b.md"), file("c.md"), file("d.md")]);
	queue.append([file("e.md"), file("f.md")]);
	assert.equal(calls.length, 3);
	calls[1]!.resolve([success("b.md")]); await tick();
	assert.equal(calls.length, 4); assert.equal(calls[3]!.file.name, "d.md");
	calls[2]!.reject(new Error("lost response")); await tick();
	assert.equal(calls.length, 5); assert.equal(calls[4]!.file.name, "e.md");
	calls[3]!.resolve([success("d.md")]); await tick();
	assert.equal(calls.length, 6);
	calls[4]!.resolve([success("e.md")]); calls[5]!.resolve([success("f.md")]); await tick();
	assert.equal(queue.getSnapshot().importing, true, "slow a still running");
	assert.equal(queue.getSnapshot().completion, 0);
	calls[0]!.resolve([success("a.md")]); await tick();
	assert.equal(queue.getSnapshot().importing, false); assert.equal(queue.getSnapshot().completion, 1);
	assert.deepEqual(queue.getSnapshot().errors, ["c.md: lost response"]);
	assert.equal(calls.length, 6, "no automatic retry");
});

it("errors/notices keep selection order across appends even when requests settle backwards", async () => {
	const pending: ((results: NotesImportResult[]) => void)[] = [];
	const queue = createNotesImportQueue(async () => new Promise((resolve) => pending.push(resolve)));
	queue.append([file("same.md", "A/same.md"), file("same.md", "B/same.md")]);
	queue.append([file("c.pdf", "B/c.pdf")]);
	pending[2]!([{ ...success("B/c.pdf"), notice: "Scanner caveat" }]);
	pending[1]!([{ requestIndex: 0, filePath: "B/same.md", ok: false, outcome: "partial", error: "second" }]);
	pending[0]!([{ requestIndex: 0, filePath: "A/same.md", ok: false, outcome: "failed", error: "first" }]);
	await tick();
	assert.deepEqual(queue.getSnapshot().errors, ["A/same.md: first", "B/same.md: second"]);
	assert.deepEqual(queue.getSnapshot().notices, ["B/c.pdf: Scanner caveat"]);
});

it("large files, unknown types and unusual paths all go to the server", async () => {
	const paths: string[] = [];
	const queue = createNotesImportQueue(async ([f]) => {
		const path = f!.webkitRelativePath;
		paths.push(path);
		return [f!.name.endsWith(".xyz") ? { ...success(path), ok: false, outcome: "failed", error: "No parser is available for this file type." } : success(path)];
	});
	const huge = file("big.md", "Course/big.md");
	Object.defineProperty(huge, "size", { value: 30 * 1024 * 1024 });
	queue.append([huge, file("a:b.md", "Course/a:b.md"), file("unknown.xyz", "Course/unknown.xyz"), file("mismatch.md", "Course/wrong.md")]);
	await tick();
	assert.deepEqual(paths, ["Course/big.md", "Course/a:b.md", "Course/unknown.xyz", "Course/wrong.md"]);
	assert.deepEqual(queue.getSnapshot().errors, ["Course/unknown.xyz: No parser is available for this file type."]);
});

it("folder import keeps dot-prefixed notes and the selected root, and lists each skipped dot folder once", async () => {
	const paths: string[] = [];
	const queue = createNotesImportQueue(async ([f]) => { const path = f!.webkitRelativePath; paths.push(path); return [success(path)]; });
	queue.append([
		file("config", ".vault/.git/config"), file("HEAD", ".vault/.git/refs/HEAD"),
		file("topic.md", ".vault/Course/Week/.private/Sub/topic.md"),
		file(".notes.md", ".vault/.notes.md"), file(".summary.txt", ".vault/Course/.summary.txt"),
	], createT("zh-CN"));
	await tick();
	assert.deepEqual(paths, [".vault/.notes.md", ".vault/Course/.summary.txt"]);
	assert.deepEqual(queue.getSnapshot().errors, []);
	assert.deepEqual(queue.getSnapshot().notices, ["跳过 2 个点号文件夹：.git, Course/Week/.private"]);
});

it("an all-skipped selection reports the folder, completes without uploads, and allows later work", async () => {
	const paths: string[] = [];
	const queue = createNotesImportQueue(async ([f]) => { paths.push(f!.name); return [success(f!.name)]; });
	let publications = 0;
	const unsubscribe = queue.subscribe(() => { publications++; });
	queue.append([file("config", "Vault/.git/config")], createT("zh-CN"));
	assert.equal(publications, 1);
	assert.deepEqual(queue.getSnapshot(), { importing: false, errors: [], notices: ["跳过 1 个点号文件夹：.git"], completion: 1 });
	await tick();
	assert.deepEqual(paths, []);
	assert.equal(publications, 1, "no asynchronous settlement for skipped files");
	queue.append([file("notes.md")]);
	await tick();
	assert.deepEqual(paths, ["notes.md"]);
	assert.deepEqual(queue.getSnapshot(), { importing: false, errors: [], notices: [], completion: 2 });
	unsubscribe();
});

it("an all-skipped append reports the folder without completing active work", async () => {
	let calls = 0;
	let resolve!: (rows: NotesImportResult[]) => void;
	const queue = createNotesImportQueue(() => { calls++; return new Promise((done) => { resolve = done; }); });
	queue.append([file("notes.md")]);
	queue.append([file("config", "Vault/.git/config")]);
	assert.equal(calls, 1);
	assert.deepEqual(queue.getSnapshot(), { importing: true, errors: [], notices: ["Skipped 1 dot-prefixed folder: .git"], completion: 0 });
	resolve([success("notes.md")]);
	await tick();
	assert.equal(calls, 1);
	assert.deepEqual(queue.getSnapshot(), { importing: false, errors: [], notices: ["Skipped 1 dot-prefixed folder: .git"], completion: 1 });
});

it("synchronous transport failures settle one wave once without reentrant pump recursion", async () => {
	let calls = 0;
	const queue = createNotesImportQueue(() => { calls++; throw new Error("transport failure"); });
	queue.append([file("a.md"), file("b.md"), file("c.md"), file("d.md")]);
	await tick();
	assert.equal(calls, 4); assert.equal(queue.getSnapshot().completion, 1); assert.equal(queue.getSnapshot().importing, false);
	assert.equal(queue.getSnapshot().errors.length, 4);
});
