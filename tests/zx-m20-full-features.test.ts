import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const testData = mkdtempSync(join(tmpdir(), "lh-zx-m20-data-"));
process.env.LH_DATA_DIR = testData;
process.env.LH_AUTH_FILE = join(testData, "auth.json");
after(() => rmSync(testData, { recursive: true, force: true }));

const { SETTINGS_FILE } = await import("../config.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const { authStore } = await import("../src/store/auth.ts");
const { inspectExternalClis, maybeAutoEnableAntigravitySpeech } = await import("../src/server/external-cli.ts");
const { generateEducationalImage, getIllustrateConfig } = await import("../src/server/illustrate.ts");
const { probeLocalGateway, connectLocalGateway } = await import("../src/server/gateway-probe.ts");
const { extractInterfaceAddresses } = await import("../src/server/network-info.ts");
const { parseIllustrateSettingsBody, parseRemoteAccessSettingsBody } = await import("../src/server/settings-body.ts");
const { sanitizeUserSettings } = await import("../src/core/settings.ts");

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

beforeEach(() => {
	rmSync(SETTINGS_FILE, { force: true });
	rmSync(process.env.LH_AUTH_FILE!, { force: true });
	delete process.env.OPENAI_API_KEY;
	delete process.env.LH_IMAGE_API_KEY;
	delete process.env.LH_MAGPIE_BASE_URL;
	delete process.env.LH_MAGPIE_API_KEY;
});

test("external CLI overview auto-enables ready Antigravity unless explicitly disabled, while keeping Claude Code opt-in", async () => {
	writeSettings({ version: 1 });
	const first = await inspectExternalClis({
		inspectAntigravity: async () => ({ state: "ready", models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }] }),
		inspectClaude: async () => ({ state: "meets-minimum", version: "2.1.337", minimumVersion: "2.1.259" }),
		inspectClaudeAuth: async () => true,
	});
	assert.equal(first.antigravity.enabled, true);
	assert.equal(first.antigravity.autoEnabled, true);
	assert.equal(first.claudeCode.installed, true);
	assert.equal(first.claudeCode.signedIn, true);
	assert.equal(first.claudeCode.enabled, false);

	writeSettings({ version: 1, antigravity: { enabled: false } });
	const second = await inspectExternalClis({
		inspectAntigravity: async () => ({ state: "ready", models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }] }),
		inspectClaude: async () => ({ state: "not-found", version: null, minimumVersion: "2.1.259" }),
		inspectClaudeAuth: async () => false,
	});
	assert.equal(second.antigravity.enabled, false);
	assert.equal(second.antigravity.explicitlyDisabled, true);

	writeSettings({ version: 1 });
	const autoSpeech = await maybeAutoEnableAntigravitySpeech(
		async () => ({ state: "ready", models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }] }),
		() => "C:\\fake\\agy.exe",
	);
	assert.equal(autoSpeech, true);
	assert.equal(readSettings()?.antigravity?.enabled, true);
});

