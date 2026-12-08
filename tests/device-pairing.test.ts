import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after as nodeAfter, test as nodeTest } from "node:test";
import { NextRequest } from "next/server.js";

// The repository runs node:test. Vitest can run the same cases with --globals.
const runner = globalThis as {
	test?: (name: string, run: () => void | Promise<void>) => void;
	afterAll?: (cleanup: () => void) => void;
};
const test = runner.test ?? nodeTest;
const after = runner.afterAll ?? nodeAfter;
const origin = "http://127.0.0.1:40194";
const secret = "x".repeat(64);
const desktop = { "x-learnharness-desktop": secret };
const data = mkdtempSync(join(tmpdir(), "praxis-device-test-"));
process.env.LH_DATA_DIR = data;
process.env.LH_AUTH_FILE = join(data, "auth.json");
process.env.LH_DESKTOP_API_SECRET = secret;
after(() => rmSync(data, { recursive: true, force: true }));

const { config, proxy } = await import("../proxy.ts");
const { unstable_doesMiddlewareMatch } = await import("next/experimental/testing/server.js");
const { GET: status } = await import("../app/api/device-pair/status/route.ts");
const { POST: settings } = await import("../app/api/device-pair/settings/route.ts");
const { POST: codes } = await import("../app/api/device-pair/codes/route.ts");
const { POST: exchange } = await import("../app/api/device-pair/exchange/route.ts");
const { GET: ping } = await import("../app/api/device-pair/ping/route.ts");
const { DELETE: revoke } = await import("../app/api/device-pair/devices/[id]/route.ts");
const { GET: health } = await import("../app/api/health/route.ts");
const { GET: barkSettings, PUT: saveBarkSettings } = await import("../app/api/device-pair/bark/route.ts");
const { POST: barkPush } = await import("../app/api/device-pair/push/route.ts");
const { feedbackCredentials } = await import("../src/server/feedback.ts");
const { createPairingCode, getPairingState, setPairingEnabled } = await import("../src/server/device-pairing.ts");

