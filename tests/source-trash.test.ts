import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-source-trash-"));
process.env.LH_DATA_DIR = root;
const { LEDGER_FILES } = await import("../config.ts");
const { stores } = await import("../src/server/stores.ts");
const { graphStore, chatStore, sourceOrganizationStore } = stores;
const { getGraph } = await import("../src/core/graph.ts");
const { reconstructGraphAtTime } = await import("../src/core/graph-mutations.ts");
const { birthSessionPartition } = await import("../src/core/session-clusters.ts");
const { deleteNodeTraces, deleteChatTraces } = await import("../src/core/graph-deletion.ts");
const { listGraphTrash, restoreGraphTrash } = await import("../src/core/graph-trash.ts");
const { graphView } = await import("../src/server/graph.ts");
const { sessionCoverage, moveChat } = await import("../src/server/chats.ts");
const { deleteSources, restoreFolderWithSessions, deleteFolderWithSessions, readSourceDeletionDirectory } = await import("../src/server/source-deletion.ts");
const { GET: list } = await import("../app/api/graph/sources/trash/route.ts");
const { DELETE: purge } = await import("../app/api/graph/sources/trash/[id]/route.ts");
const { POST: restore } = await import("../app/api/graph/sources/trash/[id]/restore/route.ts");
const { createExtractionPipeline, extractionStatuses, NotesImportError } = await import("../src/agent/subagents/extraction.ts");
const { subscribe } = await import("../src/core/events.ts");
const { coverageSlots } = await import("../src/core/coverage.ts");

beforeEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root); });
after(() => fs.rmSync(root, { recursive: true, force: true }));
const request = new Request("http://localhost");
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const born = "2026-01-01T00:00:00.000Z";
const s1 = "src_fixture";
const mut = () => graphStore.readMutations!();
const byId = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => a.id.localeCompare(b.id));
const point = (chatId: string) => ({ chatId, messageId: "" });
const node = (id: string, source: string): GraphNode => ({ id, name: `Name ${id}`, statement: `Statement ${id}`, aliases: [`Alias ${id}`], provenance: [point(source)], createdAt: born });
const chain = (id: string, from: string, to: string, source: string): GraphChain => ({ id, premises: [from], conclusion: to, provenance: [point(source)], createdAt: born });
const current = () => getGraph(graphStore);
function fixture() {
	const s2 = chatStore.createChat("Session two").id;
	chatStore.saveMessages(s2, [{ id: "a1", role: "assistant", content: [{ type: "text", text: "This is a proposition available for extraction." }], timestamp: 1 } as never]);
	const original = path.join(root, "original.md");
	fs.writeFileSync(original, "Original note bytes");
	graphStore.upsertSource({ id: s1, filePath: original, importedAt: born, contentFp: "legacy" });
	for (const row of [node("A", s1), node("B", s1), { ...node("B", s2), statement: "Alternative B", aliases: [], createdAt: "2026-01-02" }, node("C", s2)]) graphStore.appendNode(row);
	graphStore.appendChain(chain("arg_ab", "A", "B", s1));
	graphStore.appendChain(chain("arg_bc", "B", "C", s2));
	graphStore.writePositions({ A: { x: 1, y: 2 }, B: { x: 3, y: 4 } });
	for (const id of [s1, s2]) {
		const slot = id === s2 ? coverageSlots(chatStore.getChat(s2)!.messages)[0]! : { fp: "note", tokens: 12 };
		graphStore.appendCoverage({ chatId: id, foldedAt: born, fp: slot.fp, tokens: slot.tokens });
		graphStore.appendCheckpoint({ chatId: id, foldedAt: born });
	}
	sourceOrganizationStore.write({ version: 1, folders: [{ id: "F", name: "Folder F", parentId: null, createdAt: born }], placements: { [s1]: { folderId: "F", name: "My notes" }, [s2]: { folderId: "F" } } });
	return { s2, original };
}
function snapshot() {
	const graph = current(), view = graphView();
	return { nodes: byId(graph.nodes), chains: byId(graph.chains), nodeSessions: view.nodeSessions, positions: view.positions,
		partition: birthSessionPartition(byId(graph.nodes)), organization: sourceOrganizationStore.read(), notes: graphStore.readSources(),
		coverage: graphStore.readCoverage().sort((a, b) => a.chatId.localeCompare(b.chatId)),
		checkpoints: graphStore.readCheckpoints().sort((a, b) => a.chatId.localeCompare(b.chatId)) };
}
const remove = (sourceIds: string[], deleteSessions = false, folderIds: string[] = []) => deleteSources({ sourceIds, folderIds, deleteSessions }).sourceTrash[0]!.mutationId;
async function recover(id: string) {
	const response = await restore(request, params(id));
	assert.equal(response.status, 200);
	return response.json();
}

