"use client";

import { createContext, useContext } from "react";

export type RightPanelTabKind = "notes" | "demo" | "drawing-pad";

export interface RightPanelTab {
	id: string;
	kind: RightPanelTabKind;
	title: string;
	/** Optional action rendered inside the panel header while this tab is active (e.g. "Show inline" or "Unpin"). */
	headerAction?: {
		label: string;
		title?: string;
		testId?: string;
		onClick: () => void;
	};
}

export interface PersistedRightPanelLayout {
	width: number;
	visible: boolean;
}

export interface PersistedSessionRightPanel {
	tabs: Array<{ id: string; kind: RightPanelTabKind; title: string }>;
	activeTabId: string | null;
	visible?: boolean;
	drawingPadPinned?: boolean;
}

export interface RightPanelSnapshot {
	chatId: string;
	tabs: readonly RightPanelTab[];
	activeTabId: string | null;
	visible: boolean;
	width: number;
	drawingPadPinned: boolean;
	hydrated: boolean;
}

export const DEFAULT_RIGHT_PANEL_WIDTH = 440;
export const MIN_RIGHT_PANEL_WIDTH = 300;
export const MAX_RIGHT_PANEL_WIDTH = 860;

const LAYOUT_STORAGE_KEY = "lh:right-panel:layout";
const SESSION_STORAGE_PREFIX = "lh:right-panel:session:";

export function clampRightPanelWidth(width: number, viewportWidth?: number): number {
	const safe = Number.isFinite(width) ? Math.round(width) : DEFAULT_RIGHT_PANEL_WIDTH;
	const viewportCap = viewportWidth && Number.isFinite(viewportWidth) && viewportWidth >= 768
		? Math.max(MIN_RIGHT_PANEL_WIDTH, Math.floor(viewportWidth - 320))
		: MAX_RIGHT_PANEL_WIDTH;
	const max = Math.min(MAX_RIGHT_PANEL_WIDTH, viewportCap);
	return Math.min(Math.max(safe, MIN_RIGHT_PANEL_WIDTH), max);
}

export function readRightPanelLayout(storage?: Pick<Storage, "getItem"> | null): PersistedRightPanelLayout {
	if (!storage) return { width: DEFAULT_RIGHT_PANEL_WIDTH, visible: false };
	try {
		const raw = storage.getItem(LAYOUT_STORAGE_KEY);
		if (!raw) return { width: DEFAULT_RIGHT_PANEL_WIDTH, visible: false };
		const parsed = JSON.parse(raw) as Partial<PersistedRightPanelLayout>;
		return {
			width: clampRightPanelWidth(typeof parsed.width === "number" ? parsed.width : DEFAULT_RIGHT_PANEL_WIDTH),
			visible: parsed.visible === true,
		};
	} catch {
		return { width: DEFAULT_RIGHT_PANEL_WIDTH, visible: false };
	}
}

export function writeRightPanelLayout(layout: PersistedRightPanelLayout, storage?: Pick<Storage, "setItem"> | null): void {
	if (!storage) return;
	try {
		storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({
			width: clampRightPanelWidth(layout.width),
			visible: Boolean(layout.visible),
		}));
	} catch {
		/* ignore storage quota/privacy failures */
	}
}

function isTabKind(value: unknown): value is RightPanelTabKind {
	return value === "notes" || value === "demo" || value === "drawing-pad";
}

