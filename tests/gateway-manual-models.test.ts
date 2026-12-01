import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { ModelCatalogResponse, ModelService, ServiceModel } from "../src/core/index.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-gateway-manual-"));
process.env.LH_DATA_DIR = directory;
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
after(() => fs.rmSync(directory, { recursive: true, force: true }));

const { GET: getModels } = await import("../app/api/models/route.ts");
const { GET: getServices, POST: postService } = await import("../app/api/model-services/route.ts");
const legacy = await import("../app/api/custom-provider/route.ts");
const { authorizeFixture } = await import("./helpers/custom-provider-auth.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");

const url = "http://localhost/api/model-services";
const manualId = "deepseek-v4.1-flash-test";
const online = "deepseek-current";
const secondOnline = "vision-current";
const reason = "Fixture gateway: requested model is unknown";
type PanelService = Omit<ModelService, "models"> & { models: (ServiceModel & { offline?: boolean })[] };
const providers = async (response: Response): Promise<PanelService[]> => {
	assert.equal(response.status, 200, await response.clone().text());
	return (await response.json()).providers;
};
const save = (provider: Partial<ModelService>) => postService(new Request(url, {
	method: "POST", body: JSON.stringify({ action: "save", provider }),
}));
const view = async (id: string) => {
	const provider = (await providers(await getServices(new Request(url)))).find(entry => entry.id === id);
	assert.ok(provider);
	return provider;
};
const catalogRows = async (provider: string) => {
	const result = await getModels();
	assert.equal(result.status, 200, await result.clone().text());
	const catalog: ModelCatalogResponse = await result.json();
	return catalog.models.filter(row => row.provider === provider);
};

async function fakeGateway(t: import("node:test").TestContext) {
	const requests: string[] = [];
	let advertised = [online, secondOnline];
	const gateway = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/v1/models") {
			requests.push("GET /models");
			res.end(JSON.stringify({ data: advertised.map(id => ({ id, limit: { context: 32768, output: 4096 } })) }));
			return;
		}
		assert.equal(req.url, "/v1/chat/completions");
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		requests.push(JSON.parse(Buffer.concat(chunks).toString()).model);
		res.statusCode = 404;
		res.end(JSON.stringify({ error: { message: reason, code: "model_not_found" } }));
	});
	gateway.listen(0, "127.0.0.1");
	await once(gateway, "listening");
	t.after(() => new Promise<void>((resolve, reject) => gateway.close(error => error ? reject(error) : resolve())));
	const address = gateway.address();
	assert.ok(address && typeof address === "object");
	return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests, advertise: (ids: string[]) => { advertised = ids; } };
}

for (const kind of ["custom", "managed"]) test(`${kind}: hand-added ID reaches the slot, retired discoveries stay in settings`, async (t) => {
	const { baseUrl, requests, advertise } = await fakeGateway(t);
	const retired = Array.from({ length: 28 }, (_, i) => ({ id: `retired-${i + 1}`, enabled: true }));
	const pin: ServiceModel = { id: online, enabled: true, image: true, reasoning: true, levels: ["off", "high"], context: 65536, maxTokens: 8192 };
	const initial = { name: "Gateway fixture", baseUrl, type: "openai" as const, authMode: "keyless" as const, models: [pin, ...retired] };
	let id: string;
	if (kind === "custom") {
		const customProvider = authorizeFixture({ baseUrl, authMode: "keyless", models: retired });
		writeSettings({ version: 1, graph: { enabled: false }, customProvider, modelServices: { providers: [{ ...initial, id: "custom" }] } });
		id = "custom";
	} else {
		writeSettings({ version: 1 });
		const service = (await providers(await save(initial))).find(provider => provider.name === initial.name);
		assert.ok(service);
		id = service.id;
	}
	const before = await catalogRows(id);
	assert.deepEqual(before.map(row => row.id), [online, secondOnline]);
	const service = await view(id);
	assert.equal(service.models.filter(row => row.offline).length, 28);
	const countBeforeSave = requests.length;
	const saved = (await providers(await save({ ...service, models: [...service.models, { id: manualId, enabled: true, manual: true }] }))).find(entry => entry.id === id);
	assert.ok(saved?.models.find(row => row.id === manualId)?.offline);
	assert.equal(requests.length, countBeforeSave, "a list-only edit does not reconnect");
	const rows = await catalogRows(id);
	assert.equal(rows.length, 3);
	assert.equal(rows.find(row => row.id === manualId)?.offline, true);
	const model = rows.find(row => row.id === online)!;
	assert.deepEqual(model.input, ["text", "image"]);
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.supportedLevels, ["off", "high"]);
	assert.deepEqual([model.contextWindow, model.maxTokens], [65536, 8192]);

	if (kind === "custom") {
		const persisted = readSettings()!.customProvider;
		assert.deepEqual(Object.keys(persisted ?? {}).sort(), ["authMode", "baseUrl", "credentialBindingId"]);
		const legacyView = await legacy.GET(new Request("http://localhost/api/custom-provider")).json();
		assert.deepEqual(legacyView.manualModels, [manualId]);
		const response = await PUT(new Request("http://localhost/api/settings/models", {
			method: "PUT", body: JSON.stringify({ strong: { model: { provider: id, id: manualId }, thinkingLevel: "off" } }),
		}), { params: Promise.resolve({ section: "models" }) });
		assert.equal(response.status, 200, await response.clone().text());
		const chat = chatStore.createChat("Hand-added gateway model");
		const turn = await handleChatInput(chat.id, { type: "text", text: "hello" }, options =>
			createTeacherAgent(undefined, { ...options, tools: {} }));
		assert.equal(turn.status, 200, await turn.clone().text());
		const handle = runningTurn(chat.id);
		assert.ok(handle);
		assert.match(await new Response(handle.subscribe()).text(), new RegExp(reason));
		assert.equal(requests.at(-1), manualId);
	}

	advertise([online, secondOnline, manualId]);
	assert.equal((await postService(new Request(url, { method: "POST", body: JSON.stringify({ action: "discover", id }) }))).status, 200);
	assert.equal((await catalogRows(id)).find(row => row.id === manualId)?.offline, undefined);
	advertise([online, secondOnline]);
	assert.equal((await postService(new Request(url, { method: "POST", body: JSON.stringify({ action: "discover", id }) }))).status, 200);
	const latest = await view(id);
	await providers(await save({ ...latest, models: latest.models.filter(row => row.id !== manualId) }));
	assert.deepEqual((await catalogRows(id)).map(row => row.id), [online, secondOnline]);
	assert.equal((await view(id)).models.some(row => row.id === manualId), false);
});

test("a legacy manual-only list is readable without saving and can be removed after migration", async (t) => {
	const { baseUrl } = await fakeGateway(t);
	const customProvider = authorizeFixture({ baseUrl, authMode: "keyless", manualModels: ["foo"] });
	writeSettings({ version: 1, customProvider });
	const panel = await view("custom");
	assert.equal(panel.models.find(row => row.id === "foo")?.manual, true);
	assert.equal((await catalogRows("custom")).find(row => row.id === "foo")?.offline, true);
	assert.equal(readSettings()!.modelServices, undefined, "read does not migrate on disk");
	await providers(await save({ ...panel, models: panel.models.filter(row => row.id !== "foo") }));
	assert.equal(readSettings()!.customProvider?.manualModels, undefined);
	assert.equal((await catalogRows("custom")).some(row => row.id === "foo"), false);
	const oldEndpoint = await legacy.GET(new Request("http://localhost/api/custom-provider")).json();
	assert.deepEqual(oldEndpoint.manualModels, []);
});
