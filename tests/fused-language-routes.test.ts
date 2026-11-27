import assert from "node:assert/strict";
import { it } from "node:test";
import { POST, GET } from "../app/api/chats/route.ts";
import { GET as getOne } from "../app/api/chats/[id]/route.ts";
import { POST as sceneRoute } from "../app/api/chats/[id]/scene/route.ts";
import { chatStore } from "../src/store/chats.ts";
import LanguagePage from "../app/language/page.tsx";

it("POST creates a language chat readable through record and list HTTP routes", async () => {
	const language = { target: "ja", native: "en" };
	const response = await POST(new Request("http://test/api/chats", {
		method: "POST", body: JSON.stringify({ title: "Tokyo café", language }),
	}));
	assert.equal(response.status, 200);
	const { id } = await response.json();
	assert.deepEqual(chatStore.getChat(id)!.language, language);
	const record = await (await getOne(new Request("http://test"), { params: Promise.resolve({ id }) })).json();
	assert.deepEqual(record.language, language);
	const list = await (await GET()).json();
	assert.deepEqual(list.chats.find((chat: { id: string }) => chat.id === id).language, language);
});

it("POST refuses invalid language contexts without creating a chat, and ordinary creation omits language", async () => {
	const count = chatStore.listChats().length;
	for (const language of [null, {}, { target: "Spanish!", native: "zh-CN" }, { target: "es", native: 7 }]) {
		const response = await POST(new Request("http://test", { method: "POST", body: JSON.stringify({ language }) }));
		assert.equal(response.status, 400);
	}
	assert.equal(chatStore.listChats().length, count);
	const ordinary = await (await POST(new Request("http://test", {
		method: "POST", body: JSON.stringify({ title: "Ordinary" }),
	}))).json();
	assert.equal(chatStore.getChat(ordinary.id)!.language, undefined);
});

it("scene route returns 404 for missing chats and /language redirects into ordinary session creation", async () => {
	const response = await sceneRoute(new Request("http://test", {
		method: "POST", body: JSON.stringify({
			problemCallId: "p", text: "Hola", via: "typed", clientRequestId: "r",
		}),
	}), { params: Promise.resolve({ id: "missing" }) });
	assert.equal(response.status, 404);
	assert.throws(() => LanguagePage(), (error: Error & { digest?: string }) =>
		error.digest!.includes("/chat/new?language=1"));
});