function request(path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) {
	return new NextRequest(origin + path, {
		method,
		headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const incoming = (code: string) => request("/api/device-pair/exchange", "POST", {}, { code, deviceName: "试用手机", platform: "ios" });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const enable = () => {
	setPairingEnabled(false);
	setPairingEnabled(true);
};

test("pairing defaults off, rejects remote credentials, and keeps desktop access", async () => {
	assert.equal(getPairingState().enabled, false);
	assert.equal(getPairingState().activeCodeCount, 0);
	assert.equal(proxy(request("/api/health", "GET", bearer("unknown"))).status, 403);
	assert.equal(codes(request("/api/device-pair/codes", "POST", desktop)).status, 403);
	assert.equal((await exchange(incoming("000000"))).status, 403);
	assert.equal(ping(request("/api/device-pair/ping", "GET", bearer("unknown"))).status, 403);
	assert.equal(proxy(request("/api/settings/keys", "GET", desktop)).headers.get("x-middleware-next"), "1");
	assert.equal((await settings(request("/api/device-pair/settings", "POST", desktop, { enabled: "true" }))).status, 400);
});

test("issues six-digit codes for five minutes, keeps five, and rejects an evicted, wrong, or expired code", async () => {
	enable();
	const realNow = Date.now;
	let now = realNow();
	Date.now = () => now;
	try {
		const issued = codes(request("/api/device-pair/codes", "POST", desktop));
		assert.equal(issued.status, 200);
		const first = await issued.json() as { code: string; expiresAt: string };
		assert.match(first.code, /^\d{6}$/);
		assert.equal(Date.parse(first.expiresAt), now + 300_000);
		let latest = first;
		for (let index = 0; index < 5; index++) latest = createPairingCode();
		assert.equal(getPairingState().activeCodeCount, 5);
		assert.equal((await exchange(incoming(first.code))).status, 401);
		assert.equal((await exchange(incoming("wrong"))).status, 401);
		now += 300_000;
		assert.equal((await exchange(incoming(latest.code))).status, 401);
		assert.equal(getPairingState().activeCodeCount, 0);
	} finally {
		Date.now = realNow;
	}
});

test("limits code guesses across clients and resumes exchange after the window", async () => {
	enable();
	const realNow = Date.now;
	let now = realNow();
	Date.now = () => now;
	try {
		const active = createPairingCode();
		for (let index = 0; index < 10; index++) assert.equal((await exchange(incoming("wrong"))).status, 401);
		const limited = await exchange(incoming(active.code));
		assert.equal(limited.status, 429);
		assert.equal(limited.headers.get("Retry-After"), "60");
		now += 60_000;
		assert.equal((await exchange(incoming(active.code))).status, 200);
	} finally {
		Date.now = realNow;
	}
});

test("exchanges once, stores only the hash, admits learning routes, and refuses management", async () => {
	enable();
	const { code } = createPairingCode();
	const exchangeRequest = incoming(code);
	assert.equal(proxy(exchangeRequest).headers.get("x-middleware-next"), "1");
	const responses = await Promise.all([exchange(exchangeRequest), exchange(incoming(code))]);
	const success = responses.find(response => response.status === 200);
	assert.deepEqual(responses.map(response => response.status).sort(), [200, 401]);
	assert.ok(success);
	assert.equal(success.headers.get("Cache-Control"), "no-store");
	const { token, deviceId, serverName, protocolVersion } = await success.json() as Record<string, string>;
	assert.equal(protocolVersion, "0.1");
	assert.ok(serverName && token && deviceId);
	const raw = readFileSync(join(data, "device-tokens.json"), "utf8");
	assert.ok(raw.includes(createHash("sha256").update(token).digest("hex")));
	assert.ok(!raw.includes(token));
	assert.ok(!JSON.stringify(getPairingState().devices).includes("tokenHash"));
	const pingRequest = request("/api/device-pair/ping", "GET", bearer(token));
	assert.equal(proxy(pingRequest).headers.get("x-middleware-next"), "1");
	assert.deepEqual(await ping(pingRequest).json(), { ok: true, serverName, protocolVersion, deviceId, deviceName: "试用手机" });
	assert.ok(getPairingState().devices.find(device => device.id === deviceId)?.lastUsedAt);
	assert.equal(ping(request("/api/device-pair/ping", "GET", { "x-praxis-device-token": token })).status, 200);
	assert.equal(ping(request("/api/device-pair/ping", "GET", bearer("wrong"))).status, 401);
	for (const path of ["/api/health", "/api/chats", "/api/chats/123", "/api/graph/nodes", "/api/review/queue", "/api/language/story",
		"/api/plan/items", "/api/today", "/api/companion", "/api/library", "/api/profile", "/api/speech/tts"]) {
		assert(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: origin + path }), path);
		assert.equal(proxy(request(path, "GET", bearer(token))).headers.get("x-middleware-next"), "1", path);
	}
	assert.deepEqual(await health().json(), { ok: true });
	for (const [method, path] of [
		["GET", "/api/settings"], ["GET", "/api/models"], ["GET", "/api/model-services"],
		["GET", "/api/claude-code"], ["GET", "/api/antigravity"], ["PUT", "/api/settings/models"],
		["GET", "/api/activity"], ["GET", "/api/events"], ["GET", "/api/plugins"], ["GET", "/api/missions"], ["GET", "/api/missions/sample"],
		["POST", "/api/missions"], ["PATCH", "/api/missions/sample"], ["DELETE", "/api/missions/sample"],
		["POST", "/api/missions/sample"], ["POST", "/api/missions/sample/restore"], ["POST", "/api/missions/sample/prune"],
		["POST", "/api/micro-lab"], ["POST", "/api/feynman"], ["POST", "/api/arena"],
		["PUT", "/api/settings/appearance"], ["PUT", "/api/settings/graph"], ["PUT", "/api/settings/compaction"],
		["PUT", "/api/settings/agent"], ["PUT", "/api/settings/antigravity"], ["PUT", "/api/settings/claudeCode"],
		["POST", "/api/chat"], ["POST", "/api/model-services"], ["POST", "/api/activity/abort"],
	] as const) {
		assert.equal(proxy(request(path, method, bearer(token))).headers.get("x-middleware-next"), "1", path);
	}
	for (const [method, path] of [
		["GET", "/api/settings/keys"], ["GET", "/api/keys"], ["GET", "/api/auth/example"], ["GET", "/api/chatgpt"],
		["PUT", "/api/settings/general"], ["POST", "/api/models"], ["POST", "/api/antigravity/speech"],
		["GET", "/api/subscriptions"], ["POST", "/api/plugins"], ["GET", "/api/device-pair/status"],
		["GET", "/api/missions/sample/restore"],
		["POST", "/api/device-pair/settings"], ["POST", "/api/device-pair/codes"],
		["DELETE", `/api/device-pair/devices/${deviceId}`], ["GET", "/api/chats-secret"], ["POST", "/api/device-pair/ping"],
	] as const) {
		assert(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: origin + path }), path);
		assert.equal(proxy(request(path, method, bearer(token))).status, 403, path);
	}
	const snapshot = await status(request("/api/device-pair/status", "GET", desktop)).json();
	assert.equal(snapshot.enabled, true);
	assert.equal(snapshot.activeCodeCount, 0);
	assert.ok(!JSON.stringify(snapshot).includes("tokenHash"));
	const update = (enabled: boolean) => settings(request("/api/device-pair/settings", "POST", desktop, { enabled }));
	const pending = createPairingCode();
	assert.deepEqual(await (await update(false)).json(), { enabled: false });
	assert.equal(ping(pingRequest).status, 403);
	assert.equal(proxy(request("/api/chats", "GET", bearer(token))).status, 403);
	assert.equal((await exchange(incoming(pending.code))).status, 403);
	assert.deepEqual(await (await update(true)).json(), { enabled: true });
	assert.equal(ping(pingRequest).status, 200);
	assert.equal((await exchange(incoming(pending.code))).status, 401);
	const context = { params: Promise.resolve({ id: deviceId }) };
	assert.equal((await revoke(request(`/api/device-pair/devices/${deviceId}`, "DELETE", desktop), context)).status, 200);
	assert.equal(ping(pingRequest).status, 401);
	assert.equal(proxy(request("/api/chats", "GET", bearer(token))).status, 403);
	assert.ok(getPairingState().devices.find(device => device.id === deviceId)?.revokedAt);
});