export function readSessionRightPanel(chatId: string, storage?: Pick<Storage, "getItem"> | null): PersistedSessionRightPanel {
	const empty: PersistedSessionRightPanel = { tabs: [], activeTabId: null };
	if (!storage || !chatId) return empty;
	try {
		const raw = storage.getItem(`${SESSION_STORAGE_PREFIX}${chatId}`);
		if (!raw) return empty;
		const parsed = JSON.parse(raw) as Partial<PersistedSessionRightPanel>;
		const seen = new Set<string>();
		const tabs = Array.isArray(parsed.tabs)
			? parsed.tabs.filter((item): item is { id: string; kind: RightPanelTabKind; title: string } => {
				if (!item || typeof item !== "object") return false;
				if (typeof item.id !== "string" || !item.id || seen.has(item.id)) return false;
				if (!isTabKind(item.kind) || typeof item.title !== "string") return false;
				seen.add(item.id);
				return true;
			})
			: [];
		const activeTabId = typeof parsed.activeTabId === "string" && seen.has(parsed.activeTabId)
			? parsed.activeTabId
			: tabs[0]?.id ?? null;
		return {
			tabs,
			activeTabId,
			...(typeof parsed.visible === "boolean" ? { visible: parsed.visible } : {}),
			...(typeof parsed.drawingPadPinned === "boolean" ? { drawingPadPinned: parsed.drawingPadPinned } : {}),
		};
	} catch {
		return empty;
	}
}

export function writeSessionRightPanel(chatId: string, state: PersistedSessionRightPanel, storage?: Pick<Storage, "setItem" | "removeItem"> | null): void {
	if (!storage || !chatId) return;
	try {
		if (state.tabs.length === 0 && !state.drawingPadPinned) {
			storage.removeItem(`${SESSION_STORAGE_PREFIX}${chatId}`);
			return;
		}
		storage.setItem(`${SESSION_STORAGE_PREFIX}${chatId}`, JSON.stringify(state));
	} catch {
		/* ignore storage quota/privacy failures */
	}
}

/**
 * Move a live DOM node (including sandboxed iframes or 2D canvases) between
 * containers without tearing down React state, using Element.moveBefore when
 * available so Chromium/Electron preserves iframe JS state.
 */
export function moveNodePreservingState(node: HTMLElement, destination: HTMLElement): void {
	if (node.parentNode === destination) return;
	const moveBefore = (destination as HTMLElement & { moveBefore?: (child: Node, before: Node | null) => void }).moveBefore;
	if (typeof moveBefore === "function" && node.isConnected && destination.isConnected) {
		try {
			moveBefore.call(destination, node, null);
			return;
		} catch {
			/* fall through to appendChild */
		}
	}
	destination.appendChild(node);
}

export interface RightPanelStore {
	readonly chatId: string;
	subscribe(listener: () => void): () => void;
	getSnapshot(): RightPanelSnapshot;
	hydrate(): void;
	openTab(tab: RightPanelTab, options?: { activate?: boolean; show?: boolean }): void;
	updateTab(id: string, patch: Partial<Pick<RightPanelTab, "title" | "headerAction">>): void;
	closeTab(id: string, options?: { silent?: boolean }): void;
	closeActiveTab(): boolean;
	selectTab(id: string): void;
	show(): void;
	hide(): void;
	toggleVisible(): void;
	setWidth(width: number, viewportWidth?: number): void;
	setDrawingPadPinned(pinned: boolean): void;
	isDrawingPadPinned(): boolean;
	shouldRestoreTab(id: string): boolean;
	getRestoredActiveTabId(): string | null;
	registerSlot(id: string, element: HTMLElement | null): void;
	getSlot(id: string): HTMLElement | null;
	subscribeSlots(listener: () => void): () => void;
	setRegionElement(element: HTMLElement | null): void;
	getRegionElement(): HTMLElement | null;
	hasFocus(): boolean;
	onTabClosed(listener: (tab: RightPanelTab) => void): () => void;
}

