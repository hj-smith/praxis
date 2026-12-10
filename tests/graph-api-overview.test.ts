import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import type { GraphNode, GraphSnapshot } from "../src/core/contracts.ts";
import { memoryAtTime, memoryBand, type TerrainGraphSnapshot } from "../src/core/graph-terrain.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { GraphHistoryView, GraphNodeDetail, GraphOverview } from "../app/api/graph/contract.ts";

const fixture = mkdtempSync(join(tmpdir(), "lh-graph-overview-"));
process.env.LH_DATA_DIR = fixture;
after(() => rmSync(fixture, { recursive: true, force: true }));

const { GET: getGraph } = await import("../app/api/graph/route.ts");
const { GET: getNode } = await import("../app/api/graph/nodes/[id]/detail/route.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { chatStore } = await import("../src/store/chats.ts");

it("serves canvas geometry first and fetches statement, exact provenance and review evidence by ID", async () => {
	const chat = chatStore.createChat("会话中的出处");
	const practice = chatStore.createChat("练习", "practice");
	const node: GraphNode = {
		id: "n_a", name: "相变", statement: "完整命题含有纳米晶化标志。", aliases: ["旧术语"],
		createdAt: chat.createdAt, provenance: [{ chatId: chat.id, messageId: "exact-source-passage" }],
	};
	const gone = { ...node, id: "n_gone", name: "已删除", statement: "仅供历史重放的原始正文。" };
	const other = { ...node, id: "n_b", name: "前提", statement: "另一个前提。" };
	const conclusion = { ...node, id: "n_c", name: "结论", statement: "另一条命题。" };
	for (const entry of [node, other, conclusion]) graphStore.appendNode(entry);
	graphStore.appendChain({ id: "arg_test", premises: [node.id, other.id], conclusion: conclusion.id,
		createdAt: chat.createdAt, provenance: node.provenance });
	graphStore.writePositions({ [node.id]: { x: 10, y: 20 } });
	assert.ok(graphStore.appendMutation);
	graphStore.appendMutation({ id: "mut_gone", kind: "delete-node", at: new Date().toISOString(), deletedNodes: [gone], deletedNodeLines: [gone] });
	const time = Date.now() - 1;
	const tools = [
		{ id: "question", name: "problem", arguments: { target: [node.id], mode: "recall", statement: "练习题原文" } },
		{ id: "grade", name: "conclude", arguments: { outcome: "solved", rung: "R0" } },
	];
	chatStore.saveMessages(practice.id, tools.flatMap((call) => [
		{ id: call.id, role: "assistant", timestamp: time, content: [{ type: "toolCall", ...call }] },
		{ id: `${call.id}-result`, role: "toolResult", timestamp: time, toolCallId: call.id, toolName: call.name, content: [], isError: false },
	]) as LhMessage[]);

	const graph = (query = "") => getGraph(new Request(`http://local/api/graph${query}`));
	const detail = (id: string) => getNode(new Request(`http://local/api/graph/nodes/${id}/detail`), { params: Promise.resolve({ id }) });
	const legacy = await (await graph()).json() as TerrainGraphSnapshot;
	const overviewResponse = await graph("?view=overview");
	assert.equal(overviewResponse.status, 200);
	const overviewText = await overviewResponse.text();
	for (const value of [node.statement, node.aliases[0]!, "exact-source-passage", gone.statement, "epistemic", "timeline", "propositions"]) {
		assert.ok(!overviewText.includes(value), value);
	}
	const overview = JSON.parse(overviewText) as GraphOverview;
	assert.deepEqual(overview.nodes.map(({ id }) => id), legacy.nodes.map(({ id }) => id));
	for (const key of ["edges", "impLinks", "logicalEdges", "positions", "clusters", "sessions", "fileSources"] as const) {
		assert.deepEqual(overview[key], legacy[key], key);
	}
	assert.deepEqual(overview.nodes[0]?.sourceIds, [chat.id]);
	const expectedMemory = memoryAtTime(legacy.propositions, legacy.terrain, overview.at, true).get(node.id);
	assert.ok(expectedMemory && expectedMemory.reps > 0);
	assert.deepEqual(overview.memories[node.id], { reps: expectedMemory.reps, due: expectedMemory.due,
		retrievability: expectedMemory.retrievability, state: expectedMemory.state, routing: expectedMemory.routing,
		stability: expectedMemory.stability, lastReview: expectedMemory.lastReview, lastAnswerCorrect: true, band: memoryBand(expectedMemory, overview.at) });
	assert.deepEqual(Object.keys(overview.memories), [node.id]);

	const loaded = await (await detail(node.id)).json() as GraphNodeDetail;
	assert.deepEqual(loaded.node, node);
	assert.deepEqual(loaded.epistemic, legacy.epistemic?.[node.id]);
	assert.deepEqual(loaded.reviewEvents, legacy.terrain.events.filter(({ nodeId }) => nodeId === node.id));
	assert.ok(loaded.reviewEvents.length > 0);
	assert.deepEqual((await (await detail("arg_test")).json()).node, legacy.nodes.find(({ id }) => id === "arg_test"));
	assert.deepEqual((await (await detail(gone.id)).json()).node, gone);
	assert.equal((await detail("n_missing")).status, 404);

	const search = async (query: string) => (await graph(`?view=search&q=${encodeURIComponent(query)}`)).json();
	assert.deepEqual(await search(" 纳米晶化 "), { ids: [node.id] });
	assert.deepEqual(await search("历史重放"), { ids: [gone.id] });
	assert.deepEqual(await search("找不到"), { ids: [] });

	const history = await (await graph("?view=history")).json() as GraphHistoryView;
	assert.deepEqual(history.timeline, legacy.timeline);
	assert.deepEqual(history.terrain, legacy.terrain);
	assert.deepEqual(history.mutations[0]?.deletedNodes?.[0], {
		id: gone.id, name: gone.name, createdAt: gone.createdAt, sourceIds: [chat.id],
	});
	assert.ok(!JSON.stringify(history).includes(gone.statement));

	const table = await (await graph("?view=chains")).json() as Pick<GraphSnapshot, "propositions" | "chains">;
	assert.deepEqual(table, { propositions: legacy.propositions, chains: legacy.chains });
	assert.deepEqual(legacy.nodes[0], node);
	assert.deepEqual(legacy.propositions[0], node);
});