test("public browser pairing preserves the requested path, stores a revocable cookie and authorizes feedback", async () => {
	delete process.env.LH_DESKTOP_API_SECRET;
	const remote = { "x-praxis-remote": "1" };
	try {
		enable();
		for (const path of ["/", "/read", "/api", "/api/chats", "/api/settings", "/api/chat", "/api/praxis-plugin/host"]) {
			assert(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: origin + path }), path);
		}
		assert(!unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: `${origin}/api/plugins/example/documents/markdown` }));
		const blocked = proxy(request("/read?view=recent", "GET", remote));
		assert.equal(blocked.status, 303);
		const redirect = new URL(blocked.headers.get("location")!);
		assert.equal(redirect.pathname, "/connect");
		assert.equal(redirect.searchParams.get("next"), "/read?view=recent");
		for (const [method, path] of [["GET", "/api/chats"], ["GET", "/api/settings"], ["POST", "/api/chat"], ["GET", "/api/praxis-plugin/host"]] as const) {
			assert.equal(proxy(request(path, method, { ...remote, ...bearer("invalid") })).status, 401);
		}
		for (const path of ["/connect", "/api/health", "/icons/icon-192.png", "/_next/static/main.js"]) {
			assert.equal(proxy(request(path, "GET", remote)).headers.get("x-middleware-next"), "1", path);
		}
		assert.equal(proxy(request("/read")).headers.get("x-middleware-next"), "1");
		const code = await codes(request("/api/device-pair/codes", "POST")).json() as { code: string };
		const exchangeRequest = request("/api/device-pair/exchange", "POST", remote, { code: code.code, browser: true });
		assert.equal(proxy(exchangeRequest).headers.get("x-middleware-next"), "1");
		const response = await exchange(exchangeRequest);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true });
		const cookie = response.headers.get("Set-Cookie")!;
		assert.equal(/^praxis-browser-device=[^;]+; Path=\/learn\/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax$/.test(cookie), true);
		const paired = { ...remote, cookie: cookie.split(";", 1)[0]! };
		assert.equal(proxy(request("/read", "GET", paired)).headers.get("x-middleware-next"), "1");
		assert.equal(proxy(request("/api/chat", "POST", paired)).headers.get("x-middleware-next"), "1");
		assert.equal(proxy(request("/api/praxis-plugin/host", "GET", paired)).headers.get("x-middleware-request-x-praxis-plugin-host"), "1");
		const plugin = { ...remote, cookie: paired.cookie.replace(/^praxis-browser-device=/, "praxis-plugin-device=") };
		assert.equal(proxy(request("/plugin-loader.js?v=3", "GET", plugin)).headers.get("x-middleware-next"), "1");
		assert.equal(proxy(request("/plugin-loader.js?v=3", "GET", remote)).status, 303);
		assert.equal(proxy(request("/api/settings", "GET", plugin)).status, 401);
		const feedback = feedbackCredentials(request("/api/feedback", "GET", paired));
		assert.equal(feedback.allowed, true);
		assert.equal(feedback.canConfigure, false);
		assert.equal(status(request("/api/device-pair/status", "GET", paired)).status, 403);
		const device = getPairingState().devices.findLast(entry => entry.platform === "browser")!;
		assert.equal(device.name, "公网浏览器");
		assert.equal((await revoke(request(`/api/device-pair/devices/${device.id}`, "DELETE"), { params: Promise.resolve({ id: device.id }) })).status, 200);
		assert.equal(proxy(request("/read", "GET", paired)).status, 303);
		assert.equal(proxy(request("/api/chats", "GET", paired)).status, 401);
	} finally {
		setPairingEnabled(false);
		process.env.LH_DESKTOP_API_SECRET = secret;
	}
});

