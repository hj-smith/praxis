import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";
import { getGraph } from "../src/core/graph.ts";
import { graphAliases, graphEdit } from "../src/core/graph-refactor.ts";
import { graphProposals, validateGraphProposals } from "../src/core/graph-reorganize.ts";
import { footprintIds, graphActivity, graphLevels, graphModeIds } from "../src/core/graph-views.ts";
import { buildDeterministicWalkEpisode, graphRouteWalkCandidates } from "../src/core/audio-walk.ts";
import { reconstructGraphAtTime } from "../src/core/graph-mutations.ts";

const fixture = mkdtempSync(join(tmpdir(), "graph-refactor-"));
process.env.LH_DATA_DIR = fixture;
after(() => rmSync(fixture, { recursive: true, force: true }));
const { graphStore, refactorGraph, undoGraphRefactor } = await import("../src/store/graph.ts");
const { LEDGER_FILES } = await import("../config.ts");
const { POST } = await import("../app/api/graph/refactor/route.ts");
const { POST: createNode } = await import("../app/api/graph/nodes/route.ts");
const { PATCH: updateNode } = await import("../app/api/graph/nodes/[id]/route.ts");
const { audioWalkPostResponse, createAudioWalkService } = await import("../src/server/audio-walk.ts");
const { graphChainTable, graphNodeDetail, graphOverview } = await import("../src/server/graph.ts");
const { reviewView } = await import("../src/server/review.ts");
const { graphLearningStore } = await import("../src/store/graph-learning.ts");

const createdAt = "2026-01-01T00:00:00.000Z";
const node = (id: string, name: string, statement: string, source?: string): GraphNode =>
	({ id, name, statement, createdAt, aliases: [], provenance: source ? [{ chatId: source, messageId: id }] : [] });
const chain = (id: string, premises: string[], conclusion: string): GraphChain =>
	({ id, premises, conclusion, createdAt, provenance: [] });
const a = node("n_a", "Mixture", "Mixture needs heat.", "src_a");
const b = node("n_b", "Mixture", a.statement, "src_b");
const c = node("n_c", "Reaction", "Heat speeds mixture curing.");
const d = node("n_d", "Curing", "Curing needs heat.");
const e = node("n_e", "Product", "The result of curing.");
const first = chain("arg_first", [a.id, b.id], c.id);
const second = chain("arg_second", [c.id], e.id);
const live = () => getGraph(graphStore);

it("renames and clears in place, creates repeated and blank titles, and appends reversible ledger entries", () => {
	for (const item of [a, b, c, d, e]) graphStore.appendNode(item);
	for (const item of [first, second]) graphStore.appendChain(item);
	const before = readFileSync(LEDGER_FILES.nodes, "utf8");
	const edit = refactorGraph([{ kind: "edit", id: a.id, name: "", statement: "" }]);
	assert.deepEqual(live().nodes.find(({ id }) => id === a.id), { ...a, name: "", statement: "" });
	assert.equal(readFileSync(LEDGER_FILES.nodes, "utf8"), before);
	assert.deepEqual(reconstructGraphAtTime(live().nodes, live().chains, graphStore.readMutations!(), Date.parse(createdAt) + 100).nodes
		.find(({ id }) => id === a.id), a);
	undoGraphRefactor(edit.mutationId);
	assert.deepEqual(live().nodes.find(({ id }) => id === a.id), a);
	const added = refactorGraph([graphEdit.parse({ kind: "create" }), { kind: "create", name: a.name, statement: "" }]);
	assert.equal(live().nodes.filter(({ name }) => name === a.name).length, 3);
	assert.equal(live().nodes.filter(({ name }) => name === "").length, 1);
	undoGraphRefactor(added.mutationId);
	assert.equal(live().nodes.length, 5);
	assert.deepEqual(graphStore.readMutations!().map(({ kind }) => kind), ["refactor", "undo-refactor", "refactor", "undo-refactor"]);
});

it("links, disconnects an assertion with multiple premises, and undoes without losing a later unrelated edit", () => {
	const link = refactorGraph([{ kind: "link-premise", from: d.id, to: a.id }]);
	assert(live().chains.some(({ premises, conclusion }) => premises.includes(d.id) && conclusion === a.id));
	const unlink = refactorGraph([{ kind: "unlink", chainId: first.id, premise: b.id }]);
	assert.deepEqual(live().chains.find(({ id }) => id === first.id)?.premises, [a.id]);
	undoGraphRefactor(link.mutationId);
	assert.equal(live().chains.length, 2);
	assert.deepEqual(live().chains.find(({ id }) => id === first.id)?.premises, [a.id]);
	undoGraphRefactor(unlink.mutationId);
	assert.deepEqual(live().chains.find(({ id }) => id === first.id)?.premises, first.premises);
});

