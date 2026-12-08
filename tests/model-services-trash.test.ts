import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { proxy } from "../proxy.ts";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "lh-services-trash-"));
process.env.LH_DATA_DIR = data;
process.env.LH_AUTH_FILE = path.join(data, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { GET, POST } = await import("../app/api/model-services/route.ts");
const { serviceKeyName } = await import("../src/server/model-service-runtime.ts");
const { createClaudeCodeProvider } = await import("../src/agent/claude-code/provider.ts");
const { piModels } = await import("../src/agent/models.ts");
const { authorizeFixture } = await import("./helpers/custom-provider-auth.ts");
const { CUSTOM_PROVIDER } = await import("../src/core/auth-keys.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const settingsFile = path.join(data, "settings.json");
const stored = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
const auth = () => JSON.parse(fs.readFileSync(process.env.LH_AUTH_FILE!, "utf8"));
const url = "http://local.test/api/model-services";
const post = (body: unknown) => POST(new Request(url, {
	method: "POST", body: JSON.stringify(body), headers: { origin: "http://local.test" },
}));
const call = async (body?: Record<string, unknown>) => {
	const res = body ? await post(body) : await GET(new Request(url));
	const output = await res.json();
	assert.equal(res.status, 200, JSON.stringify(output));
	return output;
};

test("service trash retains the entry and key while omitting models and defaults", async (t) => {
	const keyA = "fixture-a-key", keyB = "fixture-b-key";
	const aUrl = "https://a.example.test/v1", bUrl = "https://b.example.test/v1";
	const pin = { id: "my-model", enabled: true };
	const provider = { name: "", type: "openai", authMode: "apiKey", models: [pin] };
	const upstream = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: pin.id }] }));
	const findProvider = (providers: { name: string; id: string }[], name: string) => providers.find((provider) => provider.name === name)!;
	const a = findProvider((await call({ action: "save", provider: { ...provider, baseUrl: aUrl }, key: keyA })).providers, aUrl);
	const b = findProvider((await call({ action: "save", provider: { ...provider, baseUrl: bUrl }, key: keyB })).providers, bUrl);
	assert.equal(a.name, aUrl);
	const def = { provider: a.id, id: pin.id };
	await call({ action: "defaults", defaults: { teaching: def } });
	const before = stored();
	const entry = before.modelServices.providers.find((p: typeof a) => p.id === a.id);
	entry.extra = "retained as stored";
	const unknown = { id: "future", type: "future-provider", extra: [1, 2] };
	before.modelServices.providers.push(unknown);
	fs.writeFileSync(settingsFile, JSON.stringify(before));
	const keys = auth();
	const deleted = await call({ action: "delete", id: a.id });
	assert.equal(deleted.providers.some((p: typeof a) => p.id === a.id), false);
	assert.equal(deleted.available.some((m: { provider: string }) => m.provider === a.id), false);
	assert.equal(deleted.defaults.teaching, undefined);
	assert.equal(deleted.trashed[0].id, a.id);
	const afterDelete = stored();
	const { trashedAt, ...retained } = afterDelete.modelServices.providers.find((p: typeof a) => p.id === a.id);
	assert.equal(new Date(trashedAt).toISOString(), trashedAt);
	assert.deepEqual(retained, entry);
	assert.deepEqual(auth(), keys);
	assert.deepEqual(afterDelete.modelServices.defaults, before.modelServices.defaults);

	const restored = await call({ action: "restore", id: a.id });
	assert.equal(restored.providers.find((p: typeof a) => p.id === a.id).keyPresent, true);
	assert.equal(restored.available.some((m: { provider: string }) => m.provider === a.id), true);
	assert.deepEqual(restored.defaults.teaching, def);
	assert.deepEqual(stored(), before);
	await call({ action: "discover", id: a.id });
	const args = upstream.mock.calls.at(-1)?.arguments as unknown as [string, RequestInit];
	assert.equal(new Headers(args[1].headers).get("authorization"), `Bearer ${keyA}`);

	const changed = await call({ action: "save", provider: { ...a, type: "anthropic" } });
	assert.equal(changed.providers.find((p: typeof a) => p.id === a.id).type, "anthropic");
	const moveAddress = await POST(new Request(url, { method: "POST", body: JSON.stringify({ action: "save", provider: { ...a, baseUrl: "https://other.example.test/v1" } }) }));
	assert.equal(moveAddress.status, 200);
	await call({ action: "delete", id: b.id });
	const purged = await call({ action: "purge", id: b.id });
	assert.deepEqual(purged.trashed, []);
	assert.equal(stored().modelServices.providers.some((p: typeof a) => p.id === b.id), false);
	assert.equal(JSON.stringify(auth()).includes(serviceKeyName(b.id)), false);
	assert.ok(JSON.stringify(auth()).includes(serviceKeyName(a.id)));
	assert.deepEqual(stored().modelServices.providers.find((p: typeof a) => p.id === unknown.id)?.extra, unknown.extra);
});

