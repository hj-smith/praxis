import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ChatRecord, CoverageEntry, GraphNode } from "../src/core/contracts.ts";
import { coverageSlots } from "../src/core/coverage.ts";
import { createPracticeBridge, practiceBridgeResponse, type PracticeBridgeDeps } from "../src/server/practice-bridge.ts";
import { PracticeBridgeStarter } from "../components/practice-bridge-button.tsx";
import { readOpeningPromptEntry } from "../components/opening-prompt.ts";
import { projectView } from "../src/core/view.ts";
import { toLlmMessages } from "../src/core/native-messages.ts";

function fixture() {
	const lesson: ChatRecord = {
		id: "lesson", title: "Linear equations", createdAt: "2026-11-09", updatedAt: "2026-11-09",
		messages: Array.from({ length: 16 }, (_, i) => ({ ...fauxAssistantMessage([{ type: "text", text: `Lesson passage ${i}` }]), id: `m${i}` })),
		tree: { version: 1, edges: [], nodes: [{ id: "balance", title: "Balance both sides" }, { id: "solve", title: "Isolate the unknown" }] },
	};
	const chats = new Map<string, ChatRecord>([[lesson.id, lesson]]);
	const nodes: GraphNode[] = [];
	const coverage: CoverageEntry[] = [];
	let created = 0, extracted = 0;
	const cover = () => { coverage.push(...coverageSlots(lesson.messages).map((slot) => ({ chatId: lesson.id, fp: slot.fp, tokens: slot.tokens, foldedAt: "2026-11-09" }))); };
	const node = (i: number, provenance = [{ chatId: lesson.id, messageId: `m${i}` }]): GraphNode => ({ id: `n${i}`, name: `Point ${i}`, statement: `Statement ${i}`, aliases: [], createdAt: "2026-11-09", provenance });
	const deps: PracticeBridgeDeps = {
		chatStore: {
			getChat: (id) => chats.get(id) ?? null,
			createChat: (title, kind, language) => { const chat = { language, id: `practice_${++created}`, title, kind, createdAt: "2026-11-09", updatedAt: "2026-11-09", messages: [] }; chats.set(chat.id, chat); return chat; },
			saveSettings: (id, settings) => { chats.get(id)!.settings = settings; },
			saveMessages: (id, messages) => { chats.get(id)!.messages = messages; },
			deleteChat: (id) => chats.delete(id),
		},
		graphStore: { readNodes: () => nodes, readCoverage: () => coverage, readChains: () => [{ id: "arg_1", premises: ["n0"], conclusion: "n1", provenance: [], createdAt: "2026-11-09" }] },
		settingsStore: { readSettings: () => ({ version: 1, models: { strong: { model: { provider: "openai", id: "model-for-practice" }, thinkingLevel: "medium" } } }) },
		runExtraction: async () => { extracted++; cover(); nodes.push(node(0), node(1)); },
	};
	return { lesson, chats, nodes, coverage, cover, node, deps, get created() { return created; }, get extracted() { return extracted; } };
}

it("awaits extraction, stamps model and saves graph plus hidden practice context", async () => {
	const f = fixture();
	let finish!: () => void;
	const extraction = f.deps.runExtraction;
	f.deps.runExtraction = async (id) => { await new Promise<void>((resolve) => { finish = resolve; }); await extraction(id); };
	const bridge = createPracticeBridge(f.deps);
	const result = bridge.start(f.lesson.id);
	assert.equal(f.created, 0);
	assert.equal(bridge.start(f.lesson.id), result, "overlapping starts share one promise");
	finish();
	const body = await result;
	assert.equal(body.fallback, undefined);
	const chat = f.chats.get(body.id)!;
	assert.equal(chat.kind, "practice");
	assert.deepEqual(chat.settings, { model: { provider: "openai", id: "model-for-practice" }, thinkingLevel: "medium" });
	assert.equal(chat.messages.length, 2);
	assert.equal(chat.title, f.lesson.title);
	assert.equal(chat.messages[0]!.role, "custom");
	assert.equal((chat.messages[0] as { customType: string }).customType, "graph-context");
	assert.match(chat.messages[0]!.content as string, /Point 0.*→.*Point 1/);
	assert.equal(body.openingPrompt, "Next problem");
	assert.match(chat.messages[1]!.content as string, /worked example/);
	assert.match(chat.messages[1]!.content as string, /completion problem/);
	assert.equal(f.created, 1);
	assert.equal(f.extracted, 1);
});

