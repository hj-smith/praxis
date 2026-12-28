import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PATHS } from "../config.ts";
import { I18nProvider } from "../lib/i18n/provider.tsx";
import { IllustrateArtifactCard } from "../components/artifacts/illustrate-card.tsx";
import { GET as readSession } from "../app/api/chats/[id]/route.ts";
import { GET as getImage } from "../app/api/illustrate/[id]/route.ts";
import { createIllustrateTool } from "../src/agent/tools/illustrate.ts";
import { planTools } from "../src/agent/tools/plan.ts";
import type { ArtifactPartProps, PlanToolResult, PlanVisual } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { UserSettings } from "../src/core/settings.ts";
import { projectView } from "../src/core/view.ts";
import { illustrationAssetResponse } from "../src/server/illustrate.ts";
import { createPlanIllustrations } from "../src/server/plan-illustrations.ts";
import { chatStore } from "../src/store/chats.ts";

const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 160"><rect x="40" y="30" width="220" height="8"/><rect x="40" y="120" width="220" height="8"/><path d="M40 38 Q0 80 40 120 M150 38 V120" stroke="blue" fill="none"/></svg>';
const visual = { nodeId: "edge", prompt: "Finite parallel plates, field lines curving around their edges", caption: "极板边缘的电场线" };
const intro = { nodeId: "field", prompt: "Polarized spheres in a dielectric", caption: "电介质中的极化" };
const settings: UserSettings = { version: 1, modelServices: { defaults: { visual: { provider: "chatgpt", id: "fixture" } } } };
const mermaid = "graph TD\n field[Electric field] --> edge[Edge effects]\n edge --> recap[Revisit]";
let id = 0;
function call(name: string, args = {}, callId = name): LhMessage {
	return { id: "msg-" + ++id, role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }],
		stopReason: "toolUse", timestamp: Date.now() } as LhMessage;
}
function result(name: string, details: unknown = { ok: true }): LhMessage {
	return { id: "msg-" + ++id, role: "toolResult", toolCallId: name, toolName: name, content: [{ type: "text", text: "ok" }],
		isError: false, timestamp: Date.now(), details } as LhMessage;
}
const cards = (messages: LhMessage[]) => projectView(messages).flatMap((m) => m.parts).filter((part) => part.type === "tool-illustrate");

async function lesson(visuals?: PlanVisual[]) {
	const { id } = chatStore.createChat("Plan illustrations");
	const read = () => chatStore.getChat(id)!;
	const tool = planTools({ chatId: id, chatStore }).plan_init!;
	const rewrite = async (list?: PlanVisual[]) => (await tool.execute("plan_init", { mermaid, ...(list ? { visuals: list } : {}) })).details as PlanToolResult;
	const plan = await rewrite(visuals);
	assert.equal(plan.ok, true);
	const append = (...messages: LhMessage[]) => chatStore.saveMessages(id, [...read().messages, ...messages]);
	append(call("probe_done"), result("probe_done"), call("plan_init", { mermaid, visuals }), result("plan_init", plan));
	return { read, append, rewrite };
}

