import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const data = fs.mkdtempSync(path.join(tmpdir(), "lh-chat-list-isolation-"));
process.env.LH_DATA_DIR = data;
const { chatStore, listChatsWithUnreadable } = await import("../src/store/chats.ts");
const { GET: listChatsRoute } = await import("../app/api/chats/route.ts");
const { StoreFileError } = await import("../src/store/read-file.ts");
test.after(() => fs.rmSync(data, { recursive: true, force: true }));

const healthy = chatStore.createChat("Healthy session");
const messages = [{ id: "m1", timestamp: 1, role: "user" as const, content: "A distinct learner phrase" }];
chatStore.saveMessages(healthy.id, messages);
const damaged = { ...healthy, id: "chat_damaged", title: "Damaged session", messages };
const file = path.join(data, "chats", `${damaged.id}.json`);

function saveRaw(text: string): Buffer {
	const bytes = Buffer.from(text, "utf8");
	fs.writeFileSync(file, bytes);
	return bytes;
}

function saveDamaged(value: unknown): Buffer {
	return saveRaw(`${JSON.stringify(value, null, 2)}\n`);
}

test("isolates broken JSON syntax without emptying the session list or failing /api/chats", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const bytes = saveRaw("{ broken json");
	assert.deepEqual(chatStore.listChats().map((c) => c.id), [healthy.id]);
	assert.ok(logged.mock.calls.length >= 1);
	const res = await listChatsRoute(new Request("http://localhost/api/chats"));
	assert.equal(res.status, 200);
	const body = await res.json() as { chats: Array<{ id: string; unreadable?: string }> };
	assert.ok(body.chats.some((c) => c.id === healthy.id && !c.unreadable));
	assert.ok(body.chats.some((c) => c.id === damaged.id && Boolean(c.unreadable)));
	assert.throws(() => chatStore.getChat(damaged.id), StoreFileError);
	assert.throws(() => chatStore.renameChat(damaged.id, "Renamed"), StoreFileError);
	assert.deepEqual(fs.readFileSync(file), bytes, "damaged file bytes stay untouched");
});

for (const value of [null, [], 17, "x", false]) {
	test(`isolates non-object JSON: ${JSON.stringify(value)}`, (t) => {
		const logged = t.mock.method(console, "error", () => {});
		const bytes = saveDamaged(value);
		assert.deepEqual(chatStore.listChats().map((c) => c.id), [healthy.id]);
		assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes("[chat chat_damaged]")));
		assert.throws(() => chatStore.getChat(damaged.id), StoreFileError);
		assert.deepEqual(fs.readFileSync(file), bytes);
	});
}

for (const sideChats of [{}, "x", [null], [false], [{ id: "s1", messages: "bad" }], [{ id: "s1", messages: [null] }]]) {
	test(`isolates malformed sideChats: ${JSON.stringify(sideChats)}`, (t) => {
		const logged = t.mock.method(console, "error", () => {});
		const bytes = saveDamaged({ ...damaged, sideChats });
		assert.deepEqual(chatStore.listChats().map((c) => c.id), [healthy.id]);
		assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes("malformed sideChats")));
		assert.throws(() => chatStore.getChat(damaged.id), StoreFileError);
		assert.throws(() => chatStore.renameChat(damaged.id, "Renamed"), StoreFileError);
		assert.deepEqual(fs.readFileSync(file), bytes);
	});
}

test("a non-string updatedAt cannot blank or crash the session list", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const older = { ...healthy, id: "chat_older", title: "Older session", updatedAt: "2000-01-01T00:00:00.000Z" };
	fs.writeFileSync(path.join(data, "chats", `${older.id}.json`), JSON.stringify(older));
	const bytes = saveDamaged({ ...damaged, updatedAt: 17 });
	assert.deepEqual(chatStore.listChats().map((c) => c.id), [healthy.id, older.id]);
	const withUnreadable = listChatsWithUnreadable();
	assert.ok(withUnreadable.some((c) => c.id === healthy.id && !c.unreadable));
	assert.ok(withUnreadable.some((c) => c.id === damaged.id && Boolean(c.unreadable)));
	assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes("updatedAt")));
	assert.deepEqual(fs.readFileSync(file), bytes);
});
