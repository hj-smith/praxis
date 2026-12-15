import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { after, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-source-organization-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { GET, POST } = await import("../app/api/graph/sources/route.ts");
const { stores } = await import("../src/server/stores.ts");
const { sourceDirectory } = await import("../src/server/source-organization.ts");
const { SOURCE_ORGANIZATION_FILE } = await import("../config.ts");
const change = (action: unknown) => POST(new Request("http://localhost/api/graph/sources", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) }));
const sourceId = (filePath: string) => `src_${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;

it("GET is a non-writing read and inventories all sessions, imported records and missing provenance", async () => {
	const before = await GET(); assert.equal(before.status, 200);
	assert.deepEqual((await before.json()).sources, []);
	assert.equal(fs.existsSync(SOURCE_ORGANIZATION_FILE), false);
	const chat = stores.chatStore.createChat("Unextracted session");
	stores.graphStore.upsertSource({ id: sourceId("Root/empty.md"), filePath: "Root/empty.md", importedAt: "2026-10-30T00:00:00Z" });
	stores.graphStore.appendNode({ id: "n_orphan", name: "Orphan", statement: "A record is missing.", aliases: [], createdAt: "2026-10-30T00:00:00Z", provenance: [{ chatId: "gone", messageId: "m1" }] });
	const { sources } = await (await GET()).json();
	assert.equal(sources.find((s: { id: string }) => s.id === chat.id).label, "Unextracted session");
	assert.equal(sources.find((s: { id: string }) => s.id === chat.id).chatKind, "teach", "absent persisted kind still means teaching");
	assert.equal(sources.find((s: { kind: string }) => s.kind === "notes").label, "empty");
	assert.equal(sources.find((s: { id: string }) => s.id === "gone").kind, "missing");
});

it("renames a missing-kind source in its existing placement and reads the saved name back", async () => {
	const id = "gone";
	const created = await (await change({ action: "create-folder", name: "Historical", parentId: null })).json();
	assert.equal((await change({ action: "move", kind: "source", id, parentId: created.createdFolderId })).status, 200);
	assert.equal((await change({ action: "rename-source", id, name: "Archived notes" })).status, 200);
	const read = await (await GET()).json();
	assert.deepEqual(read.organization.placements[id], { folderId: created.createdFolderId, name: "Archived notes" });
	assert.deepEqual(read.sources.find((source: { id: string }) => source.id === id), { id, kind: "missing", label: "Archived notes", createdAt: null });
	assert.equal(stores.chatStore.getChat(id), null);
});

it("GET projects practice kind without removing or rewriting sessions, historical graph contributions or folder placements", async () => {
	const practice = stores.chatStore.createChat("Practice source", "practice");
	stores.graphStore.appendNode({ id: "n_practice", name: "Historical", statement: "Historical practice contribution.", aliases: [], createdAt: "2026-10-30", provenance: [{ chatId: practice.id, messageId: "m" }] });
	const created = await (await change({ action: "create-folder", name: "Practice folder", parentId: null })).json();
	assert.equal((await change({ action: "move", kind: "source", id: practice.id, parentId: created.createdFolderId })).status, 200);
	const bytes = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
		const file = path.join(entry.parentPath, entry.name); return [file, fs.readFileSync(file).toString("hex")];
	}));
	const before = bytes();
	const directory = await (await GET()).json();
	assert.deepEqual(directory.sources.find((s: { id: string }) => s.id === practice.id), { id: practice.id, kind: "chat", chatKind: "practice", label: practice.title, createdAt: practice.createdAt });
	assert.equal(directory.organization.placements[practice.id].folderId, created.createdFolderId);
	assert.deepEqual(bytes(), before);
});

it("rename/move operations persist independently without changing source IDs, paths, graph ledgers or usage", async () => {
	const filePath = "Course/Sub/My_Notes.v2.pdf", id = sourceId(filePath);
	sourceDirectory.registerImport(filePath, id);
	stores.graphStore.upsertSource({ id, filePath, importedAt: "2026-10-30T00:00:00Z", extractions: [] });
	const before = { nodes: stores.graphStore.readNodes(), chains: stores.graphStore.readChains(), source: stores.graphStore.readSources().find((s) => s.id === id) };
	let directory = await (await GET()).json();
	const sub = directory.organization.folders.find((f: { importPath?: string }) => f.importPath === "Course/Sub");
	for (const action of [{ action: "rename-folder", id: sub.id, name: "Renamed directory" }, { action: "move", kind: "folder", id: sub.id, parentId: null }, { action: "rename-source", id, name: "Renamed book" }]) assert.equal((await change(action)).status, 200);
	sourceDirectory.registerImport(filePath, id);
	sourceDirectory.registerImport("Course/Sub/new.txt", sourceId("Course/Sub/new.txt"));
	directory = await (await GET()).json();
	assert.equal(directory.sources.find((s: { id: string }) => s.id === id).label, "Renamed book");
	assert.equal(directory.organization.placements[sourceId("Course/Sub/new.txt")].folderId, sub.id);
	assert.equal(directory.organization.folders.find((f: { id: string }) => f.id === sub.id).parentId, null);
	assert.deepEqual(stores.graphStore.readNodes(), before.nodes); assert.deepEqual(stores.graphStore.readChains(), before.chains);
	assert.deepEqual(stores.graphStore.readSources().find((s) => s.id === id), before.source);
	assert.ok(fs.existsSync(SOURCE_ORGANIZATION_FILE));
});

it("session rename uses its existing title without activity churn; existing root source placement survives reimport", async () => {
	const chat = stores.chatStore.createChat("Original session");
	const response = await change({ action: "rename-source", id: chat.id, name: "Edited session" }); assert.equal(response.status, 200);
	assert.equal(stores.chatStore.getChat(chat.id)?.title, "Edited session");
	assert.equal(stores.chatStore.getChat(chat.id)?.updatedAt, chat.updatedAt);
	const id = sourceId("Root/empty.md");
	sourceDirectory.registerImport("Root/empty.md", id);
	assert.equal(stores.sourceOrganizationStore.read().placements[id]?.folderId, null);
	assert.ok(!stores.sourceOrganizationStore.read().folders.some((f) => f.importPath === "Root"));
});

it("validates cycles and stale sources; the folder endpoint trashes a folder containing a zero-node file", async () => {
	const created = await (await change({ action: "create-folder", name: "Empty", parentId: null })).json();
	const folder = created.organization.folders.find((f: { name: string }) => f.name === "Empty");
	assert.equal(created.createdFolderId, folder.id, "creation identifies the exact new row, even with duplicate folder names");
	assert.equal((await change({ action: "move", kind: "folder", id: folder.id, parentId: folder.id })).status, 400);
	assert.equal((await change({ action: "move", kind: "source", id: "unknown", parentId: folder.id })).status, 400);
	assert.equal((await change({ action: "move", kind: "source", id: sourceId("Root/empty.md"), parentId: folder.id })).status, 200);
	const { DELETE } = await import("../app/api/graph/sources/folders/[id]/route.ts");
	const trashed = await DELETE(new Request(`http://localhost/api/graph/sources/folders/${folder.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: folder.id }) });
	assert.equal(trashed.status, 200);
	const state = stores.sourceOrganizationStore.read();
	assert.ok(state.folders.find((f) => f.id === folder.id)?.trashedAt);
	assert.equal(state.placements[sourceId("Root/empty.md")]?.folderId, null);
});