test("a partial source deletion round-trips original rows, graph, placement and extraction coverage", async (t) => {
	const { original } = fixture();
	const before = snapshot();
	const nodeRows = byId(graphStore.readNodes()), chainRows = byId(graphStore.readChains());
	const deletedAt = Date.parse("2026-02-01"), restoredAt = deletedAt + 100;
	t.mock.timers.enable({ apis: ["Date"], now: deletedAt });
	const batch = remove([s1]);
	assert.deepEqual(current().nodes.map((n) => n.id), ["B", "C"]);
	assert.deepEqual(graphStore.readNodes()[0], { ...node("B", s1), provenance: [], aliases: [] });
	assert.deepEqual(current().chains.map((c) => c.id), ["arg_bc"]);
	assert.deepEqual(graphStore.readSources(), []);
	assert.ok(graphStore.readCoverage().every((r) => r.chatId !== s1));
	assert.deepEqual((await list().json()).entries, [{ mutationId: batch, at: new Date(deletedAt).toISOString(), sourceCount: 1, sourceNames: ["My notes"], nodeCount: 1, chainCount: 1 }]);
	assert.deepEqual(listGraphTrash(graphStore, new Set()), []);
	assert.equal(graphView().timeline!.events.find((e) => e.subkind === "deletion")?.title, "My notes");
	t.mock.timers.setTime(restoredAt);
	const receipt = await recover(batch);
	assert.deepEqual(receipt.restoredNodeIds, ["A"]);
	assert.deepEqual(receipt.restoredChainIds, ["arg_ab"]);
	assert.deepEqual(byId(graphStore.readNodes()), nodeRows);
	assert.deepEqual(byId(graphStore.readChains()), chainRows);
	assert.deepEqual(snapshot(), before);
	assert.equal(fs.readFileSync(original, "utf8"), "Original note bytes");
	assert.deepEqual((await list().json()).entries, []);
	assert.equal(graphView().timeline!.events.find((e) => e.subkind === "restoration")?.at, restoredAt);
	const { nodes, chains } = current();
	for (const [at, present] of [[deletedAt - 1, true], [deletedAt, false], [restoredAt, true]] as const) {
		const view = reconstructGraphAtTime(nodes, chains, mut(), at);
		assert.equal(view.nodes.some((n) => n.id === "A"), present);
		assert.equal(view.chains.some((c) => c.id === "arg_ab"), present);
	}
});

test("a session batch is a single deletion event and restores session data and coverage", async () => {
	const { s2 } = fixture();
	const original = chatStore.getChat(s2);
	const before = snapshot();
	const batch = remove([s1, s2], true);
	assert.deepEqual(mut().map((m) => m.kind), ["delete-sources"]);
	assert.equal(chatStore.getChat(s2)?.trashedWith, batch);
	assert.equal(graphView().timeline!.events.find((e) => e.subkind === "deletion")?.title, "删除资料");
	assert.deepEqual(current(), { nodes: [], chains: [] });
	await recover(batch);
	assert.deepEqual(chatStore.getChat(s2), original);
	assert.equal(sessionCoverage(s2)?.coveredCount, 1);
	assert.deepEqual(snapshot(), before);
});