it("inherits language and lesson title; locale selects a short opening while instructions stay hidden", async () => {
	for (const [locale, expected] of [["zh-CN", "下一题"], ["en", "Next problem"]] as const) {
		const f = fixture();
		f.lesson.language = { target: "es", native: "zh-CN" };
		f.cover(); f.nodes.push(f.node(0));
		const result = await createPracticeBridge(f.deps).start("lesson", locale);
		const practice = f.chats.get(result.id)!;
		assert.equal(result.openingPrompt, expected);
		assert.equal(practice.title, f.lesson.title);
		assert.deepEqual(practice.language, f.lesson.language);
		assert.equal(practice.messages.some((message) => message.role === "user"), false);
		assert.doesNotMatch(JSON.stringify(projectView(practice.messages)), /Begin with a worked example/);
		assert.match(JSON.stringify(toLlmMessages(practice.messages)), /Begin with a worked example/);
	}
});

it("orders this lesson's merged provenance by teaching message order, deduplicates and caps at 12", async () => {
	const f = fixture(); f.cover();
	f.nodes.push(f.node(99, [{ chatId: "other", messageId: "m0" }]), f.node(98, [{ chatId: "lesson", messageId: "missing" }]));
	for (let i = 15; i >= 0; i--) f.nodes.push(f.node(i));
	f.nodes.push(f.node(15, [{ chatId: "lesson", messageId: "m0" }]));
	const result = await createPracticeBridge(f.deps).start("lesson");
	const marker = f.chats.get(result.id)!.messages[0] as { details: { propositions: { id: string }[] } };
	assert.deepEqual(marker.details.propositions.map((p) => p.id), ["n15", "n0", ...Array.from({ length: 10 }, (_, i) => `n${i + 1}`)]);
	assert.equal(f.extracted, 0);
});

it("waits for an existing extraction and reuses its coverage instead of starting another", async () => {
	const f = fixture(); let running = true;
	f.deps.extractionRunning = () => running;
	f.deps.wait = async () => { f.cover(); f.nodes.push(f.node(1)); running = false; };
	const result = await createPracticeBridge(f.deps).start("lesson");
	assert.equal(result.fallback, undefined);
	assert.equal(f.extracted, 0);
});

for (const mode of ["uncovered", "empty"] as const) {
	it(`falls back to lesson title and plan topics when extraction ${mode}`, async () => {
		const f = fixture();
		f.deps.runExtraction = async () => { if (mode === "empty") f.cover(); };
		const result = await createPracticeBridge(f.deps).start("lesson");
		assert.equal(result.fallback, true);
		const context = f.chats.get(result.id)!.messages[0]!;
		assert.equal(result.openingPrompt, "Next problem");
		assert.match(context.content as string, /Linear equations/);
		assert.match(context.content as string, /Balance both sides; Isolate the unknown/);
		assert.equal(context.role, "custom");
		assert.equal(f.chats.get(result.id)!.messages.length, 1);
	});
}

it("reports extraction failures and wait deadlines without creating a practice session", async () => {
	const f = fixture();
	f.deps.runExtraction = async () => { throw new Error("no model configured"); };
	const bridge = createPracticeBridge(f.deps);
	const failure = await practiceBridgeResponse("lesson", bridge.start);
	assert.equal(failure.status, 500);
	assert.deepEqual(await failure.json(), { error: "no model configured" });

	let time = 0;
	f.deps.now = () => time;
	f.deps.extractionRunning = () => true;
	f.deps.wait = async () => { time += 120_000; };
	const timeout = await practiceBridgeResponse("lesson", createPracticeBridge(f.deps).start);
	assert.equal(timeout.status, 503);
	assert.deepEqual(await timeout.json(), { error: "Lesson extraction is still running" });
	assert.deepEqual([...f.chats.keys()], ["lesson"]);
});

it("returns HTTP errors for invalid, missing, and practice sources without creating a session", async () => {
	const f = fixture(); f.lesson.kind = "practice";
	const bridge = createPracticeBridge(f.deps);
	for (const [id, status] of [["../invalid", 400], ["unknown", 404], ["lesson", 400]] as const) {
		const response = await practiceBridgeResponse(id, bridge.start);
		assert.equal(response.status, status);
		assert.equal(typeof (await response.json()).error, "string");
	}
	assert.equal(f.created, 0);
});

it("does not create practice when the source is deleted while extracting", async () => {
	const f = fixture(); f.deps.runExtraction = async () => { f.chats.delete("lesson"); };
	assert.equal((await practiceBridgeResponse("lesson", createPracticeBridge(f.deps).start)).status, 404);
	assert.equal(f.created, 0);
});

it("rolls back a practice session if saving its context fails", async () => {
	const f = fixture(); f.deps.chatStore.saveMessages = () => { throw new Error("disk full"); };
	await assert.rejects(createPracticeBridge(f.deps).start("lesson"), /disk full/);
	assert.deepEqual([...f.chats.keys()], ["lesson"]);
});

it("allows creation without a configured Strong model, preserving the standard turn setup gate", async () => {
	const f = fixture(); f.deps.settingsStore.readSettings = () => null;
	const response = await practiceBridgeResponse("lesson", createPracticeBridge(f.deps).start);
	assert.equal(response.status, 200);
	assert.equal(f.chats.get((await response.json()).id)!.settings, undefined);
});

