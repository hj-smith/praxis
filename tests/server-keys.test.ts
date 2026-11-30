import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";
import { getEnvApiKey } from "../node_modules/@earendil-works/pi-ai/dist/env-api-keys.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-server-keys-"));
const auth = path.join(tmp, "auth.json");
process.env.LH_AUTH_FILE = auth;
process.env.LH_DATA_DIR = tmp;
delete process.env.LH_IGNORE_ENV_KEYS;
process.env.OPENAI_API_KEY = "env-key";
process.env.BRAVE_API_KEY = "engine-env-key";
delete process.env.FUTURE_PLANS_TOKEN;
delete process.env.TAVILY_API_KEY;
const initial = {
	OPENAI_API_KEY: "boot-key",
	FUTURE_PLANS_TOKEN: "old-token",
	futureMetadata: { version: 2 },
};
fs.writeFileSync(auth, JSON.stringify(initial));

const { initAuthEnv, keyValue, keyStatuses } = await import("../src/server/keys.ts");
const { GET } = await import("../app/api/keys/route.ts");
const { PUT, DELETE } = await import("../app/api/keys/[id]/route.ts");
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const put = (id: string, value: string) => PUT(new Request("http://localhost", {
	method: "PUT", body: JSON.stringify({ value }),
}), context(id));
const remove = (id: string) => DELETE(new Request("http://localhost", { method: "DELETE" }), context(id));
const readFile = () => JSON.parse(fs.readFileSync(auth, "utf8"));

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

it("old auth.json opens and overlays the launch key used by pi-ai", async () => {
	initAuthEnv();
	const response = await GET();
	assert.equal(response.status, 200);
	const { keys } = await response.json();
	const openai = keys.find((s: { id: string }) => s.id === "OPENAI_API_KEY");
	assert.equal(openai.source, "file");
	assert.equal(openai.overridesEnv, true);
	assert.equal(openai.masked, "…-key (8 chars)");
	assert.equal(keyValue("OPENAI_API_KEY"), "boot-key");
	assert.equal(getEnvApiKey("openai"), "boot-key");
	assert.equal(process.env.FUTURE_PLANS_TOKEN, "old-token");
	assert.deepEqual(readFile(), initial);
});

it("OpenAI can save xyz-123 followed by ui-key; delete restores env-key in both lookups", async () => {
	const response = await put("OPENAI_API_KEY", "xyz-123");
	assert.equal(response.status, 200);
	assert.equal(readFile().OPENAI_API_KEY, "xyz-123");
	assert.equal((await response.json()).status.overridesEnv, true);
	assert.equal(getEnvApiKey("openai"), "xyz-123");
	assert.equal((await put("OPENAI_API_KEY", "ui-key")).status, 200);
	assert.equal(getEnvApiKey("openai"), "ui-key");
	assert.equal(keyValue("OPENAI_API_KEY"), "ui-key");
	const deleted = await remove("OPENAI_API_KEY");
	assert.equal(deleted.status, 200);
	assert.equal((await deleted.json()).status.source, "env");
	assert.equal(getEnvApiKey("openai"), "env-key");
	assert.equal(keyValue("OPENAI_API_KEY"), "env-key");
	assert.equal(readFile().OPENAI_API_KEY, undefined);
});

it("uncatalogued file keys and curated short keys can be edited and deleted", async () => {
	for (const [id, value] of [["FUTURE_PLANS_TOKEN", "a"], ["TAVILY_API_KEY", "x y"]] as const) {
		const response = await put(id, value);
		assert.equal(response.status, 200);
		assert.equal((await response.json()).status.masked, `•••• (${value.length} chars)`);
		assert.equal(readFile()[id], value);
		assert.equal(process.env[id], value);
		const result = await remove(id);
		assert.equal(result.status, 200);
		assert.equal((await result.json()).status.present, false);
		assert.equal(readFile()[id], undefined);
		assert.equal(process.env[id], undefined);
	}
	initAuthEnv();
	assert.equal(process.env.FUTURE_PLANS_TOKEN, undefined);
	assert.deepEqual(readFile().futureMetadata, initial.futureMetadata);
});

it("bad JSON returns the file error for GET, PUT and DELETE while env keys still resolve", async () => {
	const valid = fs.readFileSync(auth);
	const broken = Buffer.from('{"unclosed":]');
	fs.writeFileSync(auth, broken);
	try {
		for (const response of [await GET(), await put("OPENAI_API_KEY", "replacement"), await remove("OPENAI_API_KEY")]) {
			assert.equal(response.status, 500);
			assert.match((await response.json()).error, /auth\.json：不是有效的 JSON/);
		}
		assert.equal(keyValue("OPENAI_API_KEY"), "env-key");
		assert.equal(keyValue("BRAVE_API_KEY"), "engine-env-key");
		assert.equal(getEnvApiKey("openai"), "env-key");
		assert.equal(keyStatuses().find(s => s.id === "OPENAI_API_KEY")?.source, "env");
		assert.deepEqual(fs.readFileSync(auth), broken);
	} finally {
		fs.writeFileSync(auth, valid);
	}
});
