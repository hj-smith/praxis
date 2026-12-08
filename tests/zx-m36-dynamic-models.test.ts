import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-zx-m36-"));
process.env.LH_DATA_DIR = dataDir;
process.env.LH_AUTH_FILE = path.join(dataDir, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const {
	canonicalModelId,
	expandEquivalentModelRoutes,
	formatDynamicModelLabel,
	isImageGenerationModel,
	isTextChatModel,
	sameCanonicalModel,
} = await import("../src/core/model-discovery.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { authorizeFixture } = await import("./helpers/custom-provider-auth.ts");
const { resetGatewayModelsForTests, refreshGatewayModels, setGatewayModels } = await import("../src/server/gateway-models.ts");
const { GET: getModels } = await import("../app/api/models/route.ts");
const { POST: postModelServices } = await import("../app/api/model-services/route.ts");
const { quotaBackupCandidates, quotaBackupSpec } = await import("../src/server/quota-backup.ts");
const { resolveAuxiliaryModelCandidates, translationModel } = await import("../src/server/dynamic-models.ts");
const { gatewayWebResearch, resolveWebResearchModels } = await import("../src/server/inbox-web-research.ts");
const { generateEducationalImage, getIllustrateConfig } = await import("../src/server/illustrate.ts");
const { resolveRegionModelCandidates } = await import("../src/server/graph-regions.ts");
const { extractModels } = await import("../src/server/custom-provider.ts");

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface FakeModelRow {
	id: string;
	modalities?: { input?: string[]; output?: string[] };
	output_modalities?: string[];
}

async function startMockGateway(
	t: import("node:test").TestContext,
	initialModels: FakeModelRow[],
	options?: {
		rejectImageModels?: Set<string>;
		rejectResearchModels?: Set<string>;
	},
) {
	let models = initialModels;
	const requests: Array<{ method: string; url: string; model?: string }> = [];
	const server = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.method === "GET" && req.url === "/v1/models") {
			requests.push({ method: "GET", url: "/v1/models" });
			res.end(JSON.stringify({ object: "list", data: models }));
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { model?: string };
		requests.push({ method: req.method ?? "POST", url: req.url ?? "", model: body.model });

		if (req.url === "/v1/images/generations") {
			if (body.model && options?.rejectImageModels?.has(body.model)) {
				res.statusCode = 404;
				res.end(JSON.stringify({ error: { message: `model ${body.model} not found` } }));
				return;
			}
			res.end(JSON.stringify({
				model: body.model,
				data: [{ b64_json: TINY_PNG_B64, mime_type: "image/png" }],
			}));
			return;
		}

		if (req.url === "/v1/responses") {
			if (body.model && options?.rejectResearchModels?.has(body.model)) {
				res.statusCode = 404;
				res.end(JSON.stringify({ error: { message: `model ${body.model} not found` } }));
				return;
			}
			res.end(JSON.stringify({
				status: "completed",
				model: body.model,
				output: [
					{
						type: "web_search_call",
						status: "completed",
						action: { url: "https://example.org/research" },
					},
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text: JSON.stringify({
									sources: [
										{
											url: "https://example.org/research",
											title: "Example Primary Source",
											summary: "验证动态模型网页调研结果。",
										},
									],
								}),
								annotations: [{ type: "url_citation", url: "https://example.org/research" }],
							},
						],
					},
				],
			}));
			return;
		}

		res.statusCode = 404;
		res.end(JSON.stringify({ error: "not_found" }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		setModels(next: FakeModelRow[]) {
			models = next;
		},
	};
}

beforeEach(() => {
	resetGatewayModelsForTests();
	delete process.env.LH_MAGPIE_BASE_URL;
	delete process.env.LH_DEFAULT_GATEWAY_URL;
	delete process.env.LH_RESEARCH_GATEWAY_URL;
	delete process.env.LH_WEB_RESEARCH_MODEL;
	delete process.env.OPENAI_API_KEY;
});