it("offers the latest panel edit for undo from the ledger, step by step, and skips source clean-ups", () => {
	const joint = structuredClone(live().chains.find(({ id }) => id === first.id));
	const rename = refactorGraph([{ kind: "edit", id: e.id, name: "Cured product" }]);
	const unlink = refactorGraph([{ kind: "unlink", chainId: first.id }]);
	assert.partialDeepStrictEqual(graphChainTable().lastEdit, { id: unlink.mutationId, kind: "unlink", nodeId: c.id });
	undoGraphRefactor(graphChainTable().lastEdit!.id);
	assert.deepEqual(live().chains.find(({ id }) => id === first.id), joint);
	assert.partialDeepStrictEqual(graphChainTable().lastEdit, { id: rename.mutationId, kind: "edit", nodeId: e.id });
	const cover = refactorGraph([{ kind: "cover", from: d.id, coveredBy: [a.id, b.id] }]);
	assert.equal(graphChainTable().lastEdit, undefined);
	undoGraphRefactor(cover.mutationId);
	undoGraphRefactor(graphChainTable().lastEdit!.id);
	assert.equal(graphChainTable().lastEdit, undefined);
	assert.equal(live().nodes.find(({ id }) => id === e.id)?.name, e.name);
});

it("retains merged IDs, old review events, source assertions and rewired chains until undo", () => {
	const at = Date.now() - 1_000;
	graphLearningStore.add({
		id: "quiz", nodeId: b.id, question: "Why?", options: ["Heat", "Cool"], correctIndex: 0, explanation: "Heat.",
	});
	graphLearningStore.grade(b.id, "quiz", 0, Date.now());
	const merge = refactorGraph([{ kind: "merge", from: b.id, to: a.id }]);
	const { nodes, chains } = live();
	assert(!nodes.some(({ id }) => id === b.id));
	assert.equal(graphAliases(nodes).get(b.id), a.id);
	assert.equal(graphOverview().aliases?.[b.id], a.id);
	assert(nodes.find(({ id }) => id === a.id)?.aliases.includes(b.id));
	assert.deepEqual(nodes.find(({ id }) => id === a.id)?.provenance, [...a.provenance, ...b.provenance]);
	assert.deepEqual(chains.find(({ id }) => id === first.id)?.premises, [a.id]);
	const detail = graphNodeDetail(b.id);
	assert.equal(detail?.node.id, a.id);
	assert(detail.reviewEvents.some((event) => event.nodeId === a.id && event.at >= at));
	assert(reviewView().scheduled.some(({ id, reps }) => id === a.id && reps > 0));
	undoGraphRefactor(merge.mutationId);
	assert.deepEqual(live().nodes.find(({ id }) => id === b.id), b);
	assert.equal(graphOverview().aliases, undefined);
	assert.deepEqual(live().chains.find(({ id }) => id === first.id), first);
	assert(graphNodeDetail(b.id)?.reviewEvents.some((event) => event.nodeId === b.id && event.at >= at));
});

it("decomposes into three child propositions and restores the original graph in one undo", () => {
	const split = refactorGraph([{ kind: "split", id: a.id, children: [a, d, e] }]);
	assert.equal(live().nodes.length, 8);
	assert.equal(live().chains.filter(({ conclusion }) => conclusion === a.id).length, 3);
	undoGraphRefactor(split.mutationId);
	assert.equal(live().nodes.length, 5);
	assert.equal(live().chains.length, 2);
});

it("rejects a missing endpoint atomically and tracks subsequent source appends and raw rewrites", () => {
	const before = live();
	assert.throws(() => refactorGraph([{ kind: "create", name: "Unwritten", statement: "" }, { kind: "merge", from: a.id, to: "missing" }]));
	assert.deepEqual(live(), before);
	const edit = refactorGraph([{ kind: "edit", id: a.id, name: "New title" }]);
	graphStore.appendNode({ ...a, provenance: [{ chatId: "src_new", messageId: "another" }] });
	assert.deepEqual(live().nodes.find(({ id }) => id === a.id)?.provenance.map(({ chatId }) => chatId), ["src_a", "src_new"]);
	assert.throws(() => undoGraphRefactor(edit.mutationId), /later edit/i);
	graphStore.rewriteLedgers({ nodes: graphStore.readNodes().filter((n) => n.provenance[0]?.chatId !== "src_new") });
	undoGraphRefactor(edit.mutationId);
	assert.deepEqual(live().nodes.find(({ id }) => id === a.id), a);
});

it("checks model tuples, keeps proposals read-only, and applies all suggestions with one undo", async () => {
	const before = live();
	const candidates = graphProposals(before.nodes, before.chains, false);
	assert(candidates.some(({ kind }) => kind === "merge"));
	const [valid] = candidates;
	assert.deepEqual(validateGraphProposals([{ ...valid, to: "missing" }, valid, valid], [valid!, valid!, valid!]), [valid]);
	assert.deepEqual(validateGraphProposals({ edits: candidates }, candidates), []);
	assert.deepEqual(live(), before);
	async function post(body: unknown) {
		const res = await POST(new Request("http://local/api/graph/refactor", { method: "POST", body: JSON.stringify(body) }));
		assert.equal(res.status, 200, await res.clone().text());
		return res.json();
	}
	await post({ edits: candidates });
	assert.notDeepEqual(live(), before);
	await post({ action: "undo" });
	assert.deepEqual(live().nodes.toSorted((a, b) => a.id.localeCompare(b.id)), before.nodes.toSorted((a, b) => a.id.localeCompare(b.id)));
	assert.deepEqual(live().chains.toSorted((a, b) => a.id.localeCompare(b.id)), before.chains.toSorted((a, b) => a.id.localeCompare(b.id)));
});

