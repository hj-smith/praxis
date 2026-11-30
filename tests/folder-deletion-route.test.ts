import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, it } from "node:test";
import { chainSourceDirectory, type GraphNode } from "../src/core/index.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-folder-deletion-"));
process.env.LH_DATA_DIR = root; process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
const { DELETE } = await import("../app/api/graph/sources/folders/[id]/route.ts");
const { POST } = await import("../app/api/graph/sources/folders/[id]/restore/route.ts");
const { stores } = await import("../src/server/stores.ts");
const { sourceDirectory } = await import("../src/server/source-organization.ts");
const { moveChat } = await import("../src/store/chats.ts");
const { registerTurn, unregisterTurn } = await import("../src/server/turn-runs.ts");
const { registerJobAbort, unregisterJobAbort } = await import("../src/agent/subagents/aborts.ts");
beforeEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root); fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}\n"); });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const remove = (id: string, query = "") => DELETE(new Request(`http://localhost/api/graph/sources/folders/${id}${query}`, { method: "DELETE" }), params(id));
const restore = (id: string) => POST(new Request(`http://localhost/api/graph/sources/folders/${id}/restore`, { method: "POST" }), params(id));
const node = (id: string, sources: string[]): GraphNode =>
	({ id, name: id, statement: `${id} statement`, aliases: [], createdAt: "2026-10-30", provenance: sources.map((chatId) => ({ chatId, messageId: "m" })) });

function setup() {
	const teach = stores.chatStore.createChat("Inner teaching");
	const practice = stores.chatStore.createChat("Outer drill", "practice");
	const alone = stores.chatStore.createChat("Individually trashed");
	const kept = stores.chatStore.createChat("Elsewhere");
	stores.graphStore.upsertSource({ id: "book", filePath: "book.md", importedAt: "2026-10-30" });
	stores.graphStore.appendNode(node("teach_only", [teach.id]));
	stores.graphStore.appendNode(node("shared", [teach.id, kept.id]));
	stores.graphStore.appendNode(node("book_only", ["book"]));
	stores.sourceOrganizationStore.write({ version: 1, folders: [
		{ id: "top", name: "Top", parentId: null, createdAt: "now" },
		{ id: "outer", name: "Outer", parentId: "top", createdAt: "now" },
		{ id: "inner", name: "Inner", parentId: "outer", createdAt: "now" },
		{ id: "side", name: "Side", parentId: "top", createdAt: "now" },
	], placements: {
		[teach.id]: { folderId: "inner" },
		[practice.id]: { folderId: "outer" },
		[alone.id]: { folderId: "outer" },
		[kept.id]: { folderId: "side" },
		book: { folderId: "inner", name: "My book" },
	} });
	return { teach, practice, alone, kept };
}

it("trashes and restores the whole folder using current placements; individually trashed chats stay in the bin", async () => {
	const { teach, practice, alone, kept } = setup();
	moveChat(alone.id, "trash");
	const independent = stores.chatStore.getChat(alone.id);
	const message = { role: "user" as const, content: "Original transcript", timestamp: 100, id: "original" };
	stores.chatStore.saveMessages(teach.id, [message]);
	const original = stores.chatStore.getChat(teach.id);
	const result = await remove("outer");
	assert.equal(result.status, 200);
	assert.deepEqual(new Set((await result.json()).trashedChatIds), new Set([teach.id, practice.id]));
	const view = chainSourceDirectory(sourceDirectory.read());
	assert.deepEqual(view.organization.folders.map((f) => f.id), ["top", "side"]);
	assert.deepEqual(view.trashedFolders?.map((f) => f.id), ["outer", "inner"]);
	assert.ok(view.trashedFolders?.every((f) => f.trashedAt && new Date(f.trashedAt).toISOString() === f.trashedAt));
	assert.equal(view.organization.placements.book?.folderId, "top");
	assert.ok(!view.sources.some((source) => source.id === teach.id));
	assert.equal(stores.chatStore.getChat(teach.id)?.trashedWith, "outer");
	assert.deepEqual(stores.chatStore.getChat(alone.id), independent);
	assert.deepEqual(stores.chatStore.getChat(kept.id), kept);
	assert.equal(stores.graphStore.readNodes().length, 3);

	assert.equal((await restore("outer")).status, 200);
	assert.deepEqual(stores.chatStore.getChat(teach.id), original);
	assert.deepEqual(stores.chatStore.getChat(practice.id), practice);
	assert.deepEqual(stores.chatStore.getChat(alone.id), independent);
	const { organization } = sourceDirectory.read();
	assert.ok(organization.folders.every((f) => !f.trashedAt));
	assert.equal(organization.placements[teach.id]?.folderId, "inner");
	assert.equal(organization.placements[practice.id]?.folderId, "outer");
});

