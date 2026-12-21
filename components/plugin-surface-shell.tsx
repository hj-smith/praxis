"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PanelRightIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { InteractionLayerOwner, useInteractionLayer, type CloseOutcome } from "./interaction-layers";
import type { SurfaceBoundary } from "./plugin-surface-targets";
import { moveNodePreservingState } from "./right-panel-state";
import type { PluginSurfaceProps } from "@/src/core";

export const DRAWING_PAD_TAB_ID = "drawing-pad";

interface SurfaceRuntime {
	signal: AbortSignal;
	report(error: unknown): void;
	dispose(): void;
}
const EDITABLE_FIELDS = "input:not([type]), input[type='text'], input[type='search'], input[type='email'], input[type='url'], input[type='tel'], input[type='password'], input[type='number'], textarea, [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']";

function enterRegion(boundary: SurfaceBoundary, root: HTMLElement, remembered = false) {
	const { controller } = boundary;
	if (boundary.signal.aborted || !controller.isElementEligible(root)) return;
	const active = root.ownerDocument.activeElement;
	if (active instanceof HTMLElement && root.contains(active) && controller.isElementEligible(active)) return;
	const previous = remembered ? boundary.remembered.get(root) : undefined;
	if (previous && controller.isElementEligible(previous)) { previous.focus({ preventScroll: true }); return; }
	// Opt-in content entry only. Owning-page/native return policy is unchanged.
	if (root.hasAttribute("data-plugin-session-surface")) {
		const marked = [...root.querySelectorAll<HTMLElement>("[data-plugin-initial-focus]")].find(element => controller.isElementEligible(element));
		if (marked) {
			marked.focus({ preventScroll: true });
			if (root.ownerDocument.activeElement === marked) return;
		}
	}
	for (const field of root.querySelectorAll<HTMLElement>(EDITABLE_FIELDS)) {
		if (field.matches("[readonly], [aria-readonly='true']") || !controller.isElementEligible(field)) continue;
		field.focus({ preventScroll: true }); return;
	}
	const heading = root.querySelector<HTMLElement>("h1,h2,h3,h4,h5,h6,[role='heading']");
	if (heading && controller.isElementEligible(heading)) {
		if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
		heading.focus({ preventScroll: true });
	} else {
		// The semantic surface root is display:contents; focus its painted frame.
		const fallback = root.querySelector<HTMLElement>("[data-plugin-session-surface-frame]") ?? root;
		if (!fallback.hasAttribute("tabindex")) fallback.setAttribute("tabindex", "-1");
		fallback.focus({ preventScroll: true });
	}
}

const noopSubscribe = () => () => {};

/** A view, not a modal: no trap, global hiding, viewport portal or scroll lock.
 *  When mounted inside a session with a shared RightPanel, the Drawing Pad can
 *  pin into the right panel side-by-side, unpin back to floating, restore its
 *  pinned state across navigation, and unpin automatically on explicit close. */