it("proposes cross-source bridges between connected propositions and links an isolated point", () => {
	const left = node("n_left", "Mixture heating", "Control mixture temperature during heating.", "src_1");
	const right = node("n_right", "Temperature effects", "Mixture temperature affects the final result.", "src_2");
	const isolated = node("n_alone", "Pyrolysis", "Pyrolysis requires oxygen restrictions.");
	const related = node("n_related", "Oxygen restrictions", "Check oxygen restrictions in pyrolysis.");
	const proposals = graphProposals(
		[left, right, isolated, related, e],
		[chain("arg_left", [left.id], e.id), chain("arg_right", [right.id], e.id), chain("arg_related", [related.id], e.id)],
		false,
	);
	assert(proposals.some(({ kind, from, to }) => kind === "bridge" && from === left.id && to === right.id));
	assert(proposals.some(({ kind, from, to }) => kind === "link-premise" && from === isolated.id && to === related.id));
});

it("creates and updates through node routes and undoes both operations through the shared ledger", async () => {
	const created = await createNode(new Request("http://local/api/graph/nodes", {
		method: "POST", body: JSON.stringify({ statement: "Still the same ID." }),
	}));
	assert.equal(created.status, 201);
	const { focus: id, mutationId } = await created.json();
	const updated = await updateNode(new Request("http://local/api/graph/nodes/" + id, {
		method: "PATCH", body: JSON.stringify({ name: "In-place" }),
	}), { params: Promise.resolve({ id }) });
	assert.equal(updated.status, 200);
	assert.equal(graphNodeDetail(id)?.node.statement, "Still the same ID.");
	undoGraphRefactor();
	assert.equal(graphNodeDetail(id)?.node.name, "");
	assert.equal(graphNodeDetail(id)?.node.statement, "Still the same ID.");
	undoGraphRefactor(mutationId);
	assert.equal(graphNodeDetail(id), null);
});

it("builds a bounded upstream tree, two-hop neighbors, source sets and memory sets without writes", () => {
	const lines = Array.from({ length: 175 }, (_, i) => chain(`edge${i}`, [String(i)], String(i + 1)));
	assert.equal(graphLevels(lines, "175", "tree").size, 150);
	assert.deepEqual([...graphLevels(lines, "10", "local").keys()].sort(), ["10", "11", "12", "8", "9"]);
	const levels = graphLevels([first, second], c.id, "tree");
	assert.deepEqual([...levels], [[c.id, 0], [a.id, 1], [b.id, 1]]);
	assert.deepEqual([...graphModeIds([a,b,c], "sources", levels, "src_b", new Map(), () => "stable")!], [b.id]);
	assert.deepEqual([...graphModeIds([a,b,c], "memory", levels, undefined, new Map(), (id) => id === c.id ? "due" : "stable")!], [c.id]);
});

it("uses review and session timestamps for inclusive 7- and 30-day footprints", () => {
	const now = Date.parse("2026-01-31");
	const taught = { ...a, provenance: [{ chatId: "session", messageId: "message" }] };
	const events = [
		{ nodeId: b.id, chatId: "practice", concludeCallId: "review", grade: 1 as const, rung: null, at: Date.parse("2026-01-01") },
		{ nodeId: c.id, chatId: "practice", concludeCallId: "later", grade: 1 as const, rung: null, at: now + 1 },
	];
	const activities = graphActivity([taught, b, c], { events, sessions: { session: { createdAt: "2026-01-24" } } }, now);
	assert.deepEqual(footprintIds(activities, 7, now), new Set([a.id]));
	assert.deepEqual(footprintIds(activities, 30, now), new Set([a.id,b.id]));
	assert.equal(footprintIds(activities, 0, now), null);
});

it("passes ordered station titles and propositions through the walk API and produces matching checkpoints", async () => {
	const stations = [b.id, a.id, c.id, e.id];
	const candidates = graphRouteWalkCandidates(stations, [a, b, c, d, e], [first, second]);
	assert.deepEqual(candidates.map(({ id }) => id), stations);
	assert.deepEqual(candidates[0]?.conclusion, { id: b.id, name: b.name, statement: b.statement });
	const service = createAudioWalkService({
		chatStore: {} as never,
		graphStore, settingsStore: { readSettings: () => null },
		generateEpisodeWithModel: async ({ candidates, locale }) => buildDeterministicWalkEpisode({ candidates, locale }),
	});
	const response = await audioWalkPostResponse(new Request("http://local/api/walk", {
		method: "POST", body: JSON.stringify({ action: "plan", locale: "en", routeIds: stations, fast: true }),
	}), service);
	assert.equal(response.status, 200, await response.clone().text());
	const { episode } = await response.json();
	assert.deepEqual(episode.segments.filter((s: { kind: string }) => s.kind === "checkpoint")
		.map((s: { targetNodeIds: string[] }) => s.targetNodeIds[0]), stations);
});