export function createRightPanelStore(chatId: string, options?: {
	storage?: Storage | null;
	notesTitle?: string;
}): RightPanelStore {
	const getStorage = (): Storage | null => {
		if (options && "storage" in options) return options.storage ?? null;
		return typeof window !== "undefined" ? window.localStorage : null;
	};

	let snapshot: RightPanelSnapshot = {
		chatId,
		tabs: [],
		activeTabId: null,
		visible: false,
		width: DEFAULT_RIGHT_PANEL_WIDTH,
		drawingPadPinned: false,
		hydrated: false,
	};

	let restoredTabIds = new Set<string>();
	let restoredActiveTabId: string | null = null;
	let regionElement: HTMLElement | null = null;

	const listeners = new Set<() => void>();
	const slotListeners = new Set<() => void>();
	const closeListeners = new Set<(tab: RightPanelTab) => void>();
	const slots = new Map<string, HTMLElement>();

	const notify = () => {
		for (const listener of listeners) listener();
	};
	const notifySlots = () => {
		for (const listener of slotListeners) listener();
	};

	const persist = () => {
		if (!snapshot.hydrated) return;
		const storage = getStorage();
		writeRightPanelLayout({ width: snapshot.width, visible: snapshot.visible }, storage);
		// Persist all currently mounted tabs plus any restored-but-not-yet-mounted demo/drawing tabs.
		const persistedTabs: Array<{ id: string; kind: RightPanelTabKind; title: string }> = snapshot.tabs.map(t => ({
			id: t.id,
			kind: t.kind,
			title: t.title,
		}));
		writeSessionRightPanel(chatId, {
			tabs: persistedTabs,
			activeTabId: snapshot.activeTabId,
			visible: snapshot.visible,
			drawingPadPinned: snapshot.drawingPadPinned,
		}, storage);
	};

	const setSnapshot = (next: RightPanelSnapshot, shouldPersist = true) => {
		snapshot = next;
		if (shouldPersist) persist();
		notify();
	};

	const store: RightPanelStore = {
		chatId,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getSnapshot() {
			return snapshot;
		},
		hydrate() {
			if (snapshot.hydrated) return;
			const storage = getStorage();
			const layout = readRightPanelLayout(storage);
			const session = readSessionRightPanel(chatId, storage);
			restoredTabIds = new Set(session.tabs.map(t => t.id));
			restoredActiveTabId = session.activeTabId;

			// Notes tab can be restored immediately because its component is always available in RightPanel.
			// Demo and drawing-pad tabs restore via shouldRestoreTab() when their owners mount.
			const initialTabs: RightPanelTab[] = [...snapshot.tabs];
			const existingIds = new Set(initialTabs.map(t => t.id));
			for (const saved of session.tabs) {
				if (saved.kind === "notes" && !existingIds.has(saved.id)) {
					initialTabs.push({ id: saved.id, kind: "notes", title: options?.notesTitle ?? saved.title });
					existingIds.add(saved.id);
				}
			}

			const visible = session.visible !== undefined ? session.visible : (initialTabs.length > 0 || session.drawingPadPinned === true ? layout.visible : false);
			const activeTabId = snapshot.activeTabId
				?? (session.activeTabId && existingIds.has(session.activeTabId) ? session.activeTabId : initialTabs[0]?.id ?? null);

			setSnapshot({
				chatId,
				tabs: initialTabs,
				activeTabId,
				visible: visible && (initialTabs.length > 0 || restoredTabIds.size > 0 || session.drawingPadPinned === true),
				width: layout.width,
				drawingPadPinned: session.drawingPadPinned === true,
				hydrated: true,
			}, false);
		},
		openTab(tab, opts) {
			const activate = opts?.activate ?? true;
			const show = opts?.show ?? true;
			const existingIndex = snapshot.tabs.findIndex(item => item.id === tab.id);
			const tabs = existingIndex >= 0
				? snapshot.tabs.map((item, index) => index === existingIndex ? { ...item, ...tab } : item)
				: [...snapshot.tabs, tab];
			const activeTabId = activate || !snapshot.activeTabId ? tab.id : snapshot.activeTabId;
			const visible = show ? true : snapshot.visible;
			setSnapshot({ ...snapshot, tabs, activeTabId, visible });
		},
		updateTab(id, patch) {
			const index = snapshot.tabs.findIndex(item => item.id === id);
			if (index === -1) return;
			const current = snapshot.tabs[index]!;
			const updated: RightPanelTab = { ...current, ...patch };
			const tabs = snapshot.tabs.map((item, i) => i === index ? updated : item);
			setSnapshot({ ...snapshot, tabs }, patch.title !== undefined && patch.title !== current.title);
		},
		closeTab(id, opts) {
			const index = snapshot.tabs.findIndex(item => item.id === id);
			restoredTabIds.delete(id);
			if (index === -1) return;
			const removed = snapshot.tabs[index]!;
			const tabs = snapshot.tabs.filter(item => item.id !== id);
			let activeTabId = snapshot.activeTabId;
			if (activeTabId === id) {
				const fallback = tabs[Math.min(index, tabs.length - 1)];
				activeTabId = fallback?.id ?? null;
			}
			const visible = tabs.length > 0 ? snapshot.visible : false;
			setSnapshot({ ...snapshot, tabs, activeTabId, visible });
			if (!opts?.silent) {
				for (const listener of closeListeners) listener(removed);
			}
		},
		closeActiveTab() {
			if (!snapshot.visible || !snapshot.activeTabId) return false;
			store.closeTab(snapshot.activeTabId);
			return true;
		},
		selectTab(id) {
			if (!snapshot.tabs.some(item => item.id === id)) return;
			if (snapshot.activeTabId === id && snapshot.visible) return;
			setSnapshot({ ...snapshot, activeTabId: id, visible: true });
		},
		show() {
			if (snapshot.visible) return;
			const activeTabId = snapshot.activeTabId ?? snapshot.tabs[0]?.id ?? null;
			setSnapshot({ ...snapshot, visible: true, activeTabId });
		},
		hide() {
			if (!snapshot.visible) return;
			setSnapshot({ ...snapshot, visible: false });
		},
		toggleVisible() {
			if (snapshot.visible) store.hide();
			else store.show();
		},
		setWidth(width, viewportWidth) {
			const clamped = clampRightPanelWidth(width, viewportWidth);
			if (clamped === snapshot.width) return;
			setSnapshot({ ...snapshot, width: clamped });
		},
		setDrawingPadPinned(pinned) {
			if (snapshot.drawingPadPinned === pinned) return;
			setSnapshot({ ...snapshot, drawingPadPinned: pinned });
		},
		isDrawingPadPinned() {
			return snapshot.drawingPadPinned;
		},
		shouldRestoreTab(id) {
			return restoredTabIds.has(id);
		},
		getRestoredActiveTabId() {
			return restoredActiveTabId;
		},
		registerSlot(id, element) {
			const previous = slots.get(id) ?? null;
			if (previous === element) return;
			if (element) slots.set(id, element);
			else slots.delete(id);
			notifySlots();
		},
		getSlot(id) {
			return slots.get(id) ?? null;
		},
		subscribeSlots(listener) {
			slotListeners.add(listener);
			return () => slotListeners.delete(listener);
		},
		setRegionElement(element) {
			regionElement = element;
		},
		getRegionElement() {
			return regionElement;
		},
		hasFocus() {
			if (!snapshot.visible || snapshot.tabs.length === 0 || !regionElement) return false;
			const active = regionElement.ownerDocument?.activeElement;
			return !!active && regionElement.contains(active);
		},
		onTabClosed(listener) {
			closeListeners.add(listener);
			return () => closeListeners.delete(listener);
		},
	};

	return store;
}

export const RightPanelContext = createContext<RightPanelStore | null>(null);

export function useOptionalRightPanel(): RightPanelStore | null {
	return useContext(RightPanelContext);
}

export function useRightPanel(): RightPanelStore {
	const store = useContext(RightPanelContext);
	if (!store) throw new Error("useRightPanel must be used inside RightPanelContext.Provider");
	return store;
}

// ─── Active session right-panel registry (for global keyboard shortcuts) ────

let activeRightPanel: RightPanelStore | null = null;

export function registerActiveRightPanel(store: RightPanelStore): () => void {
	activeRightPanel = store;
	return () => {
		if (activeRightPanel === store) activeRightPanel = null;
	};
}

export function getActiveRightPanel(): RightPanelStore | null {
	return activeRightPanel;
}
