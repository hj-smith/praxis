/** Actual shell functions with fake Electron/updater/filesystem. No app,
 * profile, network, timer or updater download/install operation is run. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { describe, it } from "node:test";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const mainSource = readFileSync(mainFile, "utf8");
const mainRequire = createRequire(mainFile);

function fixture({ packaged = true, updaterMissing = false } = {}) {
	let settings: string | Error = JSON.stringify({ version: 1, general: { autoUpdate: true } });
	const settingsReads: string[] = [];
	const order: string[] = [];
	const intervals: { callback: () => void; delay: number }[] = [];
	const handles = new Map<string, (event: unknown) => unknown>();
	const listeners = new Map<string, (event: unknown) => void>();
	const windows: FakeWindow[] = [];
	let enumerationFails = false;
	let userData = "/fixture/custom-user-data";
	let menu: { submenu?: { label?: string; click?: () => void }[] }[] = [];
	class FakeUpdater extends EventEmitter {
		checks = 0;
		autoDownload = false;
		autoInstallOnAppQuit = false;
		result: object | null = { updateInfo: { version: "0.3.7" } };
		failure: Error | null = null;
		checkForUpdates() {
			this.checks++;
			this.emit("checking-for-update");
			if (this.failure) return Promise.reject(this.failure);
			if (this.result) this.emit("update-not-available", { version: "0.3.7" });
			return Promise.resolve(this.result);
		}
		quitAndInstall() { order.push("install"); }
	}
	const updater = new FakeUpdater();
	class FakeWebContents extends EventEmitter {
		mainFrame = { url: "http://127.0.0.1:9000/" };
		messages: { channel: string; value: unknown }[] = [];
		loading = false;
		fails = false;
		send(channel: string, value: unknown) {
			if (this.fails) throw new Error("window destroyed");
			this.messages.push({ channel, value: JSON.parse(JSON.stringify(value)) });
		}
		isLoadingMainFrame() { return this.loading; }
		setWindowOpenHandler() {}
		getZoomFactor() { return 1; }
	}
	class FakeWindow extends EventEmitter {
		webContents = new FakeWebContents();
		minimized = false;
		focused = false;
		constructor() { super(); windows.push(this); }
		loadURL() { this.webContents.loading = true; }
		isMinimized() { return this.minimized; }
		restore() { this.minimized = false; }
		focus() { this.focused = true; }
		show() {}
		static getAllWindows() {
			if (enumerationFails) throw new Error("window enumeration failed");
			return windows;
		}
		static fromWebContents(contents: FakeWebContents) { return windows.find(win => win.webContents === contents); }
	}
	const app = Object.assign(new EventEmitter(), {
		isPackaged: packaged,
		name: "LearnHarness",
		setName() {},
		getPath: () => userData,
		setPath: (_: string, value: string) => { userData = value; },
		requestSingleInstanceLock: () => false,
		quit() {},
		whenReady: async () => {},
	});
	const electron = {
		app, BrowserWindow: FakeWindow,
		Menu: { buildFromTemplate: (value: typeof menu) => value, setApplicationMenu: (value: typeof menu) => { menu = value; } },
		ipcMain: { on: (channel: string, fn: (event: unknown) => void) => listeners.set(channel, fn), handle: (channel: string, fn: (event: unknown) => unknown) => handles.set(channel, fn) },
		nativeTheme: { shouldUseDarkColors: true, themeSource: "system", on() {} },
		session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
	};
	const context = createContext({
		require: (id: string) => {
			if (id === "electron") return electron;
			// The actual dev readiness helper is tested separately; keep this
			// updater shell fixture entirely offline and already ready.
			if (id === "./dev-server-readiness.cjs") return { waitForDevServer: async () => {} };
			if (id === "electron-updater") {
				if (updaterMissing) throw new Error("missing updater");
				return { autoUpdater: updater };
			}
			if (id === "node:fs") return {
				existsSync: () => false,
				readFileSync: (file: string) => {
					settingsReads.push(file);
					if (settings instanceof Error) throw settings;
					return settings;
				}, mkdirSync() {}, appendFileSync() {},
			};
			return mainRequire(id);
		},
		process: { argv: [], env: { LH_DEV_URL: "http://127.0.0.1:9000" }, platform: "darwin", on() {} },
		__dirname: path.dirname(mainFile), URL, AbortController,
		setInterval: (callback: () => void, delay: number) => intervals.push({ callback, delay }),
		setTimeout() {},
		fixtureChild: { kill: (signal: string) => order.push(signal) },
	});
	runInContext(mainSource, context, { filename: mainFile });
	const run = (code: string) => runInContext(code, context);
	return {
		run, updater, windows, intervals, handles, listeners, settingsReads, order, app,
		setSettings: (value: unknown) => { settings = JSON.stringify(value); },
		setSettingsFailure: (value: string | Error) => { settings = value; },
		setEnumerationFailure: (value: boolean) => { enumerationFails = value; },
		window: () => new FakeWindow(),
		state: () => JSON.parse(JSON.stringify(run("updateState"))),
		check: async (manual = false) => { run(`checkForUpdates({ manual: ${manual} })`); await Promise.resolve(); await Promise.resolve(); },
		menuCheck: () => menu[0]!.submenu!.find(item => item.label === "Check for Updates…")!.click!(),
	};
}

describe("automatic-update preference gate", () => {
	it("explicit OFF skips automatic checks, but manual checks still run without reading the preference", async () => {
		const f = fixture();
		f.setSettings({ general: { autoUpdate: false } });
		f.run("setupAutoUpdater()");
		await f.check();
		assert.equal(f.updater.checks, 0);
		assert.deepEqual(f.settingsReads, [path.join("/fixture/custom-user-data-dev", "data", "settings.json")]);
		await f.check(true);
		assert.equal(f.updater.checks, 1);
		assert.equal(f.settingsReads.length, 1);
		assert.equal(f.updater.autoDownload, true);
		assert.equal(f.updater.autoInstallOnAppQuit, true);
	});

	for (const [label, setting] of [
		["ON", { general: { autoUpdate: true } }], ["absent field", { general: {} }],
		["absent section", { version: 1 }], ["null", null], ["non-boolean", { general: { autoUpdate: "false" } }],
	] as const) {
		it(`${label} keeps automatic checks enabled`, async () => {
			const f = fixture(); f.setSettings(setting); f.run("setupAutoUpdater()"); await f.check();
			assert.equal(f.updater.checks, 1);
		});
	}
	for (const [label, failure] of [["missing", new Error("ENOENT")], ["unreadable", new Error("EACCES")], ["corrupt", "{nope"]] as const) {
		it(`${label} settings keep automatic checks enabled`, async () => {
			const f = fixture(); f.setSettingsFailure(failure); f.run("setupAutoUpdater()"); await f.check();
			assert.equal(f.updater.checks, 1);
		});
	}

	it("re-reads the setting on each check, without triggering a check merely when saved", async () => {
		const f = fixture(); f.run("setupAutoUpdater()");
		f.setSettings({ general: { autoUpdate: false } }); await f.check();
		f.setSettings({ general: { autoUpdate: true } });
		assert.equal(f.updater.checks, 0);
		await f.check();
		f.setSettings({ general: { autoUpdate: false } }); await f.check();
		assert.equal(f.updater.checks, 1);
		assert.equal(f.settingsReads.length, 3);
	});

	for (const label of ["unpackaged", "missing updater"] as const) {
		it(`${label} stays unavailable, not a saved OFF preference`, async () => {
			const f = fixture({ packaged: label !== "unpackaged", updaterMissing: label === "missing updater" });
			f.run("setupAutoUpdater()"); await f.check(true); await f.check();
			assert.equal(f.updater.checks, 0);
			assert.equal(f.settingsReads.length, 0);
			assert.equal(f.state().status, "disabled");
		});
	}
});

describe("status observation never controls the updater", () => {
	it("reports events, but a staged update stays visible without suppressing future checks", async () => {
		const f = fixture(); const win = f.window(); f.run("setupAutoUpdater()");
		f.updater.emit("checking-for-update"); assert.equal(f.state().status, "checking");
		f.updater.emit("update-available", { version: "0.3.8" });
		assert.equal(f.state().status, "downloading"); assert.equal(f.state().version, "0.3.8");
		f.updater.emit("update-downloaded", { version: "0.3.8" });
		const ready = f.state();
		await f.check();
		f.updater.emit("error", new Error("failure with sensitive diagnostic details"));
		assert.equal(f.updater.checks, 1);
		assert.deepEqual(f.state(), ready);
		f.updater.emit("update-downloaded", { version: "0.3.9" });
		assert.equal(f.state().version, "0.3.9");
		assert.ok(f.state().revision > ready.revision);
		assert.equal(win.webContents.messages.at(-1)!.channel, "lh:update-status");
	});

	for (const status of ["checking", "downloading", "error", "disabled", "downloaded"]) {
		it(`a ${status} display state does not block a future automatic check`, async () => {
			const f = fixture(); f.run(`setupAutoUpdater(); reportUpdateStatus("${status}")`); await f.check();
			assert.equal(f.updater.checks, 1);
		});
	}

	it("check failures settle to a generic error and later checks still run", async () => {
		const f = fixture(); f.run("setupAutoUpdater()");
		f.updater.failure = new Error("private endpoint/diagnostic detail"); await f.check();
		assert.equal(f.state().status, "error");
		assert.ok(!JSON.stringify(f.state()).includes("private"));
		f.updater.failure = null; await f.check();
		assert.equal(f.updater.checks, 2); assert.equal(f.state().status, "up-to-date");
	});

	it("a declined check makes no up-to-date claim", async () => {
		const f = fixture(); f.updater.result = null; f.run("setupAutoUpdater()"); await f.check(true);
		assert.equal(f.state().status, "idle");
	});

	it("window enumeration/send failures do not break checks or the next window's notification", async () => {
		const f = fixture(); const bad = f.window(); bad.webContents.fails = true; const good = f.window();
		f.run("setupAutoUpdater()"); await f.check();
		assert.equal(good.webContents.messages.at(-1)!.channel, "lh:update-status");
		f.setEnumerationFailure(true); await f.check();
		f.setEnumerationFailure(false); await f.check();
		assert.equal(f.updater.checks, 3);
	});

	it("OFF does not cancel in-flight events or alter staging/install-on-quit; Restart kills server first", async () => {
		const f = fixture(); f.run("setupAutoUpdater()");
		f.updater.emit("update-available", { version: "0.3.8" });
		f.setSettings({ general: { autoUpdate: false } });
		f.updater.emit("update-downloaded", { version: "0.3.8" }); await f.check();
		assert.equal(f.state().status, "downloaded"); assert.equal(f.updater.checks, 0);
		assert.equal(f.updater.autoDownload, true); assert.equal(f.updater.autoInstallOnAppQuit, true);
		f.run("serverProcess = fixtureChild; installUpdateNow()");
		assert.deepEqual(f.order, ["SIGTERM", "install"]);
	});
});

it("packaged Praxis boots and opens another window without starting the updater or fetching announcements", async () => {
	const url = "http://127.0.0.1:9000";
	const windows: FakeWindow[] = [];
	const handles = new Map<string, (event: unknown) => unknown>();
	const listeners = new Map<string, (...args: never[]) => void>();
	const modules: string[] = [], requests: string[] = [], writes: string[] = [];
	const alerts: string[] = [], exits: number[] = [], errors: string[] = [];
	const intervals: number[] = [];
	const processStub = Object.assign(new EventEmitter(), { argv: [], env: {}, platform: "win32", resourcesPath: "/fixture" });
	class FakeWindow extends EventEmitter {
		static getAllWindows() { return windows; }
		static fromWebContents(sender: unknown) { return windows.find(win => win.webContents === sender); }
		webContents = Object.assign(new EventEmitter(), { mainFrame: { url }, setWindowOpenHandler() {} });
		constructor(readonly options: { minWidth?: number; minHeight?: number }) { super(); windows.push(this); }
		loadURL(target: string) { assert.equal(target, url); }
	}
	const app = Object.assign(new EventEmitter(), {
		isPackaged: true, setName() {}, getPath: () => "/fixture/user-data",
		requestSingleInstanceLock: () => true, whenReady: async () => {},
		quit: () => assert.fail("the original process must keep running"),
		exit: (code: number) => exits.push(code),
	});
	let menu: unknown;
	let checkPermission!: (_wc: unknown, permission: string, origin: string) => boolean;
	let requestPermission!: (_wc: unknown, permission: string, callback: (allowed: boolean) => void, details: { requestingUrl: string }) => void;
	const electron = {
		app, BrowserWindow: FakeWindow, nativeTheme: {},
		Menu: { buildFromTemplate: (value: unknown) => value, setApplicationMenu: (value: unknown) => { menu = value; } },
		ipcMain: { handle: handles.set.bind(handles), on: listeners.set.bind(listeners) },
		dialog: { showErrorBox: (_title: string, message: string) => alerts.push(message) },
		session: { defaultSession: {
			webRequest: { onBeforeSendHeaders() {} },
			setPermissionCheckHandler: (fn: typeof checkPermission) => { checkPermission = fn; },
			setPermissionRequestHandler: (fn: typeof requestPermission) => { requestPermission = fn; },
		} },
	};
	const context = {
		require(id: string) {
			modules.push(id);
			if (id === "electron") return electron;
			if (id === "node:fs") return { statSync: () => undefined, existsSync: () => false, readFileSync: () => "{}",
				writeFileSync: (file: string) => writes.push(file), appendFileSync: (file: string) => writes.push(file), mkdirSync() {} };
			if (id === "./subscriptions.cjs") return { createSubscriptions: () => ({ ready: Promise.resolve() }) };
			if (id === "./chatgpt.cjs") return { createChatGPT: () => ({}), fileStore() {} };
			if (id === "node:net") return { createServer: () => ({ address: () => ({ port: 9000 }), listen: (_port: number, _host: string, ready: () => void) => ready(), close: (ready: () => void) => ready(), on() {} }) };
			if (id === "node:http") return { get: (_url: string, ready: (response: unknown) => void) => { ready({ statusCode: 200, resume() {} }); return { on() {} }; } };
			if (id === "node:child_process") return { spawn: () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() }) };
			if (id === "electron-updater") return { autoUpdater: { on() {}, checkForUpdates() { requests.push("updater"); return Promise.resolve(null); } } };
			if (id === "./startup-messages.cjs") return { dismissalStore() {}, startMessages() { requests.push("https://learnharness.ai/startup-messages.json"); } };
			return mainRequire(id);
		},
		__dirname: path.dirname(mainFile), process: processStub, URL, AbortSignal,
		fetch: async (target: string) => { requests.push(target); return { ok: false }; },
		console: { log() {}, error: (...parts: string[]) => errors.push(parts.join(" ")) },
		setInterval: (_fn: unknown, ms: number) => intervals.push(ms),
	};
	runInContext(mainSource, createContext(context), { filename: mainFile });
	// A second launch can arrive while the first one is still starting the server.
	await app.listeners("second-instance")[0]!();
	assert.equal(windows.length, 2);
	for (const win of windows) {
		assert.equal(win.options.minWidth, undefined);
		assert.equal(win.options.minHeight, undefined);
		const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
		assert.equal((handles.get("lh:update:get")!(event) as { status: string }).status, "disabled");
		assert.equal(handles.get("lh:startup-message:take")!(event), null);
		assert.equal(handles.get("lh:startup-message:dismiss")!(event), false);
		for (const permission of ["clipboard-read", "notifications"]) {
			assert.equal(checkPermission(win.webContents, permission, url), true);
			assert.equal(checkPermission(win.webContents, permission, "https://other.example"), false);
			requestPermission(win.webContents, permission, result => assert.equal(result, true), { requestingUrl: url });
		}
	}
	assert.deepEqual(requests, ["http://127.0.0.1:3000/api/health"]);
	assert.equal(modules.includes("electron-updater"), false);
	assert.equal(modules.includes("./startup-messages.cjs"), false);
	assert.deepEqual(intervals, []);
	assert.equal(listeners.has("lh:update-install"), false);
	assert.equal(handles.has("lh:update:check"), false);
	assert.doesNotMatch(JSON.stringify(menu), /Check for Updates/);
	assert.equal(writes.some(file => file.endsWith("main.log")), false);

	processStub.emit("uncaughtException", new TypeError("fixture callback failed"));
	assert.deepEqual(alerts, ["fixture callback failed"]);
	assert.deepEqual(exits, []); // shown, the app keeps running
	assert.match(errors[0]!, /TypeError.*\bat /s);
});
