import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "lh-services-trash-"));
process.env.LH_DATA_DIR = data;
process.env.LH_AUTH_FILE = path.join(data, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
after(() => fs.rmSync(data, { recursive: true, force: true }));

const { GET, POST } = await import("../app/api/model-services/route.ts");
const { serviceKeyName } = await import("../src/server/model-service-runtime.ts");
const settingsFile = path.join(data, "settings.json");
const stored = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));
const auth = () => JSON.parse(fs.readFileSync(process.env.LH_AUTH_FILE!, "utf8"));
const url = "http://local.test/api/model-services";
const call = async (body?: Record<string, unknown>) => {
	const res = body ? await POST(new Request(url, { method: "POST", body: JSON.stringify(body) })) : await GET(new Request(url));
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
	assert.equal((await moveAddress.json()).error, "new_key_required");
	await call({ action: "delete", id: b.id });
	const purged = await call({ action: "purge", id: b.id });
	assert.deepEqual(purged.trashed, []);
	assert.equal(stored().modelServices.providers.some((p: typeof a) => p.id === b.id), false);
	assert.equal(JSON.stringify(auth()).includes(serviceKeyName(b.id)), false);
	assert.ok(JSON.stringify(auth()).includes(serviceKeyName(a.id)));
	assert.deepEqual(stored().modelServices.providers.find((p: typeof a) => p.id === unknown.id), unknown);
});