test("illustrate config & image generation support OpenAI key, custom OpenAI-compatible endpoint, and env fallback", async () => {
	authStore.setAuthVar("OPENAI_API_KEY", "sk-test-openai-key-1234567890");
	const calls: Array<{ url: string; auth?: string; model?: string }> = [];
	const mockFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
		calls.push({ url, auth: headers.Authorization, model: body.model });
		return Response.json({ model: body.model, data: [{ b64_json: TINY_PNG_B64, mime_type: "image/png" }] });
	};

	const openaiItem = await generateEducationalImage(
		{ prompt: "Crystal lattice", caption: "晶格结构" },
		{ fetchImpl: mockFetch, readSettings: () => ({ version: 1, illustrate: { source: "openai" } }) },
	);
	assert.equal(openaiItem.modelUsed, "gpt-image-1");
	assert.equal(calls[0]!.url, "https://api.openai.com/v1/images/generations");
	assert.equal(calls[0]!.auth, "Bearer sk-test-openai-key-1234567890");

	authStore.setAuthVar("LH_IMAGE_API_KEY", "sk-custom-img-9876543210");
	const customItem = await generateEducationalImage(
		{ prompt: "Polymer chain", caption: "高分子链" },
		{
			fetchImpl: mockFetch,
			readSettings: () => ({ version: 1, illustrate: { source: "custom", baseUrl: "https://img.example.com/v1", model: "flux-pro" } }),
		},
	);
	assert.equal(customItem.modelUsed, "flux-pro");
	assert.equal(calls[1]!.url, "https://img.example.com/v1/images/generations");
	assert.equal(calls[1]!.auth, "Bearer sk-custom-img-9876543210");

	writeSettings({ version: 1, illustrate: { source: "custom", baseUrl: "https://img.example.com/v1" } });
	const snapshot = await getIllustrateConfig();
	assert.equal(snapshot.source, "custom");
	assert.equal(snapshot.customKeyPresent, true);
});

test("gateway probe checks OpenAI /models shape before accepting local gateway", async () => {
	const fakeNonGateway = await probeLocalGateway(async () => new Response("<html>other</html>", { status: 200 }));
	assert.equal(fakeNonGateway.detected, false);

	const realGateway = await probeLocalGateway(async () => Response.json({ object: "list", data: [{ id: "codex/gpt-6.2" }, { id: "claude-opus-5-5" }] }));
	assert.equal(realGateway.detected, true);
	assert.equal(realGateway.modelsCount, 2);

	const connected = await connectLocalGateway(async (url) => {
		if (String(url).endsWith("/models")) {
			return Response.json({ object: "list", data: [{ id: "gemini-4-hydrogen" }] });
		}
		throw new Error("unexpected url");
	});
	assert.equal(connected.provider.name, "Magpie");
	assert.equal(connected.modelCount, 1);
});

test("network interface extractor separates LAN, virtual adapters, and Tailscale IPs", () => {
	const { lanIps, tailscaleIp } = extractInterfaceAddresses({
		Loopback: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00", internal: true, cidr: "127.0.0.1/8" }],
		Tailscale: [{ address: "100.108.61.44", netmask: "255.192.0.0", family: "IPv4", mac: "00:00", internal: false, cidr: "100.108.61.44/10" }],
		"vEthernet (WSL)": [{ address: "172.25.16.1", netmask: "255.255.240.0", family: "IPv4", mac: "00:00", internal: false, cidr: "172.25.16.1/20" }],
		"Wi-Fi": [{ address: "192.168.1.88", netmask: "255.255.255.0", family: "IPv4", mac: "00:00", internal: false, cidr: "192.168.1.88/24" }],
	});
	assert.equal(tailscaleIp, "100.108.61.44");
	assert.deepEqual(lanIps, ["192.168.1.88", "172.25.16.1"]);
});

test("settings parsers and sanitizers validate illustrate and remoteAccess strictly", () => {
	assert.equal(parseIllustrateSettingsBody({ source: "openai", model: "gpt-image-1" }).ok, true);
	assert.equal(parseIllustrateSettingsBody({ source: "invalid" }).ok, false);
	assert.equal(parseRemoteAccessSettingsBody({ enabled: true, port: 3456 }).ok, true);
	assert.equal(parseRemoteAccessSettingsBody({ enabled: true, port: 80 }).ok, false);
	const sanitized = sanitizeUserSettings({
		version: 1,
		illustrate: { source: "custom", baseUrl: "https://img.example.com/v1/", model: "gpt-image-1" },
		remoteAccess: { enabled: true, port: 3456 },
		speech: { enabled: true },
	});
	assert.equal(sanitized?.illustrate?.baseUrl, "https://img.example.com/v1");
	assert.deepEqual(sanitized?.remoteAccess, { enabled: true, port: 3456 });
	assert.deepEqual(sanitized?.speech, { enabled: true });
});