test("permanent deletion removes the batch snapshot and only its still-tagged sessions", async () => {
	const { s2, original } = fixture();
	const s3 = chatStore.createChat("Restored independently").id;
	const s4 = chatStore.createChat("Already in another bin").id;
	moveChat(s4, "trash", "another-folder");
	const batch = remove([s1, s2, s3, s4], true);
	moveChat(s3, "restore");
	assert.equal((await purge(request, params(batch))).status, 200);
	assert.equal(chatStore.getChat(s2), null);
	assert.ok(chatStore.getChat(s3));
	assert.equal(chatStore.getChat(s4)?.trashedWith, "another-folder");
	assert.doesNotMatch(fs.readFileSync(LEDGER_FILES.mutations, "utf8"), /Name A|Statement A/);
	assert.equal((await restore(request, params(batch))).status, 404);
	assert.equal(fs.readFileSync(original, "utf8"), "Original note bytes");
});

for (const first of ["source", "node"]) test(`mixed node and source trash round-trip with ${first} restored first`, async () => {
	fixture();
	const before = snapshot();
	const batch = remove([s1]);
	deleteNodeTraces(graphStore, "B");
	const nodeBatch = listGraphTrash(graphStore, new Set())[0]!.mutationId;
	const restoreNode = () => assert.ok(restoreGraphTrash(graphStore, nodeBatch, new Set()));
	if (first === "source") {
		await recover(batch);
		assert.deepEqual(current().nodes.find((n) => n.id === "B"), node("B", s1));
		restoreNode();
	} else {
		restoreNode();
		await recover(batch);
	}
	assert.deepEqual(snapshot(), before);
});

for (const first of ["S1", "S2"]) test(`overlapping source batches can restore ${first} first without blank heads`, async () => {
	const { s2 } = fixture();
	const before = snapshot();
	const a = remove([s1]), b = remove([s2]);
	assert.deepEqual(current(), { nodes: [], chains: [] });
	const [one, two] = first === "S1" ? [a, b] : [b, a];
	await recover(one);
	assert.ok(current().nodes.every((n) => n.name && n.statement));
	await recover(two);
	assert.deepEqual(snapshot(), before);
});

for (const headTrash of ["source", "node"]) test(`a source link restored before its ${headTrash} head keeps the canonical definition`, async () => {
	const { s2 } = fixture();
	const head = node("B", s2);
	const link = { ...node("B", s1), statement: "", aliases: ["Other phrasing"], createdAt: "2026-01-02" };
	graphStore.rewriteLedgers({ nodes: [...graphStore.readNodes().filter((row) => row.id !== "B"), head, link] });
	const before = snapshot();
	const linkBatch = remove([s1]);
	const removeHead = () => {
		if (headTrash === "source") return remove([s2]);
		deleteNodeTraces(graphStore, "B");
		return listGraphTrash(graphStore, new Set())[0]!.mutationId;
	};
	const headBatch = removeHead();
	await recover(linkBatch);
	assert.deepEqual(current().nodes.find((row) => row.id === "B"), { ...head, aliases: link.aliases, provenance: link.provenance });
	if (headTrash === "source") await recover(headBatch);
	else assert.ok(restoreGraphTrash(graphStore, headBatch, new Set()));
	assert.deepEqual(graphStore.readNodes().filter((row) => row.id === "B"), [head, link]);
	assert.deepEqual(snapshot(), before);
});

for (const first of ["folder", "batch"]) test(`nonempty folder and batch recover in ${first}-first order`, async () => {
	const { s2 } = fixture();
	const batch = remove([s1], true, ["F"]);
	assert.equal(readSourceDeletionDirectory().sourceTrash.length, 1);
	assert.ok(sourceOrganizationStore.read().folders[0]?.trashedAt);
	assert.equal(chatStore.getChat(s2)?.trashedWith, "F");
	if (first === "folder") restoreFolderWithSessions("F");
	await recover(batch);
	if (first === "batch") restoreFolderWithSessions("F");
	assert.equal(sourceOrganizationStore.read().placements[s1]?.folderId, "F");
	assert.equal(sourceOrganizationStore.read().placements[s2]?.folderId, "F");
	assert.equal(chatStore.getChat(s2)?.trashedAt, undefined);
});

