import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { RightPanel } from "../components/right-panel.tsx";
import {
	clampRightPanelWidth,
	createRightPanelStore,
	DEFAULT_RIGHT_PANEL_WIDTH,
	MAX_RIGHT_PANEL_WIDTH,
	MIN_RIGHT_PANEL_WIDTH,
	registerActiveRightPanel,
} from "../components/right-panel-state.ts";
import { actionForBinding, KEYBOARD_ACTIONS, kbdEventForAction } from "../src/core/keyboard.ts";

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

let root: Root | undefined;
let cleanupDom: (() => void) | undefined;

function setupDom() {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	let focused: HTMLElement = dom.document.body;
	Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused });
	const proto = dom.window.HTMLElement.prototype;
	const origFocus = proto.focus;
	const origBlur = proto.blur;
	proto.focus = function () { focused = this; };
	proto.blur = function () { focused = dom.document.body; };
	const storage = createMemoryStorage();
	Object.assign(dom.window, { localStorage: storage, innerWidth: 1400 });

	const globals = {
		React,
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, globals);

	cleanupDom = () => {
		proto.focus = origFocus;
		proto.blur = origBlur;
		for (const [key, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else Reflect.deleteProperty(globalThis, key);
		}
	};

	root = createRoot(dom.document.querySelector("#root")!);
	return { dom, storage, focus: () => focused };
}

afterEach(async () => {
	await act(async () => { root?.unmount(); });
	root = undefined;
	cleanupDom?.();
	cleanupDom = undefined;
});

describe("right panel state & persistence", () => {
	it("clamps width within min/max and viewport bounds", () => {
		assert.equal(clampRightPanelWidth(100), MIN_RIGHT_PANEL_WIDTH);
		assert.equal(clampRightPanelWidth(9999), MAX_RIGHT_PANEL_WIDTH);
		assert.equal(clampRightPanelWidth(700, 900), 580);
		assert.equal(clampRightPanelWidth(Number.NaN), DEFAULT_RIGHT_PANEL_WIDTH);
	});

	it("manages multi-tabs, active fallback on close, and persists per chatId", () => {
		const storage = createMemoryStorage();
		const store = createRightPanelStore("chat_1", { storage });
		assert.equal(store.getSnapshot().hydrated, false);
		assert.equal(store.getSnapshot().visible, false);

		store.hydrate();
		store.openTab({ id: "notes", kind: "notes", title: "Session notes" });
		store.openTab({ id: "demo:d1", kind: "demo", title: "Oscillator" });
		store.setWidth(520);

		assert.equal(store.getSnapshot().visible, true);
		assert.equal(store.getSnapshot().activeTabId, "demo:d1");
		assert.equal(store.getSnapshot().tabs.length, 2);

		// Rehydrating in a fresh store for chat_1 restores width, visibility, notes tab, and demo tab restore intent
		const restored = createRightPanelStore("chat_1", { storage });
		restored.hydrate();
		assert.equal(restored.getSnapshot().width, 520);
		assert.equal(restored.getSnapshot().visible, true);
		assert.equal(restored.getSnapshot().tabs.some(t => t.id === "notes"), true);
		assert.equal(restored.shouldRestoreTab("demo:d1"), true);
		assert.equal(restored.getRestoredActiveTabId(), "demo:d1");

		// Another chat starts clean (no cross-chat tab leak) but shares global width
		const other = createRightPanelStore("chat_2", { storage });
		other.hydrate();
		assert.equal(other.getSnapshot().width, 520);
		assert.equal(other.getSnapshot().tabs.length, 0);
		assert.equal(other.getSnapshot().visible, false);

		// Closing active tab selects neighbor; closing last tab hides panel
		store.closeTab("demo:d1");
		assert.equal(store.getSnapshot().activeTabId, "notes");
		assert.equal(store.getSnapshot().visible, true);
		store.closeTab("notes");
		assert.equal(store.getSnapshot().activeTabId, null);
		assert.equal(store.getSnapshot().visible, false);
	});
});

