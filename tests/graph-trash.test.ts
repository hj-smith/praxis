import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-trash-"));
process.env.LH_DATA_DIR = path.join(root, "data");
const { LEDGER_FILES, PATHS } = await import("../config.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { getGraph } = await import("../src/core/graph.ts");
const { deleteNodeTraces } = await import("../src/core/graph-deletion.ts");
const { reconstructGraphAtTime, diffGraphBetween } = await import("../src/core/graph-mutations.ts");
const { graphView } = await import("../src/server/graph.ts");
const { reviewView } = await import("../src/server/review.ts");
const { readNotebook, saveWord, restoreWord } = await import("../src/server/language-notebook.ts");
const { DELETE: deleteNode } = await import("../app/api/graph/nodes/[id]/route.ts");
const { GET: list } = await import("../app/api/graph/trash/route.ts");
const { DELETE: purge } = await import("../app/api/graph/trash/[id]/route.ts");
const { POST: restore } = await import("../app/api/graph/trash/[id]/restore/route.ts");
const { POST: refactor } = await import("../app/api/graph/refactor/route.ts");
after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(PATHS.graph, { recursive: true, force: true }));

const request = new Request("http://localhost");
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const born = "2026-01-01T00:00:00.000Z";
const node = (id: string): GraphNode => ({ id, name: `Title ${id}`, statement: `Statement ${id}`, aliases: [`Alias ${id}`], provenance: [{ chatId: "chat_origin", messageId: `m_${id}` }], createdAt: born });
const chain = (id: string, premises: string[], conclusion: string): GraphChain => ({ id, premises, conclusion, provenance: [], createdAt: born });
const single = "arg_ac";
const shared = "arg_abc";
const readMutations = () => graphStore.readMutations!();
function fixture() {
	for (const id of ["A", "B", "C"]) graphStore.appendNode(node(id));
	graphStore.appendNode({ ...node("A"), statement: "Second phrasing", aliases: ["Another alias"], provenance: [{ chatId: "chat_other", messageId: "m2" }] });
	graphStore.appendChain(chain(single, ["A"], "C"));
	graphStore.appendChain(chain("arg_bc", ["B"], "C"));
	graphStore.appendChain(chain(shared, ["A", "B"], "C"));
	graphStore.writePositions({ A: { x: 3, y: 7 }, C: { x: 2, y: 4 }, [shared]: { x: 8, y: 9 } });
}
const current = () => getGraph(graphStore);
const chainIds = () => current().chains.map((c) => c.id).sort();
const trash = async () => (await list().json()).entries as { mutationId: string; kind: string; at: string; nodes: Array<{ id: string; name: string; statement: string }>; chainCount: number }[];
const remove = async (id: string) => {
	assert.equal((await deleteNode(request, params(id))).status, 200);
	return (await trash())[0]!;
};
const recover = async (id: string) => {
	const response = await restore(request, params(id));
	assert.equal(response.status, 200);
	const receipt = await response.json();
	assert.ok(receipt.graphRevision > 0);
	return receipt;
};
const sorted = <T extends { id: string }>(list: T[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));

async function edit(body: unknown) {
	const response = await refactor(new Request("http://localhost/api/graph/refactor", { method: "POST", body: JSON.stringify(body) }));
	assert.equal(response.status, 200, await response.clone().text());
	return response.json();
}

test("combines notes sources in the mutation ledger and can undo their metadata and provenance", async () => {
	const first = { id: "src_old", filePath: "G:/paper.html", importedAt: born };
	const second = { ...first, id: "src_moved", filePath: "N:/paper.html" };
	graphStore.upsertSource(first);
	graphStore.upsertSource(second);
	for (const [i, source] of [first, second].entries()) {
		const stage = { model: "test", steps: [] };
		graphStore.appendSourceUsage(source.id, { startedAt: i + 1, at: born, durationMs: 1, stages: { extractor: stage, auditor: stage } });
		graphStore.appendCheckpoint({ chatId: source.id, foldedAt: born });
	}
	const oldSources = graphStore.readSources();
	const passage = { chatId: second.id, messageId: "" };
	graphStore.appendNode({ ...node("A"), provenance: [passage] });
	graphStore.appendNode(node("B"));
	graphStore.appendChain({ ...chain(single, ["A"], "B"), provenance: [passage] });
	const oldGraph = current();
	const sourceFile = fs.readFileSync(path.join(PATHS.graph, "sources.json"));
	const { mutationId } = await edit({ edits: [{ kind: "merge-sources", from: second.id, to: first.id, filePath: second.filePath,
		contentFp: "a".repeat(64) }] });
	const [merged] = graphStore.readSources();
	assert.equal(graphStore.readSources().length, 1);
	assert.equal(merged?.id, first.id);
	assert.equal(merged.filePath, second.filePath);
	assert.deepEqual(merged.extractions?.map(({ startedAt }) => startedAt), [1, 2]);
	assert.deepEqual(graphStore.readCheckpoints().map(({ chatId }) => chatId), [first.id, first.id]);
	assert.equal(current().nodes[0]?.provenance[0]?.chatId, first.id);
	assert.equal(current().chains[0]?.provenance[0]?.chatId, first.id);
	assert.deepEqual(fs.readFileSync(path.join(PATHS.graph, "sources.json")), sourceFile);
	await edit({ action: "undo", mutationId });
	assert.deepEqual(graphStore.readSources(), oldSources);
	assert.deepEqual(current(), oldGraph);
});

