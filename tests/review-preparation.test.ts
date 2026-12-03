import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-preparation-"));
process.env.LH_DATA_DIR = data;
process.env.OPENAI_API_KEY = "fixture-review-model";
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { GET, POST } = await import("../app/api/review/route.ts");
const { GET: list } = await import("../app/api/chats/route.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { reviewView } = await import("../src/server/review.ts");
const { prepareReview } = await import("../src/server/review-preparation.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { createT } = await import("../lib/i18n/translate.ts");
const { reviewSessionBody } = await import("../components/review-session.ts");
const { activeProblemOf } = await import("../src/core/native-messages.ts");

const model = { provider: "openai", id: "gpt-4" };
writeSettings({ version: 1, appearance: { language: "zh-CN" }, models: { strong: { model, thinkingLevel: "off" } } });

const file = path.join(data, "graph", "nodes.jsonl");
const get = async () => (await GET()).json();
const listed = async (all = false) => ((await (await list(new Request(`http://test/api/chats${all ? "?scope=all" : ""}`))).json()).chats as { id: string }[]).map((chat) => chat.id);
const open = async (preparedId?: string) => {
	const response = await POST(new Request("http://test/api/review", {
		method: "POST", body: JSON.stringify({ groupKey: "knowledge", locale: "zh-CN", preparedId }),
	}));
	assert.equal(response.status, 200);
	return response.json();
};

function scriptedReview(target: string, beforeAdmission?: Promise<void>) {
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage([fauxToolCall("problem", {
		statement: "用自己的话解释这个知识点。", mode: "recall", target: [target], modelSolution: "给出定义和一个例子。",
	})], { stopReason: "toolUse" })]);
	const requests: { chatId: string; input: { text: string } }[] = [];
	const submit = async (request: Request) => {
		const body = await request.clone().json() as typeof requests[number];
		requests.push(body);
		await beforeAdmission;
		return handleChatRequest(request, (opts) => createPracticeAgent({ chatId: body.chatId, chatStore }, {
			...opts, engine: { model: faux.getModel(), streamFn: faux.streamSimple },
		}), undefined, async () => []);
	};
	return { requests, submit };
}

async function settled(id: string) {
	const handle = runningTurn(id);
	if (handle) await new Response(handle.subscribe()).text();
}

it("does not start a turn without due propositions", async () => {
	const fake = scriptedReview("n_review_0");
	await prepareReview(fake.submit);
	assert.equal(fake.requests.length, 0);
	assert.equal((await get()).prepared, null);
	assert.deepEqual(await listed(true), []);
});

it("prepares exactly once, persists the same opening and context, and reveals the ready chat on click", async () => {
	const { nodes } = seedCompanionReview(data, 2);
	const group = reviewView().groups[0]!;
	const body = reviewSessionBody(group, createT("zh-CN"), "zh-CN");
	const fake = scriptedReview(nodes[0]!.id);
	await Promise.all([prepareReview(fake.submit), prepareReview(fake.submit), prepareReview(fake.submit)]);
	assert.equal(fake.requests.length, 1);
	const { chatId, input } = fake.requests[0]!;
	await settled(chatId);
	assert.equal(input.text, body.title);
	const record = chatStore.getChat(chatId)!;
	assert.deepEqual(record.settings, { model, thinkingLevel: "off" });
	const marker = record.messages[0]!;
	assert.ok(marker.role === "custom");
	assert.deepEqual(marker.details, { propositions: body.graphContext.propositions, chains: ["Topic 0 (no premises)", "Topic 1 (no premises)"] });
	assert.ok(activeProblemOf(record.messages), "the real practice record has a clean posed problem");
	assert.deepEqual((await get()).prepared, { id: chatId, groupKey: "knowledge", status: "ready" });
	assert.ok(!(await listed()).includes(chatId));
	assert.ok(!(await listed(true)).includes(chatId));

	// One selected proposition was reviewed elsewhere. The intersection still has one due proposition.
	fs.writeFileSync(file, `${JSON.stringify(nodes[0])}\n`);
	await prepareReview(fake.submit);
	assert.equal(fake.requests.length, 1);
	assert.deepEqual(await open(chatId), { id: chatId });
	assert.ok((await listed()).includes(chatId));
	assert.equal(chatStore.getChat(chatId)?.trashedAt, undefined);
	chatStore.deleteChat(chatId);
});

it("recycles a fully stale batch and sends three concurrent clicks into its replacement", async () => {
	const { nodes } = seedCompanionReview(data, 2);
	fs.writeFileSync(file, `${JSON.stringify(nodes[0])}\n`);
	const old = scriptedReview(nodes[0]!.id);
	await prepareReview(old.submit);
	const stale = old.requests[0]!.chatId;
	await settled(stale);
	fs.writeFileSync(file, `${JSON.stringify(nodes[1])}\n`);
	const admission = Promise.withResolvers<void>();
	const fresh = scriptedReview(nodes[1]!.id, admission.promise);
	const requested = Promise.withResolvers<void>();
	const preparing = prepareReview((request) => {
		requested.resolve();
		return fresh.submit(request);
	});
	await requested.promise;
	const now = (await get()).prepared;
	assert.equal(now.status, "preparing");
	assert.notEqual(now.id, stale);
	assert.ok(chatStore.getChat(stale)?.trashedAt);
	assert.ok((await listed(true)).includes(stale));
	assert.ok(!(await listed()).includes(stale));
	const clicks = Promise.all([open(stale), open(now.id), open()]);
	admission.resolve();
	assert.deepEqual(await clicks, [{ id: now.id }, { id: now.id }, { id: now.id }]);
	await preparing;
	await settled(now.id);
	assert.ok(activeProblemOf(chatStore.getChat(now.id)!.messages));
	assert.equal(fresh.requests.length, 1);
	assert.equal(chatStore.listChats().filter((chat) => chat.kind === "practice" && !chat.trashedAt).length, 1);
	chatStore.deleteChat(now.id);
});

it("coalesces the fallback start when there is no prepared session", async () => {
	writeSettings({ version: 1 });
	const targets = await Promise.all([open(), open(), open()]);
	assert.ok(targets[0].openingPrompt);
	assert.deepEqual(targets, [targets[0], targets[0], targets[0]]);
	assert.equal(chatStore.listChats().filter((chat) => chat.kind === "practice" && !chat.trashedAt).length, 1);
});