test("the saved plan prewarms once before the first teaching question without revealing a figure early", async () => {
	const { read, append, rewrite } = await lesson([intro, visual, { ...visual, nodeId: "recap", caption: "回看边缘弯曲" }]);
	const original = read().tree;
	assert.equal((await rewrite([{ ...visual, nodeId: "absent" }])).ok, false);
	assert.equal((await rewrite([visual, visual])).ok, false);
	assert.deepEqual(read().tree, original);
	const calls: string[] = [];
	const gate = Promise.withResolvers<void>();
	const start = Promise.withResolvers<void>();
	const services = { readSettings: () => settings, allowed: () => true,
		draw: async (prompt: string) => { calls.push(prompt); start.resolve(); await gate.promise; return svg; } };
	const service = createPlanIllustrations(services);
	const job = service.kick(read());
	assert.equal(service.kick(read()), job);
	await start.promise;
	const tool = createIllustrateTool(service.forTeacher(read()));
	const pending = await tool.execute("pending", { mode: "planned", nodeId: "edge" });
	assert.deepEqual(pending.details.items, []);
	assert.equal(cards(service.forView(read())).length, 0);
	gate.resolve();
	await job;
	assert.deepEqual(calls, [intro.prompt, visual.prompt]);
	assert.equal(cards(service.forView(read())).length, 0);
	append(call("quiz", { nodeId: "field" }));
	assert.equal(cards(service.forView(read())).length, 1);
	const restarted = createPlanIllustrations(services);
	await restarted.kick(read());
	const ready = restarted.forTeacher(read());
	assert.deepEqual(ready.readyNodes, ["field", "edge", "recap"]);
	const existing = await createIllustrateTool(ready).execute("illustrate", { mode: "planned", nodeId: "edge" });
	const item = existing.details.items[0]!;
	assert.equal(item.imageUrl, "/api/illustrate/" + item.id);
	assert.equal(item.caption, visual.caption);
	assert.equal(ready.planned!("recap")!.id, item.id);
	assert.equal(ready.planned!("recap")!.caption, "回看边缘弯曲");
	const response = illustrationAssetResponse(item.id);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("content-type"), "image/png");
	assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
	assert.deepEqual(await ready({ mode: "generate", promptOrQuery: visual.prompt, caption: "duplicate" }), [item]);
	assert.equal(calls.length, 2);
	append(result("quiz"), call("illustrate", { mode: "planned", nodeId: "edge" }), result("illustrate", existing.details),
		call("explain", { nodeId: "edge" }));
	const projected = cards(service.forView(read()));
	assert.equal(projected.length, 2, "one implicit field figure, one real illustrate call for edge");
	assert.deepEqual(projected[1]!.output, existing.details);
	assert.equal(cards(read().messages).length, 1, "UI projection did not mutate native history");
	assert.equal((await rewrite()).tree?.visuals, undefined);
	assert.equal(service.forTeacher(read()).planned!("edge"), undefined);
	assert.equal(cards(service.forView(read())).length, 2, "rewriting the plan must retain the illustrated history");
});

test("quota exhaustion stops model calls for the batch, but a local diagram can still render", async () => {
	const { read, append } = await lesson([intro, visual, { ...visual, nodeId: "recap", svg }]);
	append(call("quiz", { nodeId: "field" }));
	const calls: string[] = [];
	const service = createPlanIllustrations({ readSettings: () => settings, allowed: () => true,
		draw: async (prompt) => { calls.push(prompt); throw new Error("HTTP 429"); } });
	await service.kick(read());
	assert.deepEqual(calls, [intro.prompt]);
	assert.deepEqual(service.forTeacher(read()).readyNodes, ["recap"]);
});

