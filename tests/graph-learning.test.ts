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

it("matches the same uploaded file by content, supports old source lines and lists only unstarted sources", async () => {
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
	assert.equal(resumed.previousSessionId, existing.id);
	assert.equal(resumed.attachment, same);
	assert.deepEqual(ids(resumed), ["n_src_same"]);
	assert.deepEqual((await read()).sources.map(({ id }: { id: string }) => id), ["src_different", "src_relative"]);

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
	assert.deepEqual((await read()).sources, [{ id: "src_relative", name: "只存图谱.md" }]);
	const { chats } = await (await listSessions()).json();
	assert.deepEqual(chats.find(({ id }: { id: string }) => id === existing.id).fileNames, ["材料报告.html"]);
	assert.deepEqual(buildSessionTree(chats, undefined, { query: "材料报告.html" }).map((entry) =>
		entry.type === "session" && entry.session.id), [existing.id]);
});

it("orders a large source by prerequisite level and limits the first batch to 24 of its own propositions", async () => {
	const id = "src_large";
	graphStore.upsertSource({ id, filePath: "长资料.md", importedAt: at });
	const conclusion = addNode("n_00_conclusion", id);
	const foundation = addNode("n_01_foundation", id);
	for (let n = 0; n < 23; n++) addNode(`n_extra_${n}`, id);
	graphStore.appendChain({ id: "arg_large", premises: [foundation.id], conclusion: conclusion.id,
		createdAt: at, provenance: foundation.provenance });
	const lesson = await read("?source=src_large");
	assert.equal(lesson.total, 25);
	assert.equal(lesson.propositions.length, 24);
	assert.equal(ids(lesson).includes(conclusion.id), false);
	assert.equal(ids(lesson).includes(foundation.id), true);
	assert.equal(ids(lesson).includes("n_target"), false);
});