it("hands the returned opening prompt to the existing automatic-send stash and reuses creation after storage failure", async () => {
	const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	const f = fixture(); const bridge = createPracticeBridge(f.deps); let calls = 0;
	const fetchLike = (async () => { calls++; return practiceBridgeResponse("lesson", bridge.start); }) as typeof fetch;
	const data = new Map<string, string>();
	try {
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { setItem() { throw new Error("quota"); }, getItem: () => null } });
		const starter = new PracticeBridgeStarter();
		await assert.rejects(starter.start("lesson", fetchLike), /browser storage/);
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { setItem: (key: string, value: string) => data.set(key, value), getItem: (key: string) => data.get(key) ?? null } });
		assert.equal(await starter.start("lesson", fetchLike), "/chat/practice_1");
		assert.equal(calls, 1);
		assert.equal(readOpeningPromptEntry("practice_1")?.attempted, false);
		assert.equal(readOpeningPromptEntry("practice_1")!.text, "Next problem");
	} finally {
		if (original) Object.defineProperty(globalThis, "sessionStorage", original);
		else Reflect.deleteProperty(globalThis, "sessionStorage");
	}
});

it("reports connection and server failures without handing off an invalid target", async () => {
	for (const fetchLike of [
		async () => { throw new TypeError("fetch failed"); },
		async () => Response.json({ error: "This lesson no longer exists. Open another lesson and try again." }, { status: 404 }),
		async () => Response.json({ id: "../bad", openingPrompt: "bad" }),
	]) await assert.rejects(new PracticeBridgeStarter().start("lesson", fetchLike as typeof fetch), /try again|no longer exists/);
});

it("sends the current interface locale when preparing practice", async () => {
	const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	const requests: Array<{ url: string; init: RequestInit }> = [];
	const fetchLike = (async (url, init) => {
		requests.push({ url: String(url), init: init! });
		return Response.json({ id: "practice_locale", openingPrompt: "开始本课的练习。" });
	}) as typeof fetch;
	const stored = new Map<string, string>();
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
		setItem: (key: string, value: string) => { stored.set(key, value); },
		getItem: (key: string) => stored.get(key) ?? null,
	} });
	try {
		assert.equal(await new PracticeBridgeStarter().start("lesson", fetchLike, "zh-CN"), "/chat/practice_locale");
		assert.equal(requests[0]!.url, "/api/chats/lesson/practice-bridge");
		assert.equal(requests[0]!.init.method, "POST");
		assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), { locale: "zh-CN" });
		assert.deepEqual(requests[0]!.init.headers, { "Content-Type": "application/json" });
	} finally {
		if (storageDescriptor) Object.defineProperty(globalThis, "sessionStorage", storageDescriptor);
		else Reflect.deleteProperty(globalThis, "sessionStorage");
	}
});

it("real POST route creates a practice record and graph context using isolated scratch stores", async () => {
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-practice-bridge-"));
	const previousData = process.env.LH_DATA_DIR, previousAuth = process.env.LH_AUTH_FILE;
	process.env.LH_DATA_DIR = root;
	process.env.LH_AUTH_FILE = path.join(root, "auth.json");
	fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
	try {
		const { POST } = await import("../app/api/chats/[id]/practice-bridge/route.ts");
		const { stores } = await import("../src/server/stores.ts");
		const chat = stores.chatStore.createChat("Scratch lesson");
		const message = { ...fauxAssistantMessage([{ type: "text" as const, text: "An equation stays balanced when both sides change equally." }]), id: "teaching" };
		stores.chatStore.saveMessages(chat.id, [message]);
		for (const slot of coverageSlots([message])) stores.graphStore.appendCoverage({ chatId: chat.id, fp: slot.fp, tokens: slot.tokens, foldedAt: "2026-11-09" });
		stores.graphStore.appendNode({ id: "n_balance", name: "Balance", statement: "Equal changes preserve an equation.", aliases: [], createdAt: "2026-11-09", provenance: [{ chatId: chat.id, messageId: message.id }] });
		const response = await POST(new Request(`http://localhost/api/chats/${chat.id}/practice-bridge`, {
			method: "POST", body: JSON.stringify({ locale: "zh-CN" }),
		}), { params: Promise.resolve({ id: chat.id }) });
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.openingPrompt, "下一题");
		assert.equal(body.fallback, undefined);
		const practice = stores.chatStore.getChat(body.id)!;
		assert.equal(practice.kind, "practice");
		assert.equal(practice.messages.length, 2);
		assert.match(practice.messages[0]!.content as string, /Equal changes preserve/);
		assert.equal((await POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ id: "missing" }) })).status, 404);
	} finally {
		if (previousData === undefined) delete process.env.LH_DATA_DIR; else process.env.LH_DATA_DIR = previousData;
		if (previousAuth === undefined) delete process.env.LH_AUTH_FILE; else process.env.LH_AUTH_FILE = previousAuth;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
