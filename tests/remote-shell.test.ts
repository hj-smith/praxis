import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const mainFile = fileURLToPath(new URL("../electron/main.cjs", import.meta.url));
const remoteFile = join(dirname(mainFile), "remote-shell.cjs");
const mainRequire = createRequire(mainFile);
const mainSource = fs.readFileSync(mainFile, "utf8");
const remoteSource = fs.readFileSync(remoteFile, "utf8");

function fixture(t: TestContext, input?: string | Error) {
	const profile = fs.mkdtempSync(join(tmpdir(), "lh-remote-window-"));
	t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
	const file = join(profile, "remote-window.json");
	if (input !== undefined) fs.writeFileSync(file, typeof input === "string" ? input : '{"url":"https://saved.example"}');
	const windows: FakeWindow[] = [], views: FakeView[] = [], opened: string[] = [], probes: string[] = [];
	const dialogs: string[] = [], quits: number[] = [];
	let trays = 0;
	let checkPermission!: (wc: unknown, permission: string, origin: string) => boolean;
	class FakeContents extends EventEmitter {
		ipc = new EventEmitter();
		states: { status: string; url: string }[] = [];
		openWindow!: (input: { url: string }) => { action: string };
		setWindowOpenHandler(fn: FakeContents["openWindow"]) { this.openWindow = fn; }
		send(_name: string, state: { status: string; url: string }) { this.states.push(state); }
		loadURL(url: string) { loaded.push(url); this.emit("dom-ready"); }
		setZoomLevel() {}
		close() {}
	}
	const loaded: string[] = [];
	class FakeView {
		webContents = new FakeContents();
		constructor() { views.push(this); }
		setBounds() {}
	}
	class FakeWindow extends EventEmitter {
		webContents = new FakeContents();
		contentView = { addChildView() {}, removeChildView() {} };
		visible = false;
		constructor(readonly options: { minWidth?: number; minHeight?: number; width: number; height: number }) { super(); windows.push(this); }
		loadFile() {}
		show() { this.visible = true; }
		hide() { this.visible = false; }
		focus() {}
		isMinimized() { return false; }
		isMaximized() { return false; }
		getContentSize() { return [500, 400]; }
		getNormalBounds() { return { width: 500, height: 400 }; }
		close() {
			let hidden = false;
			this.emit("close", { preventDefault: () => { hidden = true; } });
			if (!hidden) this.emit("closed");
		}
	}
	class FakeTray extends EventEmitter {
		constructor() { super(); trays++; }
		setToolTip() {} setContextMenu() {} displayBalloon() {} destroy() {}
	}
	const app = Object.assign(new EventEmitter(), {
		setName() {}, getLocale: () => "zh-CN", getPath: () => profile,
		getLoginItemSettings: () => ({ openAtLogin: false }), requestSingleInstanceLock: () => true,
		whenReady: async () => {}, exit: (code: number) => quits.push(code),
	});
	const electron = {
		app, BrowserWindow: FakeWindow, WebContentsView: FakeView, Tray: FakeTray,
		nativeTheme: new EventEmitter(), Menu: { buildFromTemplate: (value: unknown) => value },
		dialog: { showErrorBox: (_title: string, message: string) => dialogs.push(message) },
		shell: { openExternal: (target: string) => opened.push(target) },
		session: { defaultSession: {
			setPermissionCheckHandler: (handler: typeof checkPermission) => { checkPermission = handler; },
			setPermissionRequestHandler() {},
		} },
	};
	const io = { ...fs, readFileSync(target: string, encoding: BufferEncoding) {
		if (target === file && input instanceof Error) throw input;
		return fs.readFileSync(target, encoding);
	} };
	const base = {
		process: Object.assign(new EventEmitter(), { argv: [], platform: "win32", env: {} }),
		URL, AbortSignal, Buffer, setTimeout, clearTimeout,
		console: { log() {}, error() {} },
		fetch: async (target: string) => { probes.push(target); return { ok: false }; },
	};
	const boot = () => runInNewContext(mainSource, {
		...base, __dirname: dirname(mainFile), require(id: string) {
			if (id === "electron") return electron;
			if (id === "node:fs") return io;
			if (id === "../package.json") return { remoteOnly: true };
			if (id === "./remote-shell.cjs") {
				const module = { exports: null };
				runInNewContext(remoteSource, { ...base, __dirname: dirname(remoteFile), module,
					require: (mod: string) => mod === "electron" ? electron : mod === "node:fs" ? io : mainRequire(mod),
				}, { filename: remoteFile });
				return module.exports;
			}
			return mainRequire(id);
		},
	}, { filename: mainFile });
	return { app, file, windows, views, opened, loaded, dialogs, quits, probes, boot,
		trays: () => trays,
		permits: (wc: unknown, permission: string, origin: string) => checkPermission(wc, permission, origin),
	};
}

