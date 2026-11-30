import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notebook-tests-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
const { saveWord, updateWord, deleteWord, restoreWord, notebookView, readNotebook } = await import("../src/server/language-notebook.ts");
const { getReviewQueue, recordReview } = await import("../src/server/companion-review.ts");
const { getGraph } = await import("../src/core/graph.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { POST } = await import("../app/api/language/notebook/route.ts");
const { PATCH, DELETE } = await import("../app/api/language/notebook/[id]/route.ts");
const { POST: restoreRoute } = await import("../app/api/language/notebook/[id]/restore/route.ts");
const { reviewView } = await import("../src/server/review.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { matchGlossary, spacingOnly, translateSelection } = await import("../src/server/language-translate.ts");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const later = Date.now() + 2 * 86400000;
const queue = () => getReviewQueue({ budget_minutes: 10, modality: "text", max_items: 10 }, later).data.items;

test("a saved word becomes a language review item asked in its own sentence", () => {
	const entry = saveWord({ word: "latency", lang: "en", meaning: "潜伏性（名词）", sentence: "The latency of the catalyst keeps the resin stable at room temperature.", source: { title: "Cationic curing" } });
	const chatId = readNotebook().chats.en!;
	assert.ok(chatStore.getChat(chatId)?.archivedAt, "the notebook chat is archived, out of the sidebar");
	assert.equal(reviewView(later).scheduled.find((item) => item.id === entry.id)?.language?.target, "en");
	const item = queue().find((i) => i.prop_ids[0] === entry.id)!;
	assert.match(item.prompt_text, /“latency”在这句话里是什么意思？\nThe latency of the catalyst/);
	assert.equal(item.expected, "潜伏性（名词）");
	assert.deepEqual(item.speak, { text: "latency", lang: "en" });

	updateWord(entry.id, { meaning: "潜伏期；（催化剂的）潜伏性" });
	assert.equal(queue().find((i) => i.prop_ids[0] === entry.id)!.expected, "潜伏期；（催化剂的）潜伏性");
});

test("delete goes to the recycle bin and leaves review; restore brings the same item back", () => {
	const entry = saveWord({ word: "crosslink", lang: "en", meaning: "交联" });
	assert.deepEqual(deleteWord(entry.id), { ok: true });
	assert.equal(reviewView(later).scheduled.some((item) => item.id === entry.id), false);
	assert.ok(notebookView(later).entries.find((e) => e.id === entry.id)?.deletedAt);
	restoreWord(entry.id);
	assert.equal(reviewView(later).scheduled.some((item) => item.id === entry.id), true);
	assert.equal(notebookView(later).entries.find((e) => e.id === entry.id)?.deletedAt, undefined);
});

test("duplicate saves have independent nodes and do not resurrect a deleted copy", () => {
	const first = saveWord({ word: "ephemeral", lang: "en", meaning: "短暂的" });
	const second = saveWord({ word: "ephemeral", lang: "en" });
	assert.notEqual(first.id, second.id);
	assert.equal(second.meaning, "");
	assert.deepEqual(getGraph(graphStore).nodes.filter((n) => n.name === "ephemeral").map((n) => n.id), [first.id, second.id]);
	deleteWord(first.id);
	const third = saveWord({ word: "ephemeral", lang: "en" });
	const matches = readNotebook().entries.filter((e) => e.word === "ephemeral");
	assert.deepEqual(matches.map((e) => e.id), [first.id, second.id, third.id]);
	assert.ok(matches[0]!.deletedAt);
	assert.equal(reviewView(later).scheduled.some((e) => e.id === first.id), false);
});

const jsonRequest = (method: string, body: unknown) => new Request("http://localhost/api/language/notebook", {
	method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

test("renaming and changing the language updates the graph and keeps the review history", async () => {
	const entry = saveWord({ word: "colour", lang: "en", meaning: "颜色" });
	const round = getReviewQueue({ lang: "en", budget_minutes: 10, modality: "text", max_items: 10 }, later);
	const item = round.data.items.find((i) => i.prop_ids[0] === entry.id)!;
	await recordReview({ event_id: "word-review", queue_token: round.data.queue_token, item_id: item.item_id,
		response_text: "颜色", grade: "good", outcome: "solved", miss_class: null, rung: null,
		latency_s: 1, modality: "text", occurred_at: new Date(later).toISOString() }, later);
	const scheduled = () => reviewView(later).scheduled.find((i) => i.id === entry.id)!;
	const before = scheduled();
	assert.equal(before.reps, 1);
	const response = await PATCH(jsonRequest("PATCH", { word: "color", lang: "en-US", meaning: "" }), { params: Promise.resolve({ id: entry.id }) });
	assert.equal(response.status, 200);
	assert.equal((await response.json()).entry.meaning, "");
	assert.equal(getGraph(graphStore).nodes.find((n) => n.id === entry.id)?.name, "color");
	assert.equal(scheduled().language?.target, "en-US");
	assert.equal(scheduled().reps, before.reps);
	assert.equal(scheduled().due, before.due);
});

test("the save route accepts long words without a definition and routes return the underlying write error", async () => {
	const word = "ephemeral ".repeat(500).trim();
	const created = await POST(jsonRequest("POST", { word, lang: "en" }));
	assert.equal(created.status, 200);
	const { entry } = await created.json();
	assert.equal(entry.word, word);
	assert.equal(entry.meaning, "");

	const params = { params: Promise.resolve({ id: entry.id }) };
	const original = graphStore.rewriteLedgers;
	graphStore.rewriteLedgers = () => { throw new Error("graph ledger is locked by a fixture"); };
	try {
		const failed = await PATCH(jsonRequest("PATCH", { word: "new name" }), params);
		assert.equal(failed.status, 500);
		assert.deepEqual(await failed.json(), { error: "graph ledger is locked by a fixture" });
		assert.equal(readNotebook().entries.find((e) => e.id === entry.id)?.word, word);
		assert.equal(getGraph(graphStore).nodes.find((node) => node.id === entry.id)?.name, word);
	} finally { graphStore.rewriteLedgers = original; }
	for (const handle of [DELETE, restoreRoute]) {
		const failed = await handle(new Request("http://localhost"), { params: Promise.resolve({ id: "missing" }) });
		assert.equal(failed.status, 404);
		assert.deepEqual(await failed.json(), { error: "No such word" });
	}
});

test("a 5000-character selection sends bounded chunks and joins translations in input order", async () => {
	const parts = ["a".repeat(1666) + ".", "b".repeat(1666) + ".", "c".repeat(1664)];
	const text = parts.join("\n");
	assert.equal(text.length, 5000);
	const sent: string[] = [];
	const result = await translateSelection({ text, target: "zh-CN" }, async (chunk) => {
		assert.equal(chunk.target, "zh-CN");
		assert.ok(Array.from(chunk.text).length <= 1800);
		sent.push(chunk.text);
		return { translation: `第 ${sent.length} 段`, lang: "en", meaning: "", cached: false };
	});
	assert.deepEqual(sent, parts);
	assert.deepEqual(result, { translation: "第 1 段\n第 2 段\n第 3 段", lang: "en", meaning: "", cached: false });
});

test("only glossary terms present in the text are matched; Latin terms as whole words", () => {
	const terms = [{ source: "cure", target: "固化" }, { source: "latent", target: "潜伏性的" }, { source: "环氧", target: "epoxy" }];
	assert.deepEqual(matchGlossary("The CURE schedule of the 环氧 resin", terms).map((t) => t.source), ["cure", "环氧"]);
	assert.deepEqual(matchGlossary("secure latently", terms), []);
});

test("a cleaned original from the reader is accepted only when nothing but spaces changed", () => {
	assert.equal(spacingOnly("The transforma tion is pre dominantly fast.", "The transformation is predominantly fast."), true);
	assert.equal(spacingOnly("The transforma tion is pre dominantly fast.", "The transformation is mostly fast."), false);
	assert.equal(spacingOnly("12-15% of cyclic oligomers", "12–15% of cyclic oligomers"), false);
});