describe("right panel keyboard shortcuts & UI", () => {
	it("registers toggle-right-panel (mod+shift+b), close-right-panel-tab (mod+w), and toggle-session-notes (mod+shift+n)", () => {
		assert.equal(actionForBinding("mod+shift+b"), "toggle-right-panel");
		assert.equal(actionForBinding("mod+w"), "close-right-panel-tab");
		assert.equal(actionForBinding("mod+shift+n"), "toggle-session-notes");
		assert.equal(kbdEventForAction("toggle-session-notes"), "lh:kbd-toggle-session-notes");
		const ids = KEYBOARD_ACTIONS.map(a => a.id);
		assert.ok(ids.includes("toggle-right-panel"));
		assert.ok(ids.includes("close-right-panel-tab"));
		assert.ok(ids.includes("toggle-session-notes"));
	});

	it("Ctrl+Shift+B toggles visibility; Ctrl+W closes active tab ONLY when focus is inside the right panel", async () => {
		const { dom, storage } = setupDom();
		const store = createRightPanelStore("chat_kbd", { storage });
		store.hydrate();
		store.openTab({ id: "notes", kind: "notes", title: "Notes" });
		store.openTab({ id: "demo:a", kind: "demo", title: "Demo A" });
		const unregister = registerActiveRightPanel(store);

		const router = { bfcacheId: "test", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
		let notesToggleEvents = 0;
		const onToggleNotes = () => { notesToggleEvents++; };
		dom.window.addEventListener("lh:kbd-toggle-session-notes", onToggleNotes);

		try {
			await act(async () => {
				root!.render(
					<InteractionLayersProvider>
						<AppRouterContext.Provider value={router}>
							<KeyboardShortcuts />
							<button data-testid="outside-btn" type="button">Outside</button>
							<RightPanel
								store={store}
								renderNotes={() => <textarea data-testid="inside-notes" />}
							/>
						</AppRouterContext.Provider>
					</InteractionLayersProvider>,
				);
			});

			const aside = dom.document.querySelector<HTMLElement>("[data-right-panel]")!;
			assert.equal(aside.hidden, false);

			const fireKey = async (target: HTMLElement, init: Record<string, unknown>) => {
				const event = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), {
					ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...init,
				});
				await act(async () => { target.dispatchEvent(event); });
				return event;
			};

			// Focus OUTSIDE right panel: Ctrl+W must NOT close the tab or preventDefault
			const outside = dom.document.querySelector<HTMLElement>("[data-testid='outside-btn']")!;
			outside.focus();
			const outsideW = await fireKey(outside, { key: "w", code: "KeyW", ctrlKey: true });
			assert.equal(outsideW.defaultPrevented, false);
			assert.equal(store.getSnapshot().tabs.length, 2);

			// Ctrl+Shift+B hides panel, keeping tabs intact; pressing again re-shows
			const hideB = await fireKey(outside, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
			assert.equal(hideB.defaultPrevented, true);
			assert.equal(store.getSnapshot().visible, false);
			assert.equal(aside.hidden, true);
			assert.equal(store.getSnapshot().tabs.length, 2);

			await fireKey(outside, { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true });
			assert.equal(store.getSnapshot().visible, true);
			assert.equal(aside.hidden, false);

			// Focus INSIDE right panel: Ctrl+W closes active tab ("demo:a") and prevents default
			const tabBtn = dom.document.querySelector<HTMLElement>("[data-testid='right-panel-tab-demo:a'] button")!;
			tabBtn.focus();
			const insideW = await fireKey(tabBtn, { key: "w", code: "KeyW", ctrlKey: true });
			assert.equal(insideW.defaultPrevented, true);
			assert.deepEqual(store.getSnapshot().tabs.map(t => t.id), ["notes"]);
			assert.equal(store.getSnapshot().activeTabId, "notes");

			// Ctrl+Shift+N dispatches lh:kbd-toggle-session-notes
			const notesN = await fireKey(outside, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
			assert.equal(notesN.defaultPrevented, true);
			assert.equal(notesToggleEvents, 1);

			// Clicking close button on last tab hides panel
			const closeNotes = dom.document.querySelector<HTMLElement>("[data-testid='right-panel-close-notes']")!;
			await act(async () => { closeNotes.click(); });
			assert.equal(store.getSnapshot().tabs.length, 0);
			assert.equal(store.getSnapshot().visible, false);
			assert.equal(aside.hidden, true);
		} finally {
			dom.window.removeEventListener("lh:kbd-toggle-session-notes", onToggleNotes);
			unregister();
		}
	});
});