for (const [description, input, cause] of [
	["broken JSON", '{"url":', /JSON|Unexpected end/i],
	["failed read", Object.assign(new Error("EACCES: fixture read denied"), { code: "EACCES" }), /EACCES: fixture read denied/],
] as const) test(`${description} shows the cause without changing any config bytes`, async t => {
	const f = fixture(t, input);
	const bytes = fs.readFileSync(f.file);
	f.boot();
	await turn();
	assert.match(f.dialogs[0]!, /remote-window\.json/);
	assert.match(f.dialogs[0]!, cause);
	assert.deepEqual(fs.readFileSync(f.file), bytes);
	assert.deepEqual(f.windows, []);
	assert.deepEqual(f.probes, []);
	assert.deepEqual(f.quits, [1]);
});

test("missing config opens the setup window with default size and no minimum", async t => {
	const f = fixture(t);
	f.boot();
	await turn();
	const win = f.windows[0]!;
	assert.equal(win.visible, true);
	assert.equal(win.options.width, 1440);
	assert.equal(win.options.height, 900);
	assert.equal(win.options.minWidth, undefined);
	assert.equal(win.options.minHeight, undefined);
	assert.equal(win.webContents.states.at(-1)?.status, "setup");
	assert.deepEqual(f.dialogs, []);
});

test("closing a shell window during a failed reconnect releases its listener", async t => {
	const f = fixture(t, '{"url":"http://127.0.0.1:3000/today"}');
	f.boot();
	await turn();
	const win = f.windows[0]!;
	const view = f.views[0]!;
	const contents = view.webContents;
	let rejectLoad!: (error: Error) => void;
	const pending = new Promise<void>((_resolve, reject) => { rejectLoad = reject; });
	contents.loadURL = () => pending;
	contents.close = () => {
		Reflect.deleteProperty(view, "webContents");
		rejectLoad(new Error("ERR_ABORTED"));
	};
	win.webContents.ipc.emit("remote:connect", { sender: win.webContents }, "http://127.0.0.1:3001/today");
	assert.equal(contents.listenerCount("dom-ready"), 1);
	win.emit("closed");
	await turn();
	assert.equal(contents.listenerCount("dom-ready"), 0);
	assert.deepEqual(f.dialogs, []);
});

test("a second launch opens a new window using the saved credentialed address and the same tray", async t => {
	const saved = "https://fixture-user:fixture-pass@saved.example/today";
	const f = fixture(t, JSON.stringify({ url: saved, extraField: 42 }));
	f.boot();
	await f.app.listeners("second-instance")[0]!();
	assert.deepEqual(f.loaded, [saved, saved]);
	assert.deepEqual(f.probes, []);
	assert.equal(f.trays(), 1);
	assert.equal(f.windows.length, 2);
	assert(f.windows.every(win => win.visible));
	const [view, second] = f.views;
	for (const instance of [view!, second!]) {
		for (const permission of ["clipboard-read", "notifications", "local-fonts"]) {
			assert(f.permits(instance.webContents, permission, "https://saved.example"));
			assert(!f.permits(instance.webContents, permission, "https://external.example"));
		}
	}
	assert.equal(second!.webContents.openWindow({ url: "obsidian://open?vault=x" }).action, "deny");
	assert.equal(second!.webContents.openWindow({ url: "file:///C:/x" }).action, "deny");
	assert.deepEqual(f.opened, ["obsidian://open?vault=x"]);
	const secondShell = f.windows[1]!.webContents;
	secondShell.ipc.emit("remote:connect", { sender: second!.webContents }, "https://foreign.example/");
	assert.equal(f.loaded.length, 2, "only the shell window can change its own address");
	const newUrl = "https://new.example/today";
	secondShell.ipc.emit("remote:connect", { sender: secondShell }, newUrl);
	f.windows[0]!.close();
	assert.equal(f.windows[0]!.visible, false);
	assert.equal(f.windows[1]!.visible, true);
	const stored = JSON.parse(fs.readFileSync(f.file, "utf8"));
	assert.equal(stored.url, newUrl, "closing the first window must not restore its old address");
	assert.equal(stored.extraField, 42);
});