test("Bark settings are local and a public push never returns the pairing code or credentials", async () => {
	const remote = { "x-praxis-remote": "1" };
	const oldFetch = globalThis.fetch;
	try {
		enable();
		const settingsPath = "/api/device-pair/bark";
		const saved = await saveBarkSettings(request(settingsPath, "PUT", desktop, { server: "https://push.example/bark/", deviceKey: "fixture-value" }));
		assert.deepEqual(await saved.json(), { server: "https://push.example/bark", hasDeviceKey: true });
		assert.equal(barkSettings(request(settingsPath, "GET", { ...desktop, ...remote })).status, 403);
		let pushedCode: string | undefined;
		globalThis.fetch = async (url, init) => {
			assert.equal(url, "https://push.example/bark/push");
			assert.match(new Headers(init?.headers).get("User-Agent") ?? "", /^Praxis-Bark\//);
			const payload = JSON.parse(String(init?.body)) as { title: string; body: string };
			assert.equal(payload.title, "Praxis 配对码");
			assert.match(payload.body, /^\d{6}\n来自 公网浏览器 · .+（北京时间）$/);
			pushedCode = payload.body.slice(0, 6);
			return Response.json({ code: 200 });
		};
		const pushRequest = request("/api/device-pair/push", "POST", remote);
		assert.equal(proxy(pushRequest).headers.get("x-middleware-next"), "1");
		const response = await barkPush(pushRequest);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true });
		assert.ok(pushedCode);
		assert.equal((await exchange(incoming(pushedCode))).status, 200);
	} finally {
		globalThis.fetch = oldFetch;
		await saveBarkSettings(request("/api/device-pair/bark", "PUT", desktop, { server: "", deviceKey: "" }));
		setPairingEnabled(false);
	}
});
