import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeIndirectGlow, graphConfusions } from "../src/core/graph-learning.ts";
import { computeGraphNextSteps, computeGraphRoute, graphProbeCandidates, nextGraphProbe } from "../src/core/graph-route.ts";
import { matchGraphSource } from "../src/core/graph-source-anchor.ts";
import { computeNodeLearnStates, memoryAtTime, type NodeLearnMemory } from "../src/core/graph-terrain.ts";
import { reviewSnapshotFromEvents } from "../src/core/review.ts";
import type { GraphNode } from "../src/core/contracts.ts";
import { createGraphLearningStore } from "../src/store/graph-learning.ts";
import { createGraphNotes } from "../src/server/graph-notes.ts";

const nodes = (...ids: string[]): GraphNode[] => ids.map((id) => ({
	id, name: id, statement: id, createdAt: "2026-01-01T00:00:00Z", aliases: [], provenance: [],
}));
const chain = (conclusion: string, ...premises: string[]) => ({ id: "arg_" + conclusion, conclusion, premises });
const now = Date.parse("2026-11-28T00:00:00Z");

test("FIRe takes the shortest strong path, terminates on cycles, and stops at four hops", () => {
	const graph = nodes("top", "a", "b", "c", "d", "e", "unrelated");
	const chains = [chain("top", "a", "a"), chain("a", "b"), chain("b", "top", "c"), chain("c", "d"), chain("d", "e")];
	const glow = computeIndirectGlow(graph, chains, new Map([["top", 1]]));
	assert.deepEqual([...glow.keys()], ["a", "b", "c", "d"]);
	assert.equal(glow.get("a"), 0.72);
	assert.ok(glow.get("d")! < glow.get("c")!);
	assert.ok(!glow.has("top") && !glow.has("e"));
	assert.equal(computeIndirectGlow(graph, chains, new Map([["top", 1], ["a", 0.1]])).get("a"), 0.72);
});

test("5,000-node pure FIRe propagation stays below 30 ms", () => {
	const graph = Array.from({ length: 5000 }, (_, i) => ({ id: String(i) }));
	const chains = graph.slice(8).map(({ id }, i) => chain(id, ...Array.from({ length: 8 }, (_, j) => String(i + j))));
	const seeds = new Map(graph.filter((_, i) => i % 5 === 0).map(({ id }) => [id, 1]));
	for (let i = 0; i < 5; i++) computeIndirectGlow(graph, chains, seeds);
	const start = performance.now();
	const glow = computeIndirectGlow(graph, chains, seeds);
	const elapsed = performance.now() - start;
	assert.ok(glow.size > 3900);
	console.log("FIRe 5k / 39,936 premise edges: " + elapsed.toFixed(2) + " ms");
	assert.ok(elapsed < 30, "FIRe took " + elapsed.toFixed(2) + " ms");
});

test("a real correct graph-quiz event lights premises and skips covered route stops; self-marking does not", () => {
	const graph = nodes("base", "mid", "top");
	const chains = [chain("top", "mid"), chain("mid", "base")];
	const seen = computeNodeLearnStates(graph, chains, new Map(), new Set(["top"]), now);
	assert.equal(seen.get("top")!.stage, "seen");
	assert.equal(seen.get("mid")!.indirectGlow ?? 0, 0);
	const event = { nodeId: "top", chatId: "graph-quiz:1", concludeCallId: "1", source: "graph-quiz", correct: true, at: now, grade: 3 } as const;
	const memories = memoryAtTime(graph, { sessions: {}, events: [event] }, now, true);
	const states = computeNodeLearnStates(graph, chains, memories, new Set(), now);
	assert.equal(states.get("top")!.stage, "lit");
	assert.notEqual(states.get("mid")!.stage, "lit");
	assert.equal(states.get("mid")!.indirectGlow, 0.72);
	assert.deepEqual(computeGraphRoute("top", graph, chains, states).stations, []);
	const missed = memoryAtTime(graph, { sessions: {}, events: [event, { ...event, at: now + 1, concludeCallId: "2", grade: 1, correct: false }] }, now + 2, true);
	assert.equal(computeNodeLearnStates(graph, chains, missed, new Set(), now + 2).get("mid")!.indirectGlow ?? 0, 0);
});

test("next-step review covers multiple due prerequisites only once and reduces redundant recommendations", () => {
	const graph = nodes("a", "b", "c", "top", "other", "independent");
	const chains = [chain("top", "a", "b", "c"), chain("other", "b", "c")];
	const memory: NodeLearnMemory = { reps: 2, due: "2026-11-27", state: "review", routing: "recall", stability: 3 };
	const memories = new Map(graph.map(({ id }) => [id, memory]));
	const states = computeNodeLearnStates(graph, chains, memories, new Set(), now);
	const result = computeGraphNextSteps({ nodes: graph, chains, states });
	assert.deepEqual(result, [
		{ id: "top", covered: 3, reason: "review" },
		{ id: "other", covered: 0, reason: "review" },
		{ id: "independent", covered: 0, reason: "review" },
	]);
});