test("disabled, unconfigured, metered and background-denied routes cannot generate, inline diagrams stay local", async () => {
	const { read, append } = await lesson([visual]);
	append(call("explain", { nodeId: "edge" }));
	let count = 0;
	for (const config of [null, { version: 1 }, { ...settings, agent: { tools: { visual: false } } },
		{ ...settings, agent: { predictPrep: false } }, { version: 1, illustrate: { source: "openai" as const } },
		{ version: 1, models: { vision: { model: { provider: "custom", id: "paid" } } } }, settings]) {
		const service = createPlanIllustrations({ readSettings: () => config, allowed: () => config !== settings,
			draw: async () => { count++; return svg; } });
		await service.kick(read());
		assert.equal(service.forTeacher(read()).planned!("edge"), undefined);
	}
	assert.equal(count, 0);
	const local = await lesson([{ ...visual, svg }]);
	local.append(call("explain", { nodeId: "edge" }));
	const service = createPlanIllustrations({ readSettings: () => null });
	assert.equal(service.mode(), "local");
	await service.kick(local.read());
	const view = projectView(service.forView(local.read())).flatMap((m) => m.parts);
	const index = view.findIndex((part) => part.type === "tool-explain");
	assert.equal(view[index - 1]?.type, "tool-illustrate");
	assert.equal(cards(service.forView(local.read())).length, 1);
	const id = local.read().id;
	const response = await readSession(new Request("http://fixture/api/chats/" + id), { params: Promise.resolve({ id }) });
	assert.equal(response.status, 200);
	const [part] = cards((await response.json()).messages);
	assert.ok(part);
	(globalThis as Record<string, unknown>).React = React;
	const html = renderToStaticMarkup(createElement(I18nProvider, { initialLocale: "zh-CN",
		children: createElement(IllustrateArtifactCard, { part: part as ArtifactPartProps["part"] }) }));
	assert.ok(html.includes(visual.caption));
	const match = html.match(/src="\/api\/illustrate\/(prepared_\w+)"/);
	assert.ok(match);
	const img = await getImage(new Request("http://fixture/api/illustrate/" + match[1]), { params: Promise.resolve({ id: match[1]! }) });
	assert.equal(img.status, 200);
	assert.equal(img.headers.get("content-type"), "image/png");
});

test("a rewrite during generation drops the obsolete result and queued briefs", async () => {
	const { read, append, rewrite } = await lesson([intro, visual]);
	append(call("quiz", { nodeId: "field" }));
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const calls: string[] = [];
	let notices = 0;
	const service = createPlanIllustrations({ readSettings: () => settings, allowed: () => true,
		notify: () => { notices++; },
		draw: async (prompt) => { calls.push(prompt); started.resolve(); await release.promise; return svg; } });
	const job = service.kick(read());
	await started.promise;
	const next = { ...intro, prompt: "Charge on a metal sphere" };
	await rewrite([next]);
	release.resolve();
	await job;
	assert.deepEqual(calls, [intro.prompt, next.prompt]);
	assert.equal(notices, 1);
	assert.equal(service.forTeacher(read()).planned!("edge"), undefined);
	assert.ok(service.forTeacher(read()).planned!("field"));
});

test("failure retries on a later settle; new source originals take precedence over planned figures", async () => {
	const { read, append } = await lesson([visual]);
	append(call("show_source_figure"), result("show_source_figure"), call("quiz", { nodeId: "edge" }));
	let calls = 0;
	const service = createPlanIllustrations({ readSettings: () => settings, allowed: () => true,
		draw: async () => { if (++calls === 1) throw new Error("fixture outage"); return svg; } });
	await service.kick(read());
	assert.equal(calls, 1);
	assert.equal(service.forTeacher(read()).planned!("edge"), undefined);
	await service.kick(read());
	assert.equal(calls, 2);
	assert.ok(service.forTeacher(read()).planned!("edge"));
	assert.equal(cards(service.forView(read())).length, 0);
});

test("old on-disk lesson and new mermaid-only plan need no migration, image job or view changes", async () => {
	const id = "chat_mv27rrra_feff23b6";
	mkdirSync(PATHS.chats, { recursive: true });
	const file = path.join(PATHS.chats, id + ".json");
	copyFileSync(path.resolve("tests/fixtures/golden-data/chats", id + ".json"), file);
	const bytes = readFileSync(file);
	const old = chatStore.getChat(id)!;
	assert.equal(old.tree?.nodes.length, 14);
	assert.equal(old.messages.length, 95);
	const fresh = await lesson();
	const service = createPlanIllustrations({ readSettings: () => { throw new Error("unexpected settings access"); } });
	for (const chat of [old, fresh.read()]) {
		assert.equal(service.kick(chat), undefined);
		assert.equal(service.forView(chat), chat.messages);
		const rendered = projectView(service.forView(chat));
		assert.deepEqual(rendered, projectView(chat.messages));
		assert.ok(rendered.some((m) => m.parts.some((p) => p.type === "tool-plan_init")));
	}
	assert.deepEqual(readFileSync(file), bytes);
});
