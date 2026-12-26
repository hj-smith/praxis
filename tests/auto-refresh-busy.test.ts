import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { acquireAutoRefreshBusy } from "../lib/auto-refresh-busy.ts";

test("auto-refresh script is installed and wired into root layout", () => {
	const root = process.cwd();
	assert.equal(existsSync(join(root, "public", "auto-refresh.js")), true);
	const layout = readFileSync(join(root, "app", "layout.tsx"), "utf8");
	assert.match(layout, /<meta\s+name="build"/);
	assert.match(layout, /<script\s+src="\/auto-refresh\.js"\s+defer\s*\/>/);
});

test("acquireAutoRefreshBusy reference-counts concurrent holders on window.__busy", () => {
	const prev = (globalThis as { window?: { __busy?: () => boolean } }).window;
	const mockWindow: { __busy?: () => boolean } = {};
	(globalThis as { window?: { __busy?: () => boolean } }).window = mockWindow;
	try {
		const releaseA = acquireAutoRefreshBusy();
		assert.equal(mockWindow.__busy?.(), true);
		const releaseB = acquireAutoRefreshBusy();
		assert.equal(mockWindow.__busy?.(), true);
		releaseA();
		releaseA(); // idempotent
		assert.equal(mockWindow.__busy?.(), true);
		releaseB();
		assert.equal(mockWindow.__busy?.(), false);
	} finally {
		if (prev === undefined) delete (globalThis as { window?: unknown }).window;
		else (globalThis as { window?: { __busy?: () => boolean } }).window = prev;
	}
});
