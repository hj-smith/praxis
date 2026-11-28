import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-notebook-tests-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
const { saveWord, updateWord, deleteWord, restoreWord, notebookView, readNotebook } = await import("../src/server/language-notebook.ts");
const { getReviewQueue } = await import("../src/server/companion-review.ts");
const { reviewView } = await import("../src/server/review.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { matchGlossary, spacingOnly } = await import("../src/server/language-translate.ts");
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

	assert.equal(saveWord({ word: "Latency ", lang: "en", meaning: "" }).id, entry.id, "the same word updates, never duplicates");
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