export function PluginSurface({ pluginId, title, background = "dimmed", onClose, runtime, boundary, opener, children }: {
	pluginId?: string;
	title: string;
	background?: PluginSurfaceProps["background"];
	onClose?: () => void | Promise<void>;
	runtime: SurfaceRuntime;
	boundary: SurfaceBoundary;
	opener: HTMLElement | null;
	children: ReactNode;
}) {
	const t = useT();
	const root = useRef<HTMLDivElement>(null);
	const popup = useRef<HTMLDivElement>(null);
	const floatingBodyRef = useRef<HTMLDivElement>(null);
	const layerId = useId();
	const controller = boundary.controller;
	const closing = useRef(false);
	const entered = useRef(false);

	const rightPanel = boundary.rightPanel;
	const dockable = Boolean(rightPanel && pluginId === "drawing-pad");
	const [pinned, setPinned] = useState<boolean>(() => dockable && Boolean(rightPanel?.isDrawingPadPinned()));
	const [portalHost] = useState<HTMLDivElement | null>(() => {
		if (!dockable || typeof document === "undefined") return null;
		const host = document.createElement("div");
		host.dataset.pluginSurfacePortal = pluginId ?? "surface";
		host.className = "relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden";
		return host;
	});

	const panelSlot = useSyncExternalStore(
		dockable && rightPanel ? rightPanel.subscribeSlots : noopSubscribe,
		() => (dockable && rightPanel ? rightPanel.getSlot(DRAWING_PAD_TAB_ID) : null),
		() => null,
	);

	const unpin = useCallback(() => {
		if (!dockable || !rightPanel) return;
		setPinned(false);
		rightPanel.setDrawingPadPinned(false);
		rightPanel.closeTab(DRAWING_PAD_TAB_ID, { silent: true });
	}, [dockable, rightPanel]);

	const pinToRightPanel = useCallback((opts?: { activate?: boolean; show?: boolean }) => {
		if (!dockable || !rightPanel) return;
		rightPanel.setDrawingPadPinned(true);
		rightPanel.openTab({
			id: DRAWING_PAD_TAB_ID,
			kind: "drawing-pad",
			title,
			headerAction: {
				label: t("main.drawingPadUnpin"),
				title: t("main.drawingPadUnpin"),
				testId: "surface-unpin-button",
				onClick: unpin,
			},
		}, opts);
		setPinned(true);
	}, [dockable, rightPanel, title, t, unpin]);

	const close = useCallback((): CloseOutcome => {
		if (closing.current || runtime.signal.aborted) return "closed";
		closing.current = true;
		if (dockable && rightPanel) {
			rightPanel.setDrawingPadPinned(false);
			rightPanel.closeTab(DRAWING_PAD_TAB_ID, { silent: true });
		}
		try { void Promise.resolve(onClose?.()).catch(runtime.report); } catch (error) { runtime.report(error); }
		runtime.dispose();
		return "closed";
	}, [dockable, rightPanel, onClose, runtime]);

	// Mount restored pinned drawing pad directly into the right panel tab.
	const initialPinnedRef = useRef(pinned);
	useLayoutEffect(() => {
		if (!dockable || !rightPanel || !initialPinnedRef.current) return;
		const snapshot = rightPanel.getSnapshot();
		const restoredActive = rightPanel.getRestoredActiveTabId();
		const activate = restoredActive === DRAWING_PAD_TAB_ID || !snapshot.activeTabId;
		rightPanel.openTab({
			id: DRAWING_PAD_TAB_ID,
			kind: "drawing-pad",
			title,
			headerAction: {
				label: t("main.drawingPadUnpin"),
				title: t("main.drawingPadUnpin"),
				testId: "surface-unpin-button",
				onClick: unpin,
			},
		}, { activate, show: snapshot.visible });
		// Run once on initial mount when restoring a remembered pinned pad.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Keep the tab title / unpin label fresh when locale changes.
	useEffect(() => {
		if (!dockable || !rightPanel || !pinned) return;
		rightPanel.updateTab(DRAWING_PAD_TAB_ID, {
			title,
			headerAction: {
				label: t("main.drawingPadUnpin"),
				title: t("main.drawingPadUnpin"),
				testId: "surface-unpin-button",
				onClick: unpin,
			},
		});
	}, [dockable, rightPanel, pinned, title, t, unpin]);

	// Closing the drawing-pad tab in RightPanel (X or Ctrl+W) closes & unpins the pad.
	useEffect(() => {
		if (!dockable || !rightPanel) return;
		return rightPanel.onTabClosed((closed) => {
			if (closed.id === DRAWING_PAD_TAB_ID) close();
		});
	}, [dockable, rightPanel, close]);

	// If the plugin itself disposes this surface while the page is STILL active
	// (e.g. clicking the Draw button or pressing Mod+Shift+D to toggle off),
	// automatically unpin and remove the tab. Page navigation aborts boundary.signal
	// first, preserving drawingPadPinned for return restoration.
	useEffect(() => {
		if (!dockable || !rightPanel) return;
		const onRuntimeAbort = () => {
			if (!boundary.signal.aborted) {
				rightPanel.setDrawingPadPinned(false);
				rightPanel.closeTab(DRAWING_PAD_TAB_ID, { silent: true });
			}
		};
		runtime.signal.addEventListener("abort", onRuntimeAbort, { once: true });
		return () => runtime.signal.removeEventListener("abort", onRuntimeAbort);
	}, [dockable, rightPanel, boundary.signal, runtime.signal]);

	// Pressing Escape while focused inside a pinned drawing pad closes & unpins it.
	useEffect(() => {
		if (!dockable || !pinned || !portalHost) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			close();
		};
		portalHost.addEventListener("keydown", onKeyDown);
		return () => portalHost.removeEventListener("keydown", onKeyDown);
	}, [dockable, pinned, portalHost, close]);

	// Move persistent portalHost between floating surface and right panel slot.
	useLayoutEffect(() => {
		if (!portalHost) return;
		if (pinned && panelSlot) {
			moveNodePreservingState(portalHost, panelSlot);
		} else if (!pinned && floatingBodyRef.current) {
			moveNodePreservingState(portalHost, floatingBodyRef.current);
		}
	}, [portalHost, pinned, panelSlot]);

	// Clean up portalHost on unmount.
	useEffect(() => {
		return () => {
			portalHost?.remove();
		};
	}, [portalHost]);

	const focusInitial = useCallback(() => {
		if (!pinned && controller.getTopLayer()?.id === layerId && root.current) enterRegion(boundary, root.current);
	}, [pinned, boundary, controller, layerId]);

	// Capture authority BEFORE useInteractionLayer's registration cleanup. A
	// covered disposal and a departing page have no return authority.
	useLayoutEffect(() => () => {
		if (boundary.signal.aborted || controller.getTopLayer()?.id !== layerId) return;
		const generation = controller.getGeneration() + 1;
		const revision = controller.getFocusRevision();
		queueMicrotask(() => {
			if (boundary.signal.aborted || controller.getGeneration() !== generation || controller.getFocusRevision() !== revision) return;
			if (controller.isElementEligible(opener)) { opener!.focus({ preventScroll: true }); return; }
			const foreground = [...controller.getSnapshot()].reverse().find(layer => layer.kind === "view" && layer.rootRef.current && boundary.stack?.contains(layer.rootRef.current));
			const surviving = foreground?.rootRef.current ?? boundary.body;
			enterRegion(boundary, surviving, true);
		});
	}, [boundary, controller, layerId, opener]);

	const layer = useInteractionLayer({
		id: layerId,
		kind: "view",
		enabled: !pinned && !runtime.signal.aborted && !boundary.signal.aborted,
		// Stack siblings share only the page owner, never another surface's
		// lifecycle (a menu/dialog may explicitly own a surface descendant).
		ownerId: controller.ownerOf(boundary.body)?.id ?? null,
		rootRef: root,
		portalRef: popup,
		onClose: close,
		focusInitial,
	});

	useLayoutEffect(() => {
		if (runtime.signal.aborted) return;
		if (boundary.signal.aborted || !boundary.stack?.isConnected || !boundary.body.isConnected) {
			runtime.report(new Error("Surface target is no longer active")); runtime.dispose(); return;
		}
		if (pinned || !layer.isTop || entered.current) return;
		entered.current = true;
		focusInitial();
	}, [boundary, runtime, pinned, layer.isTop, focusInitial]);

	const contentNode = (
		<div className="relative h-full min-h-0 w-full flex-1 overflow-y-auto" data-plugin-shortcut-owner={pluginId}>
			{children}
		</div>
	);

	if (dockable && portalHost) {
		return (
			<>
				{!pinned && (
					<InteractionLayerOwner.Provider value={layer.id}>
						<div ref={root} data-plugin-session-surface="" data-plugin-shortcut-owner={pluginId} data-interaction-layer={layer.id}
							role="region" aria-label={title} style={{ display: "contents" }}>
							<div data-plugin-session-surface-frame="" tabIndex={-1} aria-label={title}
								className={`pointer-events-auto absolute inset-0 flex min-h-0 flex-col overflow-hidden outline-none ${background === "opaque" ? "bg-background" : "bg-background/80 backdrop-blur-sm"}`}
								style={{ zIndex: 100 + layer.order }}>
								<div ref={floatingBodyRef} className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden" />
								<div className="absolute right-2 top-2 z-10 flex items-center gap-1">
									<button
										type="button"
										data-testid="surface-pin-button"
										onClick={() => pinToRightPanel({ activate: true, show: true })}
										aria-label={t("main.drawingPadPin")}
										title={t("main.drawingPadPin")}
										className="inline-flex h-7 items-center gap-1 rounded-sm border border-border/80 bg-background/90 px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
									>
										<PanelRightIcon className="size-3.5" aria-hidden="true" />
										<span>{t("main.drawingPadPin")}</span>
									</button>
									<button type="button" data-testid="surface-close-button" onClick={close} aria-label={t("upstream.close")} title={t("upstream.close")}
										className="size-7 rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
										<svg viewBox="0 0 16 16" className="mx-auto size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5">
											<path d="M4 4l8 8M12 4l-8 8" />
										</svg>
									</button>
								</div>
							</div>
							<div ref={popup} data-interaction-popup-host={layer.id}
								className="pointer-events-none [&>*]:pointer-events-auto"
								style={{ position: "absolute", inset: 0, zIndex: 100 + layer.order }} />
						</div>
					</InteractionLayerOwner.Provider>
				)}
				{createPortal(contentNode, portalHost)}
			</>
		);
	}

	return <InteractionLayerOwner.Provider value={layer.id}>
		<div ref={root} data-plugin-session-surface="" data-plugin-shortcut-owner={pluginId} data-interaction-layer={layer.id}
			role="region" aria-label={title} style={{ display: "contents" }}>
			<div data-plugin-session-surface-frame="" tabIndex={-1} aria-label={title}
				className={`pointer-events-auto absolute inset-0 flex min-h-0 flex-col overflow-hidden outline-none ${background === "opaque" ? "bg-background" : "bg-background/80 backdrop-blur-sm"}`}
				style={{ zIndex: 100 + layer.order }}>
			<div className="min-h-0 w-full flex-1 overflow-y-auto">{children}</div>
			<button type="button" onClick={close} aria-label={t("upstream.close")} title={t("upstream.close")}
				className="absolute right-2 top-2 z-10 size-7 rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
				<svg viewBox="0 0 16 16" className="mx-auto size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5">
					<path d="M4 4l8 8M12 4l-8 8" />
				</svg>
			</button>
			</div>
			{/* Same INTEGER rank, after the frame: even passive z-50 tooltips
			    paint above this frame, while the host remains below newer views.
			    No transform: fixed-position popup geometry remains viewport-based. */}
			<div ref={popup} data-interaction-popup-host={layer.id}
				className="pointer-events-none [&>*]:pointer-events-auto"
				style={{ position: "absolute", inset: 0, zIndex: 100 + layer.order }} />
		</div>
	</InteractionLayerOwner.Provider>;
}
