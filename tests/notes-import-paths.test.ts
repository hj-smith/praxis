import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-import-paths-"));
process.env.LH_DATA_DIR = root; process.env.LH_AUTH_FILE = path.join(root, "auth.json"); fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { POST } = await import("../app/api/graph/import/route.ts");
const { extraction, stores } = await import("../src/server/index.ts");
const original = extraction.importNotes;
after(() => { extraction.importNotes = original; });
function request(names: string[], paths?: unknown[], texts?: string[]) {
	const form = new FormData();
	for (const [i, name] of names.entries()) form.append("files", new File([texts?.[i] ?? "notes"], name));
	for (const p of paths ?? []) form.append("paths", typeof p === "string" ? p : new Blob(["not a path"]));
	return new Request("http://localhost/api/graph/import", { method: "POST", body: form });
}

it("two different contents can have the same basename in separate folders", async () => {
	const called: string[] = [];
	extraction.importNotes = async ({ filePath, contentFp, registerSource }) => {
		called.push(filePath);
		assert.ok(contentFp && registerSource);
		registerSource(`src_${contentFp.slice(0, 12)}`);
		return { nodes: 0, chains: 0 };
	};
	const paths = ["Course/Week 1/same.md", "Course/Week 2/same.md"];
	const response = await POST(request(["same.md", "same.md"], paths, ["Week one", "Week two"])); assert.equal(response.status, 200);
	assert.deepEqual(called, paths);
	const { results } = await response.json();
	assert.deepEqual(results.map((r: { filePath: string }) => r.filePath).sort(), [...paths].sort());
	assert.deepEqual(stores.sourceOrganizationStore.read().folders.map((f) => f.importPath), ["Course", "Course/Week 1", "Course/Week 2"]);
	assert.equal(Object.keys(stores.sourceOrganizationStore.read().placements).length, 2);
});

it("Chromium full relative multipart filenames and ordinary basename requests both remain valid", async () => {
	const called: string[] = [];
	extraction.importNotes = async ({ filePath }) => { called.push(filePath); return { nodes: 0, chains: 0 }; };
	assert.equal((await POST(request(["Folder/Sub/notes.txt"], ["Folder/Sub/notes.txt"]))).status, 200);
	assert.equal((await POST(request(["loose.md"]))).status, 200);
	assert.deepEqual(called, ["Folder/Sub/notes.txt", "loose.md"]);
});

it("bad paths and unsupported types fail individually alongside a 30 MiB import", async () => {
	const called: string[] = [];
	extraction.importNotes = async ({ filePath, text }) => { called.push(filePath); assert.equal(text.length, 30 * 1024 * 1024); return { nodes: 0, chains: 0 }; };
	const form = new FormData();
	form.append("files", new File([new Uint8Array(30 * 1024 * 1024).fill(0x61)], "large.txt"));
	form.append("files", new File(["bad path"], "notes.md"));
	form.append("files", new File(["no parser"], "notes.xyz"));
	for (const p of ["Vault/large.txt", "Vault/wrong.md", "Vault/notes.xyz"]) form.append("paths", p);
	const response = await POST(new Request("http://localhost/api/graph/import", { method: "POST", body: form }));
	assert.equal(response.status, 200);
	const { results } = await response.json();
	assert.deepEqual(called, ["Vault/large.txt"]);
	assert.deepEqual(results.map((r: { requestIndex: number; ok: boolean; error?: string }) => [r.requestIndex, r.ok, r.error]).sort(), [
		[0, true, undefined], [1, false, "Invalid or mismatched relative path."], [2, false, "No parser is available for this file type."],
	]);
});

it("a missing or non-text path fails its file while names with special characters or long paths import", async () => {
	const called: string[] = [];
	extraction.importNotes = async ({ filePath }) => { called.push(filePath); return { nodes: 0, chains: 0 }; };
	const valid = [`${"a".repeat(1200)}/special: name.md`, "Course/\u0001notes/plain.md"];
	const response = await POST(request(["special: name.md", "plain.md", "blob.md", "missing.md"], [...valid, 42]));
	assert.equal(response.status, 200);
	assert.deepEqual(called.sort(), [...valid].sort());
	const { results } = await response.json();
	assert.deepEqual(results.filter((r: { ok: boolean }) => !r.ok).map((r: { filePath: string }) => r.filePath).sort(), ["blob.md", "missing.md"]);
});