test("diagnostic bisects depth in opposite directions and stops after three to five distinct questions", () => {
	const graph = nodes(...Array.from({ length: 31 }, (_, i) => String(i)));
	const chains = graph.slice(1).map(({ id }, i) => chain(id, String(i)));
	const candidates = graphProbeCandidates(graph, chains);
	const middle = nextGraphProbe(candidates, [])!;
	assert.equal(middle.depth, 15);
	assert.ok(nextGraphProbe(candidates, [{ id: middle.id, correct: true }])!.depth > middle.depth);
	assert.ok(nextGraphProbe(candidates, [{ id: middle.id, correct: false }])!.depth < middle.depth);
	for (const pool of [candidates, candidates.slice(0, 3)]) {
		const answers = [];
		let probe;
		while ((probe = nextGraphProbe(pool, answers))) answers.push({ id: probe.id, correct: probe.depth < 20 });
		assert.ok(answers.length >= 3 && answers.length <= 5);
		assert.equal(new Set(answers.map(({ id }) => id)).size, answers.length);
	}
});

test("twins resolve either orientation, ignore deleted nodes and preserve one graded encounter", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graph-twins-"));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	const graph = nodes("a", "b", "c");
	const learning = createGraphLearningStore(path.join(dir, "quizzes.json"));
	learning.add({ id: "compare", nodeId: "b", contrastId: "a", question: "Compare", options: ["A", "B", "C"], correctIndex: 1, explanation: "B" });
	const answer = learning.grade("b", "compare", 0, now)!;
	assert.equal(learning.grade("b", "compare", 1, now + 1)?.selectedIndex, 0);
	assert.equal(learning.events().length, 1);
	assert.deepEqual(answer.event.confusionPair, ["b", "a"]);
	const snapshot = reviewSnapshotFromEvents(graph, [], learning.events(), now);
	assert.deepEqual(graphConfusions(graph, [...snapshot.confusionPairs, { a: "b", b: "missing", count: 8 }], "b"), [graph[0]]);
	assert.deepEqual(graphConfusions(graph, snapshot.confusionPairs, "c"), []);
	learning.add({ id: "success", nodeId: "b", contrastId: "a", question: "Compare", options: ["A", "B", "C"], correctIndex: 1, explanation: "B" });
	assert.equal(learning.grade("b", "success", 1, now + 2)?.event.correct, true);
});

test("old source matching uses aliases and statement terms, returns heading and exact range", () => {
	const target = "样品升温后，支化程度随保温时间而增长。";
	const passages = [
		{ page: 1, paragraph: 0, heading: "制样", text: "另做低温对照，称量样品。" },
		{ page: 2, paragraph: 4, heading: "反应动力学", text: target },
	];
	const anchor = matchGraphSource({ name: "链结构变化", aliases: ["支化程度"], statement: "保温时间决定支化程度。" }, passages)!;
	assert.equal(anchor.heading, "反应动力学");
	assert.equal(anchor.page, 2);
	assert.equal(anchor.paragraph, 4);
	assert.equal(target.slice(anchor.offset, anchor.offset + anchor.length), "支化程度");
	assert.equal(matchGraphSource({ name: "膨胀系数", aliases: [], statement: "纯铁密度" }, passages), undefined);
});

test("notes store round-trips free text, multiple pins, clearing and restoration", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graph-notes-"));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	const file = path.join(dir, "notes.json");
	const notes = createGraphNotes(file);
	assert.deepEqual(notes.get("one"), { text: "", pins: [] });
	notes.put("one", { text: "  原文\n第二行  ", pins: ["core", "question", "question"] });
	notes.put("two", { text: "另一个节点", pins: ["verify"] });
	assert.deepEqual(createGraphNotes(file).get("one"), { text: "  原文\n第二行  ", pins: ["core", "question"] });
	assert.deepEqual(notes.pins(), { one: ["core", "question"], two: ["verify"] });
	notes.put("one", { text: "", pins: ["core"] });
	assert.deepEqual(notes.get("one"), { text: "", pins: ["core"] });
	notes.put("one", { text: "正文", pins: [] });
	assert.deepEqual(notes.pins(), { two: ["verify"] });
	notes.put("one", { text: "", pins: [] });
	notes.delete("two");
	assert.deepEqual(notes.pins(), {});
	const reopened = createGraphNotes(file);
	assert.deepEqual(reopened.get("one"), { text: "", pins: [] });
	assert.deepEqual(reopened.restore("one", reopened.trash("one")[0]!.id), { text: "正文", pins: [] });
	assert.deepEqual(reopened.restore("two", reopened.trash("two")[0]!.id), { text: "另一个节点", pins: ["verify"] });
	assert.deepEqual(reopened.trash("two"), []);
});