test("retires a covered node, keeps only real inferences and restores after a later edit", async () => {
	fixture();
	graphStore.appendNode(node("D"));
	graphStore.appendChain(chain("arg_ad", ["A"], "D"));
	graphStore.appendChain(chain("arg_ab", ["A"], "B"));
	const raw = fs.readFileSync(LEDGER_FILES.nodes);
	const { mutationId } = await edit({ edits: [{ kind: "cover", from: "A", coveredBy: ["B", "C"] }] });
	assert.deepEqual((await trash()).find((entry) => entry.mutationId === mutationId)?.nodes.map(({ id }) => id), ["A"]);
	assert.deepEqual(current().chains.find(({ id }) => id === "arg_ad")?.premises, ["B", "C"]);
	assert(!current().chains.some(({ id }) => id === "arg_ab"));
	await edit({ edits: [{ kind: "edit", id: "B", name: "New title" }] });
	assert.deepEqual((await recover(mutationId)).restoredNodeIds, ["A"]);
	assert.equal(current().nodes.find(({ id }) => id === "B")?.name, "New title");
	assert(current().chains.some(({ premises, conclusion }) => conclusion === "D" && premises.join() === "A"));
	assert.equal(new Set(current().chains.map(({ id }) => id)).size, current().chains.length);
	assert.deepEqual(fs.readFileSync(LEDGER_FILES.nodes), raw);
});

test("deletion and restoration round trip content, links, coordinates and ID-keyed review", async () => {
	fixture();
	const before = current();
	const beforePositions = graphStore.readPositions();
	const originalNodeRows = graphStore.readNodes().filter((row) => row.id === "A");
	const reviewFile = path.join(PATHS.data, "review", "events.json");
	fs.mkdirSync(path.dirname(reviewFile), { recursive: true });
	const evidence = JSON.stringify({ version: 1, entries: [{ events: [{ nodeId: "A", grade: 3, at: Date.parse(born) + 1000, chatId: "review", concludeCallId: "grade" }] }] });
	fs.writeFileSync(reviewFile, evidence);
	const now = Date.parse(born) + 2000;
	const reviewed = reviewView(now).scheduled.find((item) => item.id === "A");
	assert.equal(reviewed?.reps, 1);
	const entry = await remove("A");
	assert.deepEqual(entry.nodes, [{ id: "A", name: "Title A", statement: "Statement A" }]);
	assert.equal(entry.chainCount, 2);
	assert.deepEqual(chainIds(), ["arg_bc"]);
	assert.equal(reviewView(now).scheduled.some((item) => item.id === "A"), false);
	const receipt = await recover(entry.mutationId);
	assert.deepEqual(receipt.restoredNodeIds, ["A"]);
	assert.deepEqual(receipt.restoredChainIds.sort(), [shared, single].sort());
	assert.equal(receipt.skippedChains, 0);
	assert.deepEqual(sorted(current().nodes), sorted(before.nodes));
	assert.deepEqual(sorted(current().chains), sorted(before.chains));
	assert.deepEqual(graphStore.readPositions(), beforePositions);
	assert.equal(originalNodeRows.length, 2);
	assert.deepEqual(graphStore.readNodes().filter((row) => row.id === "A"), originalNodeRows);
	assert.deepEqual(reviewView(now).scheduled.find((item) => item.id === "A"), reviewed);
	assert.equal(fs.readFileSync(reviewFile, "utf8"), evidence);
	assert.deepEqual(await trash(), []);
});

for (const first of ["A", "B"]) test(`restoring ${first} first defers the shared chain without losing its snapshot`, async () => {
	fixture();
	const a = await remove("A"), b = await remove("B");
	assert.deepEqual((await trash()).map((m) => m.mutationId), [b.mutationId, a.mutationId]);
	const [one, two] = first === "A" ? [a, b] : [b, a];
	assert.equal((await recover(one.mutationId)).skippedChains, 0);
	assert.deepEqual(chainIds(), [first === "A" ? single : "arg_bc"]);
	assert.equal(graphStore.readPositions()[shared], undefined);
	const second = await recover(two.mutationId);
	assert.equal(second.skippedChains, 0);
	assert.ok(second.restoredChainIds.includes(shared));
	assert.deepEqual(chainIds(), [shared, single, "arg_bc"].sort());
	assert.deepEqual(graphStore.readPositions()[shared], { x: 8, y: 9 });
});