it("purges only the folder batch; independently trashed and outside chats survive; graph is preserved by default", async () => {
	const { teach, practice, alone, kept } = setup();
	moveChat(alone.id, "trash");
	assert.equal((await remove("outer", "?purge=1")).status, 404);
	assert.equal((await remove("outer")).status, 200);
	const response = await remove("outer", "?purge=1");
	assert.equal(response.status, 200);
	assert.deepEqual(new Set((await response.json()).deletedChatIds), new Set([teach.id, practice.id]));
	assert.equal(stores.chatStore.getChat(teach.id), null);
	assert.equal(stores.chatStore.getChat(practice.id), null);
	assert.ok(stores.chatStore.getChat(alone.id)?.trashedAt);
	assert.deepEqual(stores.chatStore.getChat(kept.id), kept);
	const { organization } = sourceDirectory.read();
	assert.deepEqual(organization.folders.map((f) => f.id), ["top", "side"]);
	assert.deepEqual(organization.placements, { [alone.id]: { folderId: "top" }, [kept.id]: { folderId: "side" }, book: { folderId: "top", name: "My book" } });
	assert.deepEqual(stores.graphStore.readNodes().map((n) => n.id).sort(), ["book_only", "shared", "teach_only"]);
});

it("purge with traces checked keeps shared topics and imported notes", async () => {
	const { teach } = setup();
	assert.equal((await remove("outer")).status, 200);
	assert.equal((await remove("outer", "?purge=1&mode=delete-nodes")).status, 200);
	const nodes = stores.graphStore.readNodes();
	assert.deepEqual(nodes.map((n) => n.id).sort(), ["book_only", "shared"]);
	assert.ok(nodes.every((n) => n.provenance.every((p) => p.chatId !== teach.id)));
});

it("top-level folder trash moves notes to the top level", async () => {
	setup();
	assert.equal((await remove("top")).status, 200);
	const { organization } = sourceDirectory.read();
	assert.ok(organization.folders.every((f) => f.trashedAt));
	assert.deepEqual(organization.placements.book, { folderId: null, name: "My book" });
});

it("trash leaves live work alone and purge cancels the related work before removing the session", async () => {
	const { teach, kept } = setup();
	let stopped = 0;
	registerTurn(teach.id, { abort: () => { assert.ok(stores.chatStore.getChat(teach.id)); stopped++; }, subscribe: () => new ReadableStream() });
	const job = stores.jobStore.createJob({ chatId: teach.id, kind: "research", toolCallId: "busy" });
	const jobAbort = new AbortController();
	registerJobAbort(job.id, jobAbort);
	const extraction = new AbortController(), unrelated = new AbortController();
	const extractionState = globalThis as typeof globalThis & { __lhExtractionRuns?: unknown };
	const before = extractionState.__lhExtractionRuns;
	extractionState.__lhExtractionRuns = { running: new Map([[teach.id, { chatId: teach.id, controller: extraction }], [kept.id, { chatId: kept.id, controller: unrelated }]]), inFlight: new Set(), lastStartedAt: 0 };
	try {
		assert.equal((await remove("outer")).status, 200);
		assert.equal(stopped, 0);
		assert.ok(!jobAbort.signal.aborted && !extraction.signal.aborted);
		assert.equal((await remove("outer", "?purge=1")).status, 200);
		assert.equal(stopped, 1);
		assert.ok(jobAbort.signal.aborted && extraction.signal.aborted);
		assert.equal(unrelated.signal.aborted, false);
		assert.equal(stores.jobStore.getJob(job.id), null);
		assert.equal(stores.chatStore.getChat(teach.id), null);
	} finally {
		unregisterTurn(teach.id);
		unregisterJobAbort(job.id);
		extractionState.__lhExtractionRuns = before;
	}
});