test("core discovery: equivalent channels, image output detection, and dynamic label formatting", () => {
	assert.equal(canonicalModelId("codex/gpt-6.2-sol"), "gpt-6.2-sol");
	assert.equal(canonicalModelId("chatgpt-api/gpt-6.2-sol"), "gpt-6.2-sol");
	assert.equal(sameCanonicalModel("codex/gpt-image-2", "chatgpt-api/gpt-image-2"), true);
	assert.equal(sameCanonicalModel("codex/gpt-6.2-sol", "codex/gpt-6-luna"), false);

	// Vision chat model (image input only) is NOT an image generation model
	assert.equal(isImageGenerationModel({ id: "chatgpt-api/gpt-6.2-sol", imageOutput: false }), false);
	assert.equal(isTextChatModel({ id: "chatgpt-api/gpt-6.2-sol", imageOutput: false }), true);
	// Image output capability OR image-generation naming IS detected
	assert.equal(isImageGenerationModel({ id: "custom-canvas-v3", imageOutput: true }), true);
	assert.equal(isImageGenerationModel({ id: "chatgpt-api/gpt-image-2" }), true);
	assert.equal(isTextChatModel({ id: "chatgpt-api/gpt-image-2" }), false);

	const extracted = extractModels({
		data: [
			{ id: "chatgpt-api/gpt-6.2-sol", modalities: { input: ["text", "image"], output: ["text"] } },
			{ id: "chatgpt-api/gpt-image-2", modalities: { input: ["text"], output: ["image"] } },
		],
	});
	assert.ok(extracted);
	assert.equal(extracted.find((m) => m.id === "chatgpt-api/gpt-6.2-sol")?.imageOutput, undefined);
	assert.equal(extracted.find((m) => m.id === "chatgpt-api/gpt-image-2")?.imageOutput, true);

	// Equivalent route promotion when saved spelling vanishes
	const routes = expandEquivalentModelRoutes(
		{ provider: "custom", id: "codex/gpt-image-2" },
		[
			{ provider: "custom", id: "chatgpt-api/gpt-image-2", offline: false },
			{ provider: "custom", id: "chatgpt-api/gpt-6.2-sol", offline: false },
		],
	);
	assert.equal(routes[0]?.id, "chatgpt-api/gpt-image-2");
	assert.equal(formatDynamicModelLabel("chatgpt-api/gpt-image-2"), "GPT Image 2");
});

test("scenario 1: gateway has NO grok — backup, auxiliary, translation, web research, and graph naming all auto-pick available models", async (t) => {
	const gw = await startMockGateway(t, [
		{ id: "chatgpt-api/gpt-6.2-sol", modalities: { input: ["text", "image"], output: ["text"] } },
		{ id: "codex/gpt-6.2-sol", modalities: { input: ["text", "image"], output: ["text"] } },
		{ id: "opencode-zen-free/hy4-flash-free", modalities: { input: ["text", "image"], output: ["text"] } },
	]);
	const customProvider = authorizeFixture({ baseUrl: gw.baseUrl, authMode: "keyless" });
	writeSettings({ version: 1, customProvider });
	await refreshGatewayModels({ force: true, awaitRefresh: true });

	// Backup when primary is codex/gpt-6.2-sol should automatically pick equivalent channel chatgpt-api/gpt-6.2-sol first,
	// and when primary is unrelated should pick an online lightweight model (never grok/*).
	const eqBackup = quotaBackupSpec({ provider: "custom", id: "codex/gpt-6.2-sol" });
	assert.equal(eqBackup?.id, "chatgpt-api/gpt-6.2-sol");

	const otherBackup = quotaBackupSpec({ provider: "antigravity", id: "gemini-4-neon" });
	assert.ok(otherBackup);
	assert.equal(otherBackup.provider, "custom");
	assert.equal(otherBackup.id, "opencode-zen-free/hy4-flash-free");
	assert.ok(!otherBackup.id.includes("grok"));

	// Auxiliary & translation auto-pick lightweight text model
	const aux = resolveAuxiliaryModelCandidates();
	assert.equal(aux[0]?.id, "opencode-zen-free/hy4-flash-free");
	assert.equal(translationModel().id, "opencode-zen-free/hy4-flash-free");

	// Graph region naming picks from discovered models without grok or hardcoded routes
	const regionCandidates = resolveRegionModelCandidates("fast");
	assert.ok(regionCandidates.length >= 2);
	assert.ok(regionCandidates.some((c) => c.id === "opencode-zen-free/hy4-flash-free"));

	// Web research works with zero grok models in gateway
	const research = await gatewayWebResearch("epoxy curing kinetics", {});
	assert.equal(research.pages.length, 1);
	assert.ok(!research.model.includes("grok"));
	assert.equal(research.model, "opencode-zen-free/hy4-flash-free");
});

test("scenario 2: gateway has NO codex/gpt-image-2, ONLY chatgpt-api/gpt-image-2 — both auto mode and legacy codex/ config seamlessly use chatgpt-api/gpt-image-2", async (t) => {
	const gw = await startMockGateway(
		t,
		[
			{ id: "chatgpt-api/gpt-6.2-sol", modalities: { input: ["text", "image"], output: ["text"] } },
			{ id: "chatgpt-api/gpt-image-2", modalities: { input: ["text"], output: ["image"] } },
		],
		{ rejectImageModels: new Set(["codex/gpt-image-2"]) },
	);
	const customProvider = authorizeFixture({ baseUrl: gw.baseUrl, authMode: "keyless" });

	// 2a. Automatic mode (no model specified in settings)
	writeSettings({ version: 1, customProvider });
	await refreshGatewayModels({ force: true, awaitRefresh: true });
	const autoItem = await generateEducationalImage({
		prompt: "Schematic of electrochemical double layer",
		caption: "双电层示意图",
	});
	assert.equal(autoItem.modelUsed, "chatgpt-api/gpt-image-2");
	assert.equal(autoItem.sourceLabel, "GPT Image 2");

	// 2b. Legacy settings still storing codex/gpt-image-2 automatically substitutes online equivalent chatgpt-api/gpt-image-2
	writeSettings({
		version: 1,
		customProvider,
		illustrate: { source: "custom", baseUrl: gw.baseUrl, model: "codex/gpt-image-2" },
	});
	const migratedItem = await generateEducationalImage({
		prompt: "Polymer crosslinking network",
		caption: "高分子交联网络",
	});
	assert.equal(migratedItem.modelUsed, "chatgpt-api/gpt-image-2");
	const imgRequests = gw.requests.filter((r) => r.url === "/v1/images/generations");
	assert.equal(imgRequests.at(-1)?.model, "chatgpt-api/gpt-image-2");
});

