import React, { act, useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { createPluginUiStore, PluginUiHost } from "../components/plugin-ui-host.tsx";
import { SurfaceRegion, usePageSurfaceBoundary } from "../components/plugin-surfaces.tsx";
import { DRAWING_PAD_TAB_ID } from "../components/plugin-surface-shell.tsx";
import { RightPanel } from "../components/right-panel.tsx";
import { createRightPanelStore, type RightPanelStore } from "../components/right-panel-state.ts";
import type { PluginSurfaceTarget } from "../src/core/plugin-ui.ts";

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
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	let focused: HTMLElement = dom.document.body;
	Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused });
	const proto = dom.window.HTMLElement.prototype;
	const origFocus = proto.focus;
	proto.focus = function () { focused = this; };
	const style = (el: HTMLElement) => ({
		display: el.style.display || "block",
		visibility: el.style.visibility || "visible",
		opacity: el.style.opacity || "1",
	});
	const globals = {
		React,
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		getComputedStyle: style,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, globals);
	Object.assign(dom.window, { getComputedStyle: style });
	cleanupDom = () => {
		proto.focus = origFocus;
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

function SessionShellInner({ store, uiStore, onTarget }: {
	store: RightPanelStore;
	uiStore: ReturnType<typeof createPluginUiStore>;
	onTarget: (target: PluginSurfaceTarget | undefined) => void;
}) {
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const target = usePageSurfaceBoundary({ active: true, viewKey: store.chatId, bodyRef, rightPanel: store });
	onTarget(target);
	return (
		<>
			<div className="flex">
				<div ref={bodyRef} className="relative flex-1">
					<div data-testid="lesson-content">Lesson text</div>
					<SurfaceRegion target={target} />
				</div>
				<RightPanel store={store} />
			</div>
			<PluginUiHost store={uiStore} />
		</>
	);
}

function SessionShell(props: {
	store: RightPanelStore;
	uiStore: ReturnType<typeof createPluginUiStore>;
	onTarget: (target: PluginSurfaceTarget | undefined) => void;
}) {
	return (
		<InteractionLayersProvider>
			<SessionShellInner {...props} />
		</InteractionLayersProvider>
	);
}

describe("drawing-pad pinning, navigation restore, and unpin on close", () => {
	it("pins to right panel preserving live canvas node, unpins back to floating, restores after revisit, and unpins on Close / Esc / Draw toggle", async () => {
		const { dom } = setupDom();
		const storage = createMemoryStorage();
		const uiStore = createPluginUiStore();
		const lifetime = new AbortController();
		const ui = uiStore.createUi({ signal: lifetime.signal, pluginId: "drawing-pad" });

		let surfaceTarget: PluginSurfaceTarget | undefined;
		const store = createRightPanelStore("chat_pad_1", { storage });
		store.hydrate();

		await act(async () => {
			root!.render(<SessionShell store={store} uiStore={uiStore} onTarget={t => { surfaceTarget = t; }} />);
		});
		assert.ok(surfaceTarget);

		let closeNotifications = 0;
		let canvasNode: HTMLElement | null = null;
		const openPad = (target: PluginSurfaceTarget) => {
			const padAbort = new AbortController();
			return ui.openSurface(target, {
				title: "Drawing pad",
				background: "opaque",
				content(container) {
					const el = dom.document.createElement("div") as unknown as HTMLElement;
					el.dataset.testid = "live-canvas";
					el.tabIndex = -1;
					el.textContent = "stroke-1";
					container.append(el);
					canvasNode = el;
				},
				onClose() { closeNotifications++; },
			}, { signal: padAbort.signal });
		};

		// 1. Open floating -> click "Pin to side"
		await act(async () => { openPad(surfaceTarget!); });
		assert.ok(dom.document.querySelector("[data-testid='surface-pin-button']"));
		const initialCanvas = canvasNode;
		assert.ok(initialCanvas);

		const pinBtn = dom.document.querySelector<HTMLElement>("[data-testid='surface-pin-button']")!;
		await act(async () => { pinBtn.click(); });

		assert.equal(store.isDrawingPadPinned(), true);
		assert.equal(store.getSnapshot().visible, true);
		assert.deepEqual(store.getSnapshot().tabs.map(t => t.id), [DRAWING_PAD_TAB_ID]);
		const pinnedCanvas = dom.document.querySelector(`[data-right-panel-slot='${DRAWING_PAD_TAB_ID}'] [data-testid='live-canvas']`);
		assert.equal(pinnedCanvas, initialCanvas, "pinning moves live canvas node without remounting");
		assert.equal(dom.document.querySelector("[data-testid='lesson-content']")!.hasAttribute("inert"), false, "pinned pad does not block lesson");

		// 2. Click "Unpin" -> moves back to floating, clears pinned state
		const unpinBtn = dom.document.querySelector<HTMLElement>("[data-testid='surface-unpin-button']")!;
		await act(async () => { unpinBtn.click(); });
		assert.equal(store.isDrawingPadPinned(), false);
		assert.equal(store.getSnapshot().tabs.length, 0);
		assert.equal(dom.document.querySelector("[data-testid='live-canvas']"), initialCanvas, "unpinning keeps the exact live canvas node");

		// 3. Re-pin, then simulate navigating away (unmount SessionShell -> boundary.signal aborts)
		await act(async () => { dom.document.querySelector<HTMLElement>("[data-testid='surface-pin-button']")!.click(); });
		assert.equal(store.isDrawingPadPinned(), true);
		await act(async () => { root!.unmount(); });

		// 4. Revisit the lesson -> drawingPadPinned was preserved and opening the pad mounts directly in right panel
		root = createRoot(dom.document.querySelector("#root")!);
		const revisitedStore = createRightPanelStore("chat_pad_1", { storage });
		revisitedStore.hydrate();
		assert.equal(revisitedStore.isDrawingPadPinned(), true, "navigation away must preserve pinned state");

		let revisitedTarget: PluginSurfaceTarget | undefined;
		await act(async () => {
			root!.render(<SessionShell store={revisitedStore} uiStore={uiStore} onTarget={t => { revisitedTarget = t; }} />);
		});
		await act(async () => { openPad(revisitedTarget!); });
		assert.equal(dom.document.querySelector("[data-testid='surface-pin-button']"), null, "restored directly into right panel without floating cover");
		assert.ok(dom.document.querySelector(`[data-right-panel-slot='${DRAWING_PAD_TAB_ID}'] [data-testid='live-canvas']`));

		// 5a. Pressing Esc inside pinned drawing pad closes AND unpins
		const pinnedLive = dom.document.querySelector<HTMLElement>("[data-testid='live-canvas']")!;
		pinnedLive.focus();
		const escEvent = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => { pinnedLive.dispatchEvent(escEvent); });
		assert.equal(escEvent.defaultPrevented, true);
		assert.equal(revisitedStore.isDrawingPadPinned(), false);
		assert.equal(revisitedStore.getSnapshot().tabs.length, 0);
		assert.equal(closeNotifications, 1);

		// 5b. Pin again, then close via Draw toggle (handle.dispose while page is still active) -> auto-unpins
		let handle!: ReturnType<typeof openPad>;
		await act(async () => { handle = openPad(revisitedTarget!); });
		await act(async () => { dom.document.querySelector<HTMLElement>("[data-testid='surface-pin-button']")!.click(); });
		assert.equal(revisitedStore.isDrawingPadPinned(), true);
		await act(async () => { handle.dispose(); });
		assert.equal(revisitedStore.isDrawingPadPinned(), false, "Draw toggle disposal while page is active must unpin");
		assert.equal(revisitedStore.getSnapshot().tabs.length, 0);

		// 5c. Pin again, then close via right-panel tab X button -> auto-unpins
		await act(async () => { openPad(revisitedTarget!); });
		await act(async () => { dom.document.querySelector<HTMLElement>("[data-testid='surface-pin-button']")!.click(); });
		assert.equal(revisitedStore.isDrawingPadPinned(), true);
		await act(async () => { dom.document.querySelector<HTMLElement>(`[data-testid='right-panel-close-${DRAWING_PAD_TAB_ID}']`)!.click(); });
		assert.equal(revisitedStore.isDrawingPadPinned(), false);
		assert.equal(revisitedStore.getSnapshot().tabs.length, 0);
		assert.equal(closeNotifications, 2);

		lifetime.abort();
	});
});
