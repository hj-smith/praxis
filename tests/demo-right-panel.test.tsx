import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { DemoOutputCard, demoTabId } from "../components/artifacts/demo-card.tsx";
import { RightPanel } from "../components/right-panel.tsx";
import { createRightPanelStore, RightPanelContext } from "../components/right-panel-state.ts";

function createMemoryStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() { return map.size; },
		clear() { map.clear(); },
		getItem(key: string) { return map.get(key) ?? null; },
		key(index: number) { return [...map.keys()][index] ?? null; },
		removeItem(key: string) { map.delete(key); },
		setItem(key: string, value: string) { map.set(key, value); },
	};
}

const DEMO_A = { title: "Harmonic Oscillator", html: "<!doctype html><html><body><div>A</div></body></html>", tested: true };
const DEMO_B = { title: "Wave Interference", html: "<!doctype html><html><body><div>B</div></body></html>", tested: true };

let root: Root | undefined;
let cleanupDom: (() => void) | undefined;

function setupDom() {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const globals = {
		React,
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, globals);
	cleanupDom = () => {
		for (const [k, d] of saved) {
			if (d) Object.defineProperty(globalThis, k, d);
			else Reflect.deleteProperty(globalThis, k);
		}
	};
	root = createRoot(dom.document.querySelector("#root")!);
	return { dom };
}

afterEach(async () => {
	await act(async () => { root?.unmount(); });
	root = undefined;
	cleanupDom?.();
	cleanupDom = undefined;
});

describe("interactive demos in right panel", () => {
	it("defaults to compact summary card, opens multiple demo tabs, preserves live DOM node across inline <-> side, and restores on revisit", async () => {
		const { dom } = setupDom();
		const storage = createMemoryStorage();
		const store = createRightPanelStore("chat_demo_1", { storage });
		store.hydrate();

		await act(async () => {
			root!.render(
				<RightPanelContext.Provider value={store}>
					<div data-testid="transcript">
						<DemoOutputCard output={DEMO_A} messageId="msg_a" />
						<DemoOutputCard output={DEMO_B} messageId="msg_b" />
					</div>
					<RightPanel store={store} />
				</RightPanelContext.Provider>,
			);
		});

		// Default: 2 compact cards, 0 iframes mounted
		assert.equal(dom.document.querySelectorAll("[data-testid='demo-preview']").length, 2);
		assert.equal(dom.document.querySelectorAll("[data-testid='demo-iframe']").length, 0);

		// Open Demo A in right panel
		const openButtons = dom.document.querySelectorAll<HTMLElement>("[data-testid='demo-open-panel']");
		await act(async () => { openButtons[0]!.click(); });

		assert.equal(store.getSnapshot().visible, true);
		assert.deepEqual(store.getSnapshot().tabs.map(t => t.id), [demoTabId(DEMO_A.title, "msg_a")]);
		const iframeA = dom.document.querySelector<HTMLIFrameElement>("[data-right-panel] [data-testid='demo-iframe']");
		assert.ok(iframeA, "Demo A iframe is mounted inside the right panel");
		assert.equal(iframeA.getAttribute("sandbox"), "allow-scripts");

		// Open Demo B in right panel -> both tabs coexist
		await act(async () => { openButtons[1]!.click(); });
		assert.deepEqual(store.getSnapshot().tabs.map(t => t.id), [
			demoTabId(DEMO_A.title, "msg_a"),
			demoTabId(DEMO_B.title, "msg_b"),
		]);
		assert.equal(store.getSnapshot().activeTabId, demoTabId(DEMO_B.title, "msg_b"));

		// Switch Demo B to "Show inline" -> live iframe DOM node moves into transcript WITHOUT remounting
		const iframeBBefore = dom.document.querySelector<HTMLIFrameElement>(
			`[data-right-panel-slot='${demoTabId(DEMO_B.title, "msg_b")}'] [data-testid='demo-iframe']`,
		);
		assert.ok(iframeBBefore);
		const showInlineBtn = dom.document.querySelector<HTMLElement>("[data-testid='demo-show-inline']")!;
		await act(async () => { showInlineBtn.click(); });

		const iframeBInline = dom.document.querySelector<HTMLIFrameElement>("[data-testid='demo-inline-host'] [data-testid='demo-iframe']");
		assert.equal(iframeBInline, iframeBBefore, "moving Demo B inline preserves the exact live iframe node");
		assert.deepEqual(store.getSnapshot().tabs.map(t => t.id), [demoTabId(DEMO_A.title, "msg_a")]);

		// Pin Demo B back to right panel -> same live iframe node moves back into right panel
		const pinBtn = dom.document.querySelector<HTMLElement>("[data-testid='demo-pin-to-side']")!;
		await act(async () => { pinBtn.click(); });
		const iframeBBackInPanel = dom.document.querySelector<HTMLIFrameElement>(
			`[data-right-panel-slot='${demoTabId(DEMO_B.title, "msg_b")}'] [data-testid='demo-iframe']`,
		);
		assert.equal(iframeBBackInPanel, iframeBBefore, "pinning Demo B back to side preserves the exact live iframe node");

		// Unmount & reopen session -> both demo tabs restore automatically in the right panel
		await act(async () => { root!.unmount(); });
		root = createRoot(dom.document.querySelector("#root")!);
		const restoredStore = createRightPanelStore("chat_demo_1", { storage });
		restoredStore.hydrate();

		await act(async () => {
			root!.render(
				<RightPanelContext.Provider value={restoredStore}>
					<div data-testid="transcript">
						<DemoOutputCard output={DEMO_A} messageId="msg_a" />
						<DemoOutputCard output={DEMO_B} messageId="msg_b" />
					</div>
					<RightPanel store={restoredStore} />
				</RightPanelContext.Provider>,
			);
		});

		assert.deepEqual(restoredStore.getSnapshot().tabs.map(t => t.id), [
			demoTabId(DEMO_A.title, "msg_a"),
			demoTabId(DEMO_B.title, "msg_b"),
		]);
		assert.equal(restoredStore.getSnapshot().visible, true);
		assert.equal(restoredStore.getSnapshot().activeTabId, demoTabId(DEMO_B.title, "msg_b"));
	});
});