test("scenario 3: gateway has NO image models at all — auto mode gives clear Chinese error without sending hardcoded model names", async (t) => {
	const gw = await startMockGateway(t, [
		{ id: "chatgpt-api/gpt-6.2-sol", modalities: { input: ["text", "image"], output: ["text"] } },
		{ id: "opencode-zen-free/hy4-flash-free", modalities: { input: ["text"], output: ["text"] } },
	]);
	const customProvider = authorizeFixture({ baseUrl: gw.baseUrl, authMode: "keyless" });
	writeSettings({ version: 1, customProvider });
	await refreshGatewayModels({ force: true, awaitRefresh: true });

	const cfg = await getIllustrateConfig();
	assert.equal(cfg.autoModel, null);
	assert.equal(cfg.discoveredImageModels.length, 0);

	await assert.rejects(
		generateEducationalImage({
			prompt: "Stress-strain curve schematic",
			caption: "应力-应变曲线示意图",
		}),
		/未发现图片生成模型/,
	);
	assert.equal(
		gw.requests.filter((r) => r.url === "/v1/images/generations").length,
		0,
		"must not send hardcoded image model when no image model is discovered",
	);
});

test("on-demand gateway refresh surfaces newly recovered models immediately and honors user-selected defaults", async (t) => {
	const gw = await startMockGateway(t, [
		{ id: "opencode-zen-free/hy4-flash-free", modalities: { input: ["text"], output: ["text"] } },
	]);
	const customProvider = authorizeFixture({ baseUrl: gw.baseUrl, authMode: "keyless" });
	writeSettings({ version: 1, customProvider });

	const firstRes = await getModels(new Request("http://localhost/api/models"));
	assert.equal(firstRes.status, 200);
	const firstCatalog = await firstRes.json();
	assert.deepEqual(
		firstCatalog.models.filter((m: { provider: string }) => m.provider === "custom").map((m: { id: string }) => m.id),
		["opencode-zen-free/hy4-flash-free"],
	);

	// Subscription recovers and gateway exposes new chat + image models
	gw.setModels([
		{ id: "opencode-zen-free/hy4-flash-free", modalities: { input: ["text"], output: ["text"] } },
		{ id: "chatgpt-api/gpt-6.2-sol", modalities: { input: ["text", "image"], output: ["text"] } },
		{ id: "chatgpt-api/gpt-image-2", modalities: { input: ["text"], output: ["image"] } },
	]);
	const refreshedRes = await getModels(new Request("http://localhost/api/models?refresh=1"));
	assert.equal(refreshedRes.status, 200);
	const refreshedCatalog = await refreshedRes.json();
	const customModels = refreshedCatalog.models.filter((m: { provider: string }) => m.provider === "custom");
	assert.deepEqual(
		customModels.map((m: { id: string }) => m.id).sort(),
		["chatgpt-api/gpt-6.2-sol", "chatgpt-api/gpt-image-2", "opencode-zen-free/hy4-flash-free"],
	);
	assert.equal(customModels.find((m: { id: string }) => m.id === "chatgpt-api/gpt-image-2")?.imageOutput, true);

	// Save explicit user defaults for backup, webResearch, imageGeneration, auxiliary
	const saveRes = await postModelServices(new Request("http://localhost/api/model-services", {
		method: "POST",
		body: JSON.stringify({
			action: "defaults",
			defaults: {
				backup: { provider: "custom", id: "chatgpt-api/gpt-6.2-sol" },
				webResearch: { provider: "custom", id: "chatgpt-api/gpt-6.2-sol" },
				imageGeneration: { provider: "custom", id: "chatgpt-api/gpt-image-2" },
				auxiliary: { provider: "custom", id: "opencode-zen-free/hy4-flash-free" },
			},
		}),
	}));
	assert.equal(saveRes.status, 200, await saveRes.clone().text());

	assert.equal(quotaBackupCandidates({ provider: "antigravity", id: "gemini-4-neon" })[0]?.id, "chatgpt-api/gpt-6.2-sol");
	const webResolved = await resolveWebResearchModels({});
	assert.equal(webResolved.candidates[0], "chatgpt-api/gpt-6.2-sol");
	assert.equal(translationModel().id, "opencode-zen-free/hy4-flash-free");
	// Also verify setGatewayModels updates immediately
	setGatewayModels("custom", gw.baseUrl, [{ id: "chatgpt-api/gpt-image-2", imageOutput: true }]);
	const afterSet = await getIllustrateConfig();
	assert.equal(afterSet.autoModel, "chatgpt-api/gpt-image-2");
});
