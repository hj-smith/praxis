import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { runInNewContext } from "node:vm";

// Typed by hand: importing the .cjs type would pull in electron.d.ts, whose
// extra createElement("webview") overload breaks other tests' type checks.
type RemoteUpdaterModule = {
	setupRemoteUpdater(options: { version: string; canInstall: () => boolean; save: (changes: object) => unknown; log: (line: string) => unknown }): {
		label(): string;
		setAddress(address: string): void;
		stop(): void;
	};
	takeHiddenAfterUpdate(config: Record<string, unknown>, save: (changes: object) => unknown): boolean;
};

const source = readFileSync(new URL("../electron/remote-updater.cjs", import.meta.url), "utf8");
const local = "http://127.0.0.1:3000/today";
const gateway = "https://ring.iepose.cn/learn/today?from=last#top";

function fixture(t: TestContext) {
	const feeds: string[] = [], probed: string[] = [], calls: unknown[] = [], logs: string[] = [];
	let allowInstall = false;
	let actions = 0;
	let nextVersion: string | undefined;
	const autoUpdater = Object.assign(new EventEmitter(), {
		autoDownload: false, autoInstallOnAppQuit: false, disableDifferentialDownload: false,
		setFeedURL({ url }: { url: string }) { feeds.push(url); },
		checkForUpdates: async (): Promise<unknown> => {
			actions += 1;
			if (nextVersion) {
				const info = { version: nextVersion };
				nextVersion = undefined;
				autoUpdater.emit("update-available", info);
				return { downloadPromise: turn().then(() => autoUpdater.emit("update-downloaded", info)) };
			}
			autoUpdater.emit("update-not-available");
		},
		quitAndInstall(...args: unknown[]) { calls.push(["install", ...args]); },
	});
	const fetch = async (url: string) => {
		probed.push(url);
		if (url.includes("unreachable.example")) throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
		if (url.endsWith("/today/api/health")) return Response.json({ ok: false });
		return Response.json({ ok: true });
	};
	const module = { exports: {} };
	const timers = new Map<number, () => unknown>();
	const repeats = new Map<number, () => unknown>();
	runInNewContext(source, {
		module, URL, AbortSignal, Buffer, fetch,
		require: () => ({ autoUpdater }),
		setTimeout: (fn: () => unknown, ms: number) => (timers.set(ms, fn), ms),
		clearTimeout: (ms: number) => timers.delete(ms),
		setInterval: (fn: () => unknown, ms: number) => (repeats.set(ms, fn), ms),
		clearInterval: (ms: number) => repeats.delete(ms),
	});
	const { setupRemoteUpdater, takeHiddenAfterUpdate } = module.exports as RemoteUpdaterModule;
	const save = (changes: object) => calls.push(["save", changes]);
	const app = setupRemoteUpdater({ version: "1.2.0", canInstall: () => allowInstall, save, log: (line: string) => logs.push(line) });
	t.after(app.stop);
	return { app, autoUpdater, probed, feeds, calls, logs, timers, repeats, takeHiddenAfterUpdate,
		update: () => { nextVersion = "1.2.1"; }, allow: () => { allowInstall = true; }, actions: () => actions };
}

test("resolves the closest Praxis health endpoint, including the /learn gateway", async t => {
	const f = fixture(t);
	f.app.setAddress(local);
	await turn();
	f.app.setAddress(gateway);
	await turn();
	assert.deepEqual(f.probed, [
		"http://127.0.0.1:3000/today/api/health", "http://127.0.0.1:3000/api/health",
		"https://ring.iepose.cn/learn/today/api/health", "https://ring.iepose.cn/learn/api/health",
	]);
	assert.deepEqual(f.feeds, ["http://127.0.0.1:3000/desktop-updates/", "https://ring.iepose.cn/learn/desktop-updates/"]);
	assert.equal(f.app.label(), "Praxis 桌面版 1.2.0 · 已是最新");
	await f.repeats.get(6 * 60 * 60 * 1000)!();
	assert.equal(f.actions(), 3);
	f.app.setAddress("http://unreachable.example/today");
	await turn();
	assert.equal(f.app.label(), "检查更新出错：connect ECONNREFUSED");
	assert.equal(f.logs.at(-1), f.app.label());
});

for (const ready of [true, false]) {
	test(`a downloaded update ${ready ? "installs immediately when idle" : "waits while the window or audio is in use"}`, async t => {
		const f = fixture(t);
		assert(f.autoUpdater.autoDownload);
		assert(f.autoUpdater.autoInstallOnAppQuit);
		assert(f.autoUpdater.disableDifferentialDownload);
		if (ready) f.allow();
		f.update();
		f.app.setAddress(local);
		await turn();
		assert.equal(f.app.label(), "正在下载 1.2.1");
		await turn();
		assert.equal(f.app.label(), "1.2.1 已下载，关掉窗口时自动更新");
		if (!ready) {
			f.timers.get(60 * 1000)!();
			assert.equal(f.calls.length, 0);
			f.allow();
			f.timers.get(60 * 1000)!();
		}
		assert.equal(JSON.stringify(f.calls), '[["save",{"hiddenAfterUpdate":true}],["install",true,true]]');
	});
}

test("changing the service while a release is waiting prevents old-feed installation on quit", async t => {
	const f = fixture(t);
	f.update();
	f.app.setAddress(local);
	await turn();
	await turn();
	assert(f.timers.size);
	f.app.setAddress(gateway);
	await turn();
	assert.equal(f.timers.size, 0);
	assert.equal(f.autoUpdater.autoInstallOnAppQuit, false);
	assert.equal(f.calls.length, 0);
});

test("a hidden startup marker is removed on the first startup", t => {
	const f = fixture(t);
	const config = { url: local, hiddenAfterUpdate: true };
	const writes: string[] = [];
	const save = () => writes.push(JSON.stringify(config));
	assert(f.takeHiddenAfterUpdate(config, save));
	assert(!f.takeHiddenAfterUpdate(config, save));
	assert.deepEqual(writes, [JSON.stringify({ url: local })]);
});
