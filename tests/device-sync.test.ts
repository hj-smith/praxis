import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "praxis-learning-sync-"));
process.env.LH_DATA_DIR = dir;
process.env.LH_AUTH_FILE = join(dir, "auth.json");
after(() => rmSync(dir, { recursive: true, force: true }));
const { POST } = await import("../app/api/review/device-sync/route.ts");
const pairing = await import("../src/server/device-pairing.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { updateWord } = await import("../src/server/language-notebook.ts");

test("a paired device merges lessons, words and reviews exactly once after a lost response", async () => {
	pairing.setPairingEnabled(true);
	const { token, deviceId } = pairing.exchangePairingCode({ ...pairing.createPairingCode(), deviceName: "test", platform: "ios" });
	const request = (body: object, auth = token) => POST(new Request("http://localhost/api/review/device-sync", {
		method: "POST", headers: { authorization: "Bearer " + auth }, body: JSON.stringify(body),
	}));
	assert.equal((await request({}, "")).status, 403);
	const { library } = await (await request({})).json();
	assert.ok(library);
	const at = new Date(Date.now() - 60000).toISOString();
	const operations = [
		{ type: "course", id: "course_mobile", title: "Reaction rate", createdAt: at },
		{ type: "message", id: "m1", courseId: "course_mobile", role: "user", text: "Question", at },
		{ type: "message", id: "m2", courseId: "course_mobile", role: "assistant", text: "Answer", at },
		{ type: "node", id: "node_a", title: "rate", summary: "temperature", courseId: "course_mobile", createdAt: at, at, note: "A", quote: "" },
		{ type: "vocab", id: "vocab_a", word: "resin", meaning: "树脂", lang: "en", sentence: "", phonetic: "", note: "", courseId: null, createdAt: at, at },
		{ type: "review", id: "att_a", nodeId: "node_a", rating: 3, answer: "yes", at },
	];
	assert.equal((await request({ library: "wrong", operations })).status, 409);
	assert.equal(chatStore.getChat("course_mobile"), null);
	for (let i = 0; i < 2; i++) {
		const { snapshot, rejected } = await (await request({ library, operations })).json();
		assert.deepEqual(rejected, []);
		assert.equal(snapshot.reviews.length, 1);
		assert.equal(snapshot.reviews[0].attemptId, "att_a");
		assert.equal(snapshot.vocab.length, 1);
		assert.equal(chatStore.getChat("course_mobile")?.messages.length, 2);
	}
	updateWord("vocab_a", { sentence: "A thermosetting resin." });
	const edit = { ...operations[4], meaning: "热固性树脂", base: { meaning: "树脂" } };
	const { snapshot } = await (await request({ library, operations: [edit] })).json();
	assert.equal(snapshot.vocab[0].sentence, "A thermosetting resin.");
	assert.equal(snapshot.vocab[0].meaning, "热固性树脂");
	const { graphNotes } = await import("../src/server/graph-notes.ts");
	const { danglingQuestionOf } = await import("../src/core/native-messages.ts");
	const chat = chatStore.getChat("course_mobile")!;
	chatStore.renameChat(chat.id, "Later title");
	graphNotes.put("node_a", { text: "Later note", pins: [] });
	const assistant = chat.messages[1]!;
	const pending = { ...assistant, id: "ask", stopReason: "toolUse", content: [
		{ type: "toolCall", name: "ask_user_question", id: "q1", arguments: { question: "Explain", mode: "text" } },
	] } as typeof assistant;
	chatStore.saveMessages(chat.id, [...chat.messages, pending]);
	assert.ok(danglingQuestionOf(chatStore.getChat(chat.id)!.messages));
	const changed = await request({ library, operations: [
		{ ...operations[0], renameAt: at, trashAt: at, deleted: true },
		{ ...operations[2], id: "next", text: "Follow-up" },
		{ ...operations[3], note: "Earlier note", base: { note: "A" } },
		{ type: "edge", id: "dangling", from: "node_a", to: "not_created", createdAt: at },
	] });
	assert.deepEqual((await changed.json()).rejected, ["dangling"]);
	const saved = chatStore.getChat(chat.id)!;
	assert.equal(saved.title, "Later title");
	assert.equal(saved.trashedAt, undefined);
	assert.equal(danglingQuestionOf(saved.messages)?.toolCallId, "q1");
	assert.equal(graphNotes.get("node_a").text, "Later note");
	assert.ok(graphNotes.trash("node_a").some(note => note.text === "Earlier note"));
	pairing.revokeDevice(deviceId);
	assert.equal((await request({ library })).status, 403);
});