test("saving an OpenAI-compatible service returns the failed model probe reason", async (t) => {
	writeSettings({ version: 1 });
	const baseUrl = "https://unlisted.example.test/v1";
	const upstream = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
	const saved = await call({ action: "save", provider: { baseUrl, type: "openai" } });
	assert.equal(saved.discoveryWarning, "Endpoint returned HTTP 500");
	assert.equal(stored().modelServices.providers[0].baseUrl, baseUrl);
	assert.equal(upstream.mock.calls[0]?.arguments[0], `${baseUrl}/models`);
});

test("legacy provider can save an edited URL before authorizing a key", async (t) => {
	const old = "https://legacy-first.example.test/v1";
	const baseUrl = "https://legacy-edited.example.test/v1";
	const customProvider = authorizeFixture({ baseUrl: old, authMode: "apiKey", models: [{ id: "m" }] }, "previous-fixture-key");
	writeSettings({ version: 1, customProvider });
	const upstream = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => new Response(null, { status: 401 }));
	const custom = (view: { providers: { id: string; baseUrl: string; keyNeedsReentry: boolean; keyPresent: boolean }[] }) => view.providers.find((p) => p.id === "custom")!;
	assert.equal(custom(await call()).keyPresent, true);
	writeSettings({ version: 1, customProvider: { ...customProvider, baseUrl } });
	const view = custom(await call());
	assert.equal(view.baseUrl, baseUrl);
	assert.equal(view.keyNeedsReentry, true);
	assert.equal(view.keyPresent, false);
	assert.equal(piModels().getProvider("custom"), undefined);
	assert.equal(new Headers(upstream.mock.calls.at(-1)?.arguments[1]?.headers).get("authorization"), null);
	const attempt = await post({ action: "save", provider: view });
	assert.equal(attempt.status, 200);
	assert.equal((await attempt.json()).discoveryWarning, "Endpoint returned HTTP 401");
	const saved = await call({ action: "save", provider: view, key: "replacement-fixture-key" });
	assert.equal(saved.discoveryWarning, "Endpoint returned HTTP 401");
	assert.equal(custom(saved).keyNeedsReentry, false);
	assert.equal(custom(saved).keyPresent, true);
	assert.equal(new Headers(upstream.mock.calls.at(-1)?.arguments[1]?.headers).get("authorization"), "Bearer replacement-fixture-key");
});

test("model services saves and purges the legacy custom provider without constructing an internal Request", async (t) => {
	const baseUrl = "http://127.0.0.1:9/v1";
	const fixture = authorizeFixture({ baseUrl, authMode: "apiKey", models: [{ id: "original" }] }, "initial-fixture-key");
	writeSettings({ version: 1, customProvider: fixture });
	const provider = { id: "custom", name: "Custom fixture", baseUrl, authMode: "apiKey", type: "openai", models: [{ id: "manual-model", enabled: true, manual: true }] };
	const key = "replacement-route-key";
	const save = new Request(url, { method: "POST", headers: { origin: "http://local.test", "x-service-fixture": "browser-only" }, body: JSON.stringify({ action: "save", provider, key }) });
	const trash = new Request(url, { method: "POST", body: JSON.stringify({ action: "delete", id: "custom" }) });
	const purge = new Request(url, { method: "POST", headers: { origin: "http://local.test" }, body: JSON.stringify({ action: "purge", id: "custom" }) });
	const constructor = t.mock.method(globalThis, "Request", function () { throw new Error("Internal Request constructor called"); });
	const upstream = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => { throw new Error("connect ECONNREFUSED 127.0.0.1:9"); });

	const result = await POST(save);
	const saved = await result.json();
	assert.equal(result.status, 200, JSON.stringify(saved));
	assert.equal(saved.discoveryWarning, "connect ECONNREFUSED 127.0.0.1:9");
	assert.equal(stored().customProvider.baseUrl, baseUrl);
	assert.equal(stored().customProvider.manualModels, undefined);
	assert.equal(stored().modelServices.providers.find((p: { id: string }) => p.id === "custom").models.find((m: { id: string }) => m.id === "manual-model").manual, true);
	assert.equal(auth()[CUSTOM_PROVIDER.envVar], key);
	assert.equal(upstream.mock.calls[0]?.arguments[0], `${baseUrl}/models`);
	const headers = new Headers(upstream.mock.calls[0]?.arguments[1]?.headers);
	assert.equal(headers.get("authorization"), `Bearer ${key}`);
	assert.equal(headers.get("x-service-fixture"), null);
	assert.doesNotMatch(JSON.stringify(saved), /replacement-route-key/);

	assert.equal((await POST(trash)).status, 200);
	assert.equal(auth()[CUSTOM_PROVIDER.envVar], key);
	const purged = await POST(purge);
	assert.equal(purged.status, 200, await purged.text());
	assert.equal(stored().customProvider, undefined);
	assert.equal(auth()[CUSTOM_PROVIDER.envVar], undefined);
	assert.equal(constructor.mock.callCount(), 0);
});