test("a purged folder restores the source at root; old session deletions stay out of the batch bin", async () => {
	const { s2 } = fixture();
	assert.equal(deleteChatTraces(graphStore, s2, "delete-nodes").nodesRemoved, 1);
	assert.deepEqual(mut().map((m) => m.kind), ["delete-session"]);
	assert.deepEqual((await list().json()).entries, []);
	const batch = remove([s1], true, ["F"]);
	deleteFolderWithSessions("F", "preserve-graph");
	await recover(batch);
	assert.deepEqual(sourceOrganizationStore.read().placements[s1], { folderId: null, name: "My notes" });
	assert.equal(mut()[0]?.kind, "delete-session");
});

function toolEngine(name: string, args: Parameters<typeof fauxToolCall>[1]) {
	const faux = createFauxCore({});
	faux.setResponses([() => fauxAssistantMessage([fauxToolCall(name, args, { id: name })], { stopReason: "toolUse" })]);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}
const finding = { id: "p1", name: "Name C", statement: "Statement C", aliases: [] };
const fileInput = { filePath: "original.md", text: "This note has a proposition available for extraction." };
function pipeline(messageId?: string) {
	return createExtractionPipeline({ chatStore, graphStore,
		extractor: toolEngine("submit_findings", { propositions: [{ ...finding, ...(messageId ? { messageId } : {}) }], chains: [] }),
		auditor: toolEngine("submit_review", { links: [] }),
	});
}

for (const kind of ["chat", "notes"] as const) test(`deleting at the ${kind} merge phase writes no findings or checkpoints`, async () => {
	let deletion: string | undefined;
	const unsubscribe = subscribe((event) => {
		if (event.type !== "activity-changed") return;
		const run = extractionStatuses().find((run) => run.kind === kind && run.phase === "merging");
		if (run && !deletion) deletion = remove([run.chatId]);
	});
	try {
		if (kind === "notes") {
			await assert.rejects(pipeline().importNotes(fileInput), (error) => error instanceof NotesImportError && error.outcome === "aborted");
			assert.deepEqual(graphStore.readSources(), []);
		} else {
			const { s2 } = fixture();
			remove([s2]); // Clear the fixture's coverage so a new run starts.
			const stats = await pipeline("a1").runExtraction(s2);
			assert.equal(stats?.nodes, 0);
		}
		assert.ok(deletion, "the audit completed and deletion ran at the merge boundary");
		assert.ok(graphStore.readNodes().every((row) => row.provenance.every((p) => p.chatId === s1)));
		assert.ok(graphStore.readCoverage().every((row) => row.chatId === s1));
		assert.ok(graphStore.readCheckpoints().every((row) => row.chatId === s1));
	} finally { unsubscribe(); }
});

test("a fresh extraction and restored original knowledge can coexist", async () => {
	const { s2 } = fixture();
	const batch = remove([s2]);
	const stats = await pipeline("a1").runExtraction(s2);
	assert.equal(stats?.nodes, 1);
	const newlyExtracted = current().nodes.find((n) => n.statement === "Statement C")!;
	await recover(batch);
	assert.deepEqual(current().nodes.filter((n) => n.statement === "Statement C").map((n) => n.id).sort(), [newlyExtracted.id, "C"].sort());
	assert.equal(sessionCoverage(s2)?.coveredCount, 1);
});

test("shared assertions regain a removed row and keep an existing position", async () => {
	const { s2 } = fixture();
	graphStore.appendChain({ ...chain("arg_bc", "B", "C", s1), createdAt: "2026-01-02", provenance: [point(s1), point(s2)] });
	graphStore.appendChain({ ...chain("arg_bc", "B", "C", s1), createdAt: "2026-01-03" });
	const rows = byId(graphStore.readChains());
	graphStore.writePositions({ arg_bc: { x: 5, y: 6 } });
	const batch = remove([s1]);
	assert.deepEqual(graphStore.readPositions().arg_bc, { x: 5, y: 6 });
	await recover(batch);
	assert.deepEqual(byId(graphStore.readChains()), rows);
});