test("purge rewrites only the chosen mutation and reports permanently missing chain members", async () => {
	fixture();
	const a = await remove("A"), b = await remove("B");
	const prior = readMutations();
	const beforeGraph = current();
	const response = await purge(request, params(b.mutationId));
	assert.equal(response.status, 200);
	assert.ok((await response.json()).graphRevision > 0);
	assert.deepEqual(current(), beforeGraph);
	assert.deepEqual(readMutations(), prior.filter((row) => row.id !== b.mutationId));
	assert.doesNotMatch(fs.readFileSync(LEDGER_FILES.mutations, "utf8"), /Statement B/);
	assert.equal((await restore(request, params(b.mutationId))).status, 404);
	const receipt = await recover(a.mutationId);
	assert.equal(receipt.skippedChains, 1);
	assert.deepEqual(chainIds(), [single]);
});

test("restoring an argument brings back its trashed members and its saved position", async () => {
	fixture();
	const argument = await remove(shared);
	const a = await remove("A");
	assert.deepEqual((await trash()).find((m) => m.kind === "argument")?.nodes.map((n) => n.name), ["Title A", "Title B", "Title C"]);
	const receipt = await recover(argument.mutationId);
	assert.deepEqual(receipt.restoredNodeIds, ["A"]);
	assert.deepEqual(receipt.restoredChainIds.sort(), [shared, single].sort());
	assert.deepEqual(graphStore.readPositions()[shared], { x: 8, y: 9 });
	assert.deepEqual(await trash(), []);
	assert.deepEqual(readMutations().filter((row) => row.kind === "restore").map((row) => row.restoredMutationId), [a.mutationId, argument.mutationId]);
});

test("restoring an argument reports a permanently missing endpoint and restores its other member", async () => {
	fixture();
	const argument = await remove(shared);
	const a = await remove("A");
	await remove("B");
	assert.equal((await purge(request, params(a.mutationId))).status, 200);
	const receipt = await recover(argument.mutationId);
	assert.deepEqual(receipt.restoredNodeIds, ["B"]);
	assert.deepEqual(receipt.restoredChainIds, ["arg_bc"]);
	assert.equal(receipt.skippedChains, 1);
	assert.deepEqual((await trash()).map((m) => m.mutationId), [argument.mutationId]);
});

test("restoring a node also closes an argument entry whose chain comes back", async () => {
	fixture();
	await remove(shared);
	const a = await remove("A");
	const receipt = await recover(a.mutationId);
	assert.deepEqual(receipt.restoredChainIds.sort(), [shared, single].sort());
	assert.deepEqual(await trash(), []);
});

test("old deletion records load without positions and history changes at restoration time", async (t) => {
	fixture();
	const deletedAt = Date.parse("2026-02-01T00:00:00.000Z");
	const restoredAt = deletedAt + 100;
	t.mock.timers.enable({ apis: ["Date"], now: deletedAt });
	deleteNodeTraces(graphStore, "A");
	const rows = readMutations().map(({ positions: _positions, ...rest }) => rest);
	graphStore.rewriteLedgers({ mutations: rows });
	const entry = (await trash())[0]!;
	t.mock.timers.setTime(restoredAt);
	await recover(entry.mutationId);
	assert.equal(graphStore.readPositions().A, undefined);
	const { nodes, chains } = current();
	const events = readMutations();
	assert.deepEqual([deletedAt - 1, deletedAt, restoredAt].map((time) => {
		const state = reconstructGraphAtTime(nodes, chains, events, time);
		return [state.nodes.some((n) => n.id === "A"), state.chains.some((c) => c.id === shared)];
	}), [[true, true], [false, false], [true, true]]);
	assert.deepEqual(diffGraphBetween(nodes, chains, events, [], deletedAt, restoredAt).addedNodes.map((n) => n.id), ["A"]);
	assert.equal(graphView().timeline?.events.find((e) => e.subkind === "restoration")?.at, restoredAt);

	const argument = await remove(shared);
	graphStore.rewriteLedgers({ mutations: readMutations().map(({ positions: _positions, ...rest }) => rest) });
	assert.equal((await trash())[0]?.kind, "argument");
	assert.deepEqual((await recover(argument.mutationId)).restoredChainIds, [shared]);
	assert.equal(graphStore.readPositions()[shared], undefined);
});

test("graph deletion sends a word to the notebook trash only", async () => {
	const word = saveWord({ word: "present", lang: "en", meaning: "在场" });
	assert.equal((await deleteNode(request, params(word.id))).status, 200);
	assert.ok(readNotebook().entries.find((e) => e.id === word.id)?.deletedAt);
	assert.deepEqual(await trash(), []);
	const deleted = readMutations().find((m) => m.kind === "delete-node")!;
	assert.equal((await restore(request, params(deleted.id))).status, 404);
	assert.equal((await purge(request, params(deleted.id))).status, 404);
	assert.equal(restoreWord(word.id)?.id, word.id);
	assert.ok(current().nodes.some((n) => n.id === word.id));
});