test("Proxy rejects cross-site model service writes and the route returns the original write failure", async (t) => {
	const baseUrl = "https://legacy-existing.example.test/v1";
	const initialKey = "old-fixture-key";
	const original = authorizeFixture({ baseUrl, authMode: "apiKey", models: [{ id: "m" }] }, initialKey);
	writeSettings({ version: 1, customProvider: original });
	const key = "new-fixture-key";
	const body = { action: "save", provider: { id: "custom", type: "openai", name: "Custom", authMode: "apiKey", baseUrl }, key };
	const upstream = t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "m" }] }));
	const rejected = proxy(new NextRequest("http://localhost/api/model-services", { method: "POST", headers: { origin: "http://different.test" } }));
	assert.equal(rejected.status, 403);
	assert.equal(upstream.mock.callCount(), 0);
	const rename = fs.renameSync;
	t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (to === settingsFile) throw new Error(`ENOSPC: disk is full while saving ${key}`);
		return rename(from, to);
	});
	const failed = await POST(new Request(url, { method: "POST", body: JSON.stringify(body) }));
	assert.equal(failed.status, 500);
	assert.deepEqual(await failed.json(), { error: "ENOSPC: disk is full while saving [redacted]" });
	assert.deepEqual(stored().customProvider, original);
	assert.equal(auth()[CUSTOM_PROVIDER.envVar], initialKey);
});

test("invalid service configuration returns the original field error", async () => {
	const result = await post({ action: "save", provider: { name: "Fixture", type: "unrecognized" } });
	assert.equal(result.status, 400);
	assert.match((await result.json()).error, /"path":\s*\[\s*"type"/);
});

test("Claude Code accepts a manually saved ID for testing and translation", async (t) => {
	const pathBefore = process.env.PATH;
	const binary = path.join(data, process.platform === "win32" ? "claude.exe" : "claude");
	fs.writeFileSync(binary, "", { mode: 0o755 });
	process.env.PATH = `${data}${path.delimiter}${pathBefore ?? ""}`;
	t.after(() => { if (pathBefore === undefined) delete process.env.PATH; else process.env.PATH = pathBefore; });
	writeSettings({ version: 1, claudeCode: { enabled: true } });
	const modelIds: string[] = [];
	piModels().setProvider(createClaudeCodeProvider((model) => {
		modelIds.push(model.id);
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("OK") });
		return stream;
	}));
	const id = "claude-code";
	const provider = (await call()).providers.find((p: { id: string }) => p.id === id);
	assert.equal(provider.type, "cli");
	const manual = { id: "claude-fixture-full-name", enabled: true };
	const saved = await call({ action: "save", provider: { ...provider, models: [...provider.models, manual] } });
	assert.ok(saved.available.some((m: { provider: string; id: string }) => m.provider === id && m.id === manual.id));
	assert.equal((await call({ action: "test", id })).ok, true);
	assert.equal((await call({ action: "test", id, model: manual.id })).ok, true);
	assert.deepEqual(modelIds, [provider.models[0].id, manual.id]);
	const pin = { provider: id, id: manual.id };
	assert.deepEqual((await call({ action: "defaults", defaults: { translation: pin } })).defaults.translation, pin);
	const discovery = await POST(new Request(url, { method: "POST", body: JSON.stringify({ action: "discover", id }) }));
	assert.equal(discovery.status, 400);
	assert.equal((await discovery.json()).error, "cli_discovery_unavailable");
});

test("saves a blank service and uses the redirected model catalog", async (t) => {
	writeSettings({ version: 1 });
	const draft = (await call({ action: "save", provider: { name: "", baseUrl: "", type: "openai", authMode: "apiKey" } })).providers.at(-1);
	assert.equal(draft.name, "");
	assert.equal(draft.baseUrl, "");
	assert.equal(draft.keyPresent, false);
	const upstream = t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assert.equal(init?.redirect ?? "follow", "follow");
		return Response.json({ data: [{ id: "redirect-model" }] });
	});
	const saved = await call({ action: "save", provider: { ...draft, name: "Draft edited", baseUrl: "https://draft.example.test/v1/?api-version=example" } });
	assert.equal(saved.providers.find((p: { id: string }) => p.id === draft.id).name, "Draft edited");
	assert.equal(saved.discoveryWarning, undefined);
	assert.ok(saved.providers.find((p: { id: string }) => p.id === draft.id).models.some((model: { id: string }) => model.id === "redirect-model"));
	assert.deepEqual(upstream.mock.calls.map(call => call.arguments[0]), ["https://draft.example.test/v1/models?api-version=example"]);
});

test("model-service editor exposes stored rows when auth JSON is broken and can save a repaired custom key", async (t) => {
	const baseUrl = "https://repair.example.test/v1";
	writeSettings({ version: 1, customProvider: { baseUrl, authMode: "apiKey" } });
	fs.writeFileSync(process.env.LH_AUTH_FILE!, "{ broken");
	t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "m" }] }));
	const editing = await call();
	assert.match(editing.authError, /auth\.json/);
	const provider = editing.providers.find((p: { id: string }) => p.id === "custom");
	const repaired = await call({ action: "save", provider, key: "repair-fixture-key" });
	assert.equal(repaired.providers.find((p: { id: string }) => p.id === "custom")?.keyPresent, true);
	assert.equal(repaired.authError, undefined);
});
