import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-settings-admission-"));
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const settingsFile = path.join(process.env.LH_DATA_DIR, "settings.json");
const initial = {
	version: 1,
	agent: { workerRequestConcurrency: 1, tools: { research: false }, graphTools: { enabled: false } },
	general: { autoUpdate: false },
	futureSection: { preserved: true },
};
fs.writeFileSync(settingsFile, JSON.stringify(initial));
const { GET } = await import("../app/api/settings/route.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { effectiveSettings } = await import("../src/server/stores.ts");
after(() => fs.rmSync(directory, { recursive: true, force: true }));

async function put(body: unknown) {
	return PUT(new Request("http://localhost/api/settings/agent", {
		method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
	}), { params: Promise.resolve({ section: "agent" }) });
}

test("settings keep legacy concurrency data across loads and saves", async () => {
	assert.deepEqual((await (await GET()).json()).settings, initial);
	assert.equal(Object.hasOwn(effectiveSettings().agent, "workerRequestConcurrency"), false);
	const { workerRequestConcurrency: _legacy, ...siblings } = initial.agent;
	assert.equal((await put({ ...siblings, tools: { research: true } })).status, 200);
	const updated = { ...initial, agent: { ...initial.agent, tools: { research: true } } };
	assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), updated);
	for (const workerRequestConcurrency of [1.5, "2", null]) {
		assert.equal((await put({ ...updated.agent, workerRequestConcurrency })).status, 200);
		const stored = { ...updated, agent: { ...updated.agent, workerRequestConcurrency } };
		assert.deepEqual((await (await GET()).json()).settings, stored);
		assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), stored);
		assert.equal(Object.hasOwn(effectiveSettings().agent, "workerRequestConcurrency"), false);
	}
});
