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
	for (const method of ["GET", "POST"]) {
		assert.equal(proxy(request("/api/tonight", method, bearer(token))).headers.get("x-middleware-next"), "1");
		assert.equal(proxy(request("/api/tonight", method)).status, 403);
	}
	assert.equal(proxy(request("/api/tonight", "DELETE", bearer(token))).status, 403);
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

test("public remote marker does not add a pairing gate", () => {
	const remote = { "x-praxis-remote": "1" };
	for (const headers of [{}, remote]) {
		const page = proxy(request("/read?view=recent", "GET", headers));
		assert.equal(page.headers.get("x-middleware-next"), "1");
		assert.notEqual(page.status, 303);
		const api = proxy(request("/api/chats", "GET", headers));
		assert.equal(api.status, 403);
	}
});
