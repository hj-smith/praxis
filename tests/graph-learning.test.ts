import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { quoteFilePath } from "../src/core/file-paths.ts";
import type { GraphNode } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { buildSessionTree } from "../src/core/session-folders.ts";
import { nodeSessionRequest, sourceSessionRequest } from "../components/graph-learning.tsx";

const fixture = mkdtempSync(join(tmpdir(), "lh-learn-graph-"));
process.env.LH_DATA_DIR = fixture;
after(() => rmSync(fixture, { recursive: true, force: true }));

const { graphStore } = await import("../src/store/graph.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { GET: readContext } = await import("../app/api/graph/learn/route.ts");
const { GET: listSessions, POST: startSession } = await import("../app/api/chats/route.ts");
const endpoint = "http://local/api";
const ids = (result: { propositions: { id: string }[] }) => result.propositions.map(({ id }) => id);
async function read(query = "") {
	const result = await readContext(new Request(`${endpoint}/graph/learn${query}`));
	assert.equal(result.status, 200);
	return result.json();
}
async function start(body: ReturnType<typeof sourceSessionRequest> | ReturnType<typeof nodeSessionRequest>) {
	const result = await startSession(new Request(`${endpoint}/chats`, { method: "POST", body: JSON.stringify(body) }));
	assert.equal(result.status, 200);
	const { id } = await result.json() as { id: string };
	return chatStore.getChat(id)!;
}
const at = "2026-11-12T00:00:00.000Z";
function addNode(id: string, sourceId: string, name = id) {
	const node: GraphNode = { id, name, statement: `命题 ${id}`, aliases: [], createdAt: at,
		provenance: [{ chatId: sourceId, messageId: "" }] };
	graphStore.appendNode(node);
	return node;
}

it("starts teaching with evidenced weak prerequisites and practice with only the target", async () => {
	const weak = addNode("n_weak", "src_node");
	const unknown = addNode("n_unknown", "src_node");
	const target = addNode("n_target", "src_node");
	graphStore.appendChain({ id: "arg_target", premises: [weak.id, unknown.id], conclusion: target.id,
		createdAt: at, provenance: target.provenance });
	assert.deepEqual(ids(await read("?node=n_target&mode=teach")), ["n_target"]);
	const practice = chatStore.createChat("旧练习", "practice");
	chatStore.saveMessages(practice.id, [
		{ id: "q", role: "assistant", timestamp: Date.parse(at), content: [{ type: "toolCall", id: "q", name: "problem",
			arguments: { target: [weak.id], mode: "recall", statement: "前置题" } }] },
		{ id: "q-result", role: "toolResult", timestamp: Date.parse(at), toolCallId: "q", toolName: "problem", content: [], isError: false },
		{ id: "g", role: "assistant", timestamp: Date.parse(at), content: [{ type: "toolCall", id: "g", name: "conclude",
			arguments: { outcome: "solved", rung: "R0" } }] },
		{ id: "g-result", role: "toolResult", timestamp: Date.parse(at), toolCallId: "g", toolName: "conclude", content: [], isError: false },
	] as LhMessage[]);
	const teach = await read("?node=n_target&mode=teach");
	const drill = await read("?node=n_target&mode=practice");
	assert.deepEqual(ids(teach), ["n_target", "n_weak"]);
	assert.deepEqual(ids(drill), ["n_target"]);
	for (const [mode, context] of [["teach", teach], ["practice", drill]] as const) {
		const session = await start(nodeSessionRequest(mode, context.propositions, "测试"));
		assert.equal(session.kind, mode === "practice" ? "practice" : undefined);
		assert.deepEqual((session.messages[0] as { details: { propositions: unknown } }).details.propositions,
			context.propositions);
	}
	const selected = [weak, target].map(({ id, name, statement }) => ({ id, name, statement }));
	const multi = await start(nodeSessionRequest("practice", selected, "多选"));
	assert.deepEqual((multi.messages[0] as { details: { propositions: unknown } }).details.propositions, selected);
});

it("counts only lessons started from the source as its lesson and always lists recent sources", async () => {
	const attachments = join(fixture, "attachments", "2026-11-12");
	mkdirSync(attachments, { recursive: true });
	const original = join(attachments, "材料报告.html");
	const same = join(attachments, "材料报告 (3).html");
	const different = join(attachments, "材料报告 (4).html");
	for (const [file, contents] of [[original, "same"], [same, "same"], [different, "different"]]) {
		writeFileSync(file!, contents!);
	}
	const existing = chatStore.createChat("无法靠标题找到");
	chatStore.saveMessages(existing.id, [{ id: "user", role: "user",
		content: `请讲这一段。\n来源："${original}" · 第 2 节`, timestamp: Date.parse(at) }]);
	const other = chatStore.createChat("带附件");
	chatStore.saveMessages(other.id, [{ id: "user2", role: "user",
		content: `请读 ${quoteFilePath(join(attachments, "别的资料.pdf"))}`, timestamp: Date.parse(at) }]);
	for (const [id, filePath] of [["src_same", same], ["src_different", different], ["src_relative", "只存图谱.md"]]) {
		graphStore.upsertSource({ id: id!, filePath: filePath!, importedAt: at });
		addNode(`n_${id}`, id!);
	}
	const resumed = await read("?source=src_same");
	// A chat that only asked about one passage of the file is not a lesson on the whole source.
	assert.equal(resumed.previousSessionId, undefined);
	assert.equal(resumed.attachment, same);
	assert.deepEqual(ids(resumed), ["n_src_same"]);
	assert.deepEqual((await read()).sources.map(({ id }: { id: string }) => id).sort(), ["src_different", "src_relative", "src_same"]);

	const lessons = await read("?source=src_different");
	assert.equal(lessons.previousSessionId, undefined);
	const created = await start(sourceSessionRequest(lessons, "资料会话"));
	const marker = (created.messages[0] as { details: { propositions: unknown; lessonSourceId: string } }).details;
	assert.deepEqual(marker.propositions, lessons.propositions);
	assert.equal(marker.lessonSourceId, "src_different");
	assert.equal((await read("?source=src_different")).previousSessionId, undefined);
	chatStore.saveMessages(created.id, [...created.messages,
		{ id: "opening", role: "user", content: "请讲这份资料", timestamp: Date.parse(at) }]);
	assert.equal((await read("?source=src_different")).previousSessionId, created.id);
	assert.equal((await read("?source=src_relative")).attachment, undefined);
	assert.equal((await read()).sources.length, 3);
	const { chats } = await (await listSessions()).json();
	assert.deepEqual(chats.find(({ id }: { id: string }) => id === existing.id).fileNames, ["材料报告.html"]);
	assert.deepEqual(buildSessionTree(chats, undefined, { query: "材料报告.html" }).map((entry) =>
		entry.type === "session" && entry.session.id), [existing.id]);
});

it("orders a large source by prerequisite level and limits the standard first batch to four of its own propositions", async () => {
	const id = "src_large";
	graphStore.upsertSource({ id, filePath: "长资料.md", importedAt: at });
	const conclusion = addNode("n_00_conclusion", id);
	const foundation = addNode("n_01_foundation", id);
	for (let n = 0; n < 23; n++) addNode(`n_extra_${n}`, id);
	graphStore.appendChain({ id: "arg_large", premises: [foundation.id], conclusion: conclusion.id,
		createdAt: at, provenance: foundation.provenance });
	const lesson = await read("?source=src_large");
	assert.equal(lesson.total, 25);
	assert.equal(lesson.propositions.length, 4);
	assert.equal(ids(lesson).includes(conclusion.id), false);
	assert.equal(ids(lesson).includes(foundation.id), true);
	assert.equal(ids(lesson).includes("n_target"), false);
});

it("grades a graph quiz once, persists self-assessment separately and verifies a previously missed node", async () => {
	const { graphLightAction } = await import("../src/server/graph-learning.ts");
	const { POST } = await import("../app/api/graph/learn/route.ts");
	const { graphNodeDetail, graphOverview } = await import("../src/server/graph.ts");
	const { graphLearningStore, createGraphLearningStore } = await import("../src/store/graph-learning.ts");
	const { reviewView } = await import("../src/server/review.ts");
	const { computeNodeLearnStates } = await import("../src/core/graph-terrain.ts");
	const premise = addNode("n_quiz_premise", "src_quiz", "直接前提");
	const node = addNode("n_quiz_target", "src_quiz", "待测知识点");
	graphStore.upsertSource({ id: "src_quiz", importedAt: at, filePath: "资料.md" });
	graphStore.appendChain({ id: "arg_quiz", premises: [premise.id], conclusion: node.id, createdAt: at, provenance: node.provenance });
	const post = (data: object) => POST(new Request(endpoint + "/graph/learn", {
		method: "POST", body: JSON.stringify({ nodeId: node.id, ...data }),
	}));
	const stage = () => {
		const overview = graphOverview();
		return computeNodeLearnStates([node, premise], overview.chains, new Map(Object.entries(overview.memories)),
			new Set(overview.selfKnownIds), overview.at).get(node.id)?.stage;
	};
	assert.equal((await post({ action: "known", known: true })).status, 200);
	assert.equal(stage(), "seen");
	assert.deepEqual(createGraphLearningStore(join(fixture,"graph","learning.json")).knownIds(), [node.id]);
	assert.deepEqual(graphLearningStore.events(), []);

	let checked = 0;
	const generate = async (_prompt: string, content: string) => {
		const { premises, sources, node: context } = JSON.parse(content);
		assert.equal(premises[0].name, premise.name);
		assert.equal(context.statement, node.statement);
		assert.deepEqual(sources, ["资料.md"]);
		checked++;
		return JSON.stringify({ question: "哪项是直接前提？".repeat(100), options: ["甲".repeat(301), "乙", "丙"], correctIndex: 1, explanation: "乙对应直接前提。".repeat(100) });
	};
	const quiz = async () => {
		const item = await graphLightAction({ action: "quiz", nodeId: node.id }, new AbortController().signal, generate);
		assert(item && "id" in item);
		assert.equal("correctIndex" in item,false);
		assert.equal("explanation" in item,false);
		return item.id;
	};
	const missed = await quiz();
	const wrong = await post({ action: "answer", quizId: missed, selectedIndex: 0 });
	assert.equal(wrong.status, 200);
	assert.equal((await wrong.json()).event.grade, 1);
	assert.equal(stage(), "seen");
	assert.equal((await post({ action: "known", known: false })).status, 200);
	assert.equal(stage(), "fog");
	const id = await quiz();
	const input = { action: "answer", quizId: id, selectedIndex: 1 };
	const response = await post(input);
	assert.equal(response.status, 200);
	const scored = await response.json();
	assert.equal(scored.event.correct, true);
	assert.equal(scored.event.grade, 3);
	assert.deepEqual(await (await post({ ...input, selectedIndex: 2 })).json(), scored);
	assert.equal((await post({ ...input, nodeId: premise.id })).status, 404);
	assert.equal(graphNodeDetail(node.id)?.reviewEvents.length, 2);
	assert.equal(reviewView().events.filter((event) => event.nodeId === node.id).length, 2);
	assert.equal(stage(), "lit");
	assert.equal(checked, 2);
});

it("deduplicates adjacent propositions and ignores self-edges", async () => {
	const { graphNeighbors } = await import("../src/core/graph-learning.ts");
	assert.deepEqual(graphNeighbors([
		{ premises: ["a","b","b"], conclusion: "c" },
		{ premises: ["b"], conclusion: "c" },
		{ premises: ["c","d"], conclusion: "e" },
		{ premises: ["c"], conclusion: "c" },
	], "c"), { premises: ["a","b"], conclusions: ["e"] });
});

it("round-trips the graph journey with per-trip state and a node-only fallback", async () => {
	const { graphReturnHref, parseGraphJourney, readGraphReturn } = await import("../lib/graph-journey.ts");
	const journey = parseGraphJourney({ fromGraphNode: "n_x", fromGraphName: "目标 & 依据", graphTrip: "test_1" });
	assert(journey);
	assert.equal(parseGraphJourney({ fromGraphNode: ["n_a","n_b"], fromGraphName: "目标", graphTrip: "test_1" }), null);
	assert.equal(parseGraphJourney({ fromGraphNode: "n_x", fromGraphName: "目标", graphTrip: "../test" }), null);
	const view = { query: "依据", filters: { source: "src_1", language: "", status: "due" },
		folders: ["folder1"], terrain: true, perspective: false, camera: { x: 20, y: -35, k: 1.2 } };
	const url = new URL(graphReturnHref(journey), "https://test.local");
	assert.deepEqual(readGraphReturn(url.search, { getItem: (key) => key.endsWith("test_1") ? JSON.stringify(view) : null }), { id: "n_x", view });
	assert.deepEqual(readGraphReturn(url.search, { getItem: () => "{bad" }), { id: "n_x", view: null });
});

it("accepts long node IDs and user questions at the route boundary", async () => {
	const { graphLightInput } = await import("../src/server/graph-learning.ts");
	const input = { action: "ask", nodeId: "node-".repeat(60), question: "请再解释".repeat(600) };
	assert.deepEqual(graphLightInput.parse(input), input);
});

it("uses the library name, HTML title, first h1 and filename in that order across source study and graph views", async () => {
	const file = join(fixture, "Theory report v1.10 (3).html");
	const sourceId = "src_readable_name";
	const libraries = join(fixture, "recall", "libraries.json");
	mkdirSync(join(fixture, "recall"), { recursive: true });
	writeFileSync(file, "<html><head><title>Thermal &amp; optical study</title></head><body><h1>First chapter</h1></body></html>");
	graphStore.upsertSource({ id: sourceId, filePath: file, importedAt: "2026-12-07T00:00:00.000Z" });
	addNode("n_readable_name", sourceId);
	const { sourceDisplayName } = await import("../src/server/source-name.ts");
	assert.equal(sourceDisplayName(file), "Thermal & optical study");
	const headingOnly = join(fixture, "heading (2).htm");
	writeFileSync(headingOnly, "<html><head><title> </title></head><body><svg><title>Figure name</title></svg><h1>Report <em>heading</em></h1><h1>Later chapter</h1></body></html>");
	assert.equal(sourceDisplayName(headingOnly), "Report heading");
	assert.equal(sourceDisplayName("Theory report v1.10 (3).html"), "Theory report v1.10");

	writeFileSync(libraries, JSON.stringify({ roots: [{ id: "renamed", path: file, displayName: "Materials theory", files: [] }] }));
	const { GET } = await import("../app/api/sources/[sourceId]/study/route.ts");
	const { graphOverview } = await import("../src/server/graph.ts");
	const study = await GET(new Request(endpoint + "/sources/" + sourceId + "/study"), { params: Promise.resolve({ sourceId }) });
	assert.equal(study.status, 200);
	assert.equal((await study.json()).name, "Materials theory");
	assert.equal((await read("?source=" + sourceId)).name, "Materials theory");
	assert.deepEqual((await read()).sources.find(({ id }: { id: string }) => id === sourceId), { id: sourceId, name: "Materials theory" });
	const graph = graphOverview();
	assert.equal(graph.fileSourceNames?.[sourceId], "Materials theory");
	assert.equal(graph.fileSources[sourceId], file);
});