it("blank names save through the organization route and round-trip on a subsequent read", async () => {
	const created = await change({ action: "create-folder", name: " ", parentId: null });
	assert.equal(created.status, 200);
	const { createdFolderId } = await created.json();
	const rename = (name: string) => change({ action: "rename-folder", id: createdFolderId, name });
	assert.equal((await rename("Temporary title")).status, 200);
	assert.equal((await rename(" ")).status, 200);
	const id = sourceId("Root/empty.md");
	assert.equal((await change({ action: "rename-source", id, name: " " })).status, 200);
	const read = await (await GET()).json();
	assert.ok(read.organization.folders.some((folder: { id: string; name: string }) => folder.id === createdFolderId && folder.name === ""));
	assert.ok(read.sources.some((source: { id: string; label: string }) => source.id === id && source.label === "未命名"));
});

it("malformed JSON and failed streams return their cause before metadata writes", async () => {
	const before = fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8");
	const malformed = () => new Request("http://localhost/api/graph/sources", { method: "POST", body: "{bad json" });
	const expected = await malformed().json().catch((error: SyntaxError) => error.message);
	const response = await POST(malformed());
	assert.equal(response.status, 400);
	assert.deepEqual(await response.json(), { error: expected });
	const failed = await POST(new Request("http://localhost/api/graph/sources", { method: "POST", body: new ReadableStream({ start(c) { c.error(new Error("synthetic broken stream")); } }), duplex: "half" } as RequestInit));
	assert.equal(failed.status, 400);
	assert.deepEqual(await failed.json(), { error: "synthetic broken stream" });
	assert.equal(fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8"), before);
});

it("organization accepts valid actions above the former byte limit", async () => {
	const response = await change({ action: "create-folder", name: "Large request", parentId: null, padding: "字".repeat(65536) });
	assert.equal(response.status, 200);
	const { createdFolderId } = await response.json();
	assert.equal(stores.sourceOrganizationStore.read().folders.find(folder => folder.id === createdFolderId)?.name, "Large request");
});

it("shows readable rows from a newer document and saves without changing the bad row or unknown fields", async () => {
	const before = fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8");
	const a = { id: "a", name: "A", parentId: null, createdAt: "now", futureFlag: true };
	const bad = { id: "bad", name: 12, parentId: null, createdAt: "now", futureFlag: { keep: true } };
	const b = { id: "b", name: "B", parentId: "a", createdAt: "now" };
	try {
		fs.writeFileSync(SOURCE_ORGANIZATION_FILE, JSON.stringify({
			version: 2, folders: [a, bad, b], placements: {}, futureField: { keep: true },
		}));
		const read = await GET();
		assert.equal(read.status, 200);
		assert.deepEqual((await read.json()).organization, { version: 2, folders: [a, b], placements: {}, unreadableCount: 1 });
		assert.equal((await change({ action: "rename-folder", id: a.id, name: "Renamed" })).status, 200);
		assert.deepEqual(JSON.parse(fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8")), {
			version: 2, folders: [{ ...a, name: "Renamed" }, bad, b], placements: {}, futureField: { keep: true },
		});
	} finally { fs.writeFileSync(SOURCE_ORGANIZATION_FILE, before); }
});

it("invalid organization documents refuse edits without overwriting their bytes", async () => {
	const before = fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8");
	try {
		for (const value of ["{", "null"]) {
			fs.writeFileSync(SOURCE_ORGANIZATION_FILE, value);
			assert.throws(() => stores.sourceOrganizationStore.read(), { name: "StoreFileError" });
			assert.equal((await change({ action: "create-folder", name: "Do not overwrite", parentId: null })).status, 500);
			assert.equal(fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8"), value);
		}
	} finally { fs.writeFileSync(SOURCE_ORGANIZATION_FILE, before); }
});
