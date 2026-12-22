"use client";

/**
 * Keyboard shortcuts — window-bubble fallback and registry dispatch.
 * Shared interaction layers own early event snapshots and dismissal:
 *
 * - Tab remains native unless a focused editor or an explicit field-cycle
 *   handler claims it.
 * - Escape reaches dictation cancellation / turn abort only if no original
 *   layer or leaf editor owned it. Closing a layer never exposes this
 *   fallback to the same physical key.
 * - Global actions dispatch lh:kbd-<action> window events; surfaces that are
 *   mounted listen (the lh:chat-renamed pattern). A surface that isn't
 *   mounted simply doesn't listen — an F2 on the graph view is a no-op, not
 *   an error. Actions live in src/core/keyboard.ts (registry + persisted
 *   overrides), the ONE table the settings milestone will render as its
 *   editor.
 *
 * Listeners attach at the WINDOW level (bubble's last stop) so every
 * component-level handler — popovers' own Esc, the composer's Esc — gets the
 * event first and can claim it with stopPropagation.
 */

import { useT } from "@/lib/i18n";
import { useEffect, useId, useRef, useState } from "react";
import { HostDialog } from "@/components/host-dialog";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import { useRouter } from "next/navigation";
import {
	actionForKeyEvent,
	bindingForAction,
	formatBinding,
	kbdEventForAction,
	KEYBOARD_ACTIONS,
} from "@/src/core";
import { pluginQuestionKeySuppressed, composingQuestionKey } from "./plugin-question-keys";
import { isDictationActive } from "@/components/dictation";
import { dispatchFocusedPluginShortcut, hasLegacyInteractionForeground, isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { useSettingsDialog } from "@/components/settings/settings-dialog.tsx";
import { getActiveRightPanel } from "@/components/right-panel-state";
import { usePlugins } from "./plugins";
import { dispatchPluginActionShortcut, pluginShortcutScopeLabel, usePluginShortcutRows } from "./plugin-shortcuts";

// Re-exported for the contract pin (tests/keyboard-toggle-sidebar.test.ts):
// the dispatcher composes event names through the ONE helper — a second
// spelling here is how the ⌘B bug happened.
export { kbdEventForAction };

export function KeyboardShortcuts() {
	const router = useRouter();
	const [cheatOpen, setCheatOpen] = useState(false);
	const { open: openSettings } = useSettingsDialog();
	const controller = useOptionalInteractionLayers();
	const { manager } = usePlugins();

	// Router + cheat + settings state inside a ref so the keydown listener
	// (attached once) never goes stale.
	const handlersRef = useRef<{
		router: ReturnType<typeof useRouter>;
		setCheatOpen: (v: boolean) => void;
		openSettings: () => void;
	}>({ router, setCheatOpen, openSettings });
	handlersRef.current = { router, setCheatOpen, openSettings };
	const heldPanelCloseKey = useRef<string | null>(null);

	useEffect(() => {
		const releaseClosePress = () => { heldPanelCloseKey.current = null; };
		const physicalKey = (e: KeyboardEvent) => e.code || e.key.toLowerCase();
		const onPress = (e: KeyboardEvent) => {
			if (!e.repeat) releaseClosePress();
			else if (heldPanelCloseKey.current !== null && !composingQuestionKey(e) && heldPanelCloseKey.current === physicalKey(e)) {
				e.preventDefault();
				e.stopImmediatePropagation();
			}
		};
		const onRelease = (e: KeyboardEvent) => {
			if (heldPanelCloseKey.current !== null && (heldPanelCloseKey.current === physicalKey(e)
				|| e.key === "Control" || e.key === "Meta" || e.key === "Alt" || e.key === "Shift")) {
				releaseClosePress();
			}
		};
		window.addEventListener("keydown", onPress, true);
		window.addEventListener("keyup", onRelease, true);
		window.addEventListener("blur", releaseClosePress);
		return () => {
			window.removeEventListener("keydown", onPress, true);
			window.removeEventListener("keyup", onRelease, true);
			window.removeEventListener("blur", releaseClosePress);
		};
	}, []);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (pluginQuestionKeySuppressed(e) || composingQuestionKey(e)) return;
			const action = actionForKeyEvent(e);
			// Explicit field-cycle bindings remain scoped. Otherwise native Tab
			// navigation is left to the focused editor and browser.
			if (e.key === "Tab") {
				if (!controller) e.preventDefault();
				if (!action) {
					if (!e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)
						window.dispatchEvent(new CustomEvent("lh:kbd-cycle-fields"));
					return;
				}
			}

			if (e.key === "Escape") {
				// The provider snapshots before leaf handlers. A closed/blocked
				// original owner never exposes this fallback to the same event.
				if (e.defaultPrevented || (controller ? controller.isEscapeOwned(e) : hasLegacyInteractionForeground(document))) return;
				// THE ONE-ESC LAW (owner, keyboard round 2026-10-06): one
				// Esc, one action, on the topmost active layer. Field-level
				// handlers claim at their element (focus in a field: the
				// field's action); every SURFACED layer (popovers, plan,
				// overlays, dialogs) claims at the DOCUMENT level, which
				// fires before this window listener — so reaching here means
				// NOTHING is surfaced and no field is focused. This chain is
				// the fallback, bottom-up: dictation (a live capture, not a
				// surface — it survives Esc that closes a plan or overlay),
				// then abort the turn (a server-side turn has no client
				// request to abort — the abort seam in Chat decides what's
				// honestly stoppable, layered by escAbortTarget).
				if (isDictationActive()) {
					e.preventDefault();
					window.dispatchEvent(new CustomEvent("lh:kbd-cancel-dictation"));
					return;
				}
				window.dispatchEvent(new CustomEvent("lh:kbd-abort-turn"));
				return;
			}

			// ── Registry dispatch. Leaf editors/rebinding keep their claims.
			if (e.defaultPrevented && e.key !== "Tab") return;
			if (!action) { dispatchPluginActionShortcut(e, manager, controller); return; }
			if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) e.preventDefault();

			// Dispatch: global commands we own run here; surface commands
			// ride the window event for the mounted surface to catch.
			switch (action) {
				case "new-session":
					handlersRef.current.router.push("/chat/new");
					break;
				case "open-settings":
					// Settings-app wave: the dialog is the surface, the URL is
					// gone — /settings redirects to the draft shell.
					handlersRef.current.openSettings();
					break;
				case "jump-graph":
					handlersRef.current.router.push("/");
					break;
				case "cheat-sheet":
					handlersRef.current.setCheatOpen(true);
					break;
				case "toggle-right-panel": {
					const panel = getActiveRightPanel();
					if (!panel) break;
					e.preventDefault();
					if (!e.repeat) panel.toggleVisible();
					break;
				}
				case "close-right-panel-tab": {
					const panel = getActiveRightPanel();
					if (e.repeat || !panel || !panel.hasFocus()) break;
					heldPanelCloseKey.current = e.code || e.key.toLowerCase();
					e.preventDefault();
					panel.closeActiveTab();
					break;
				}
				case "toggle-session-notes":
					if (!e.repeat) {
						const event = new CustomEvent(kbdEventForAction(action), { cancelable: true });
						const dispatched = window.dispatchEvent(event);
						if (!dispatched || event.defaultPrevented || document.querySelector('[data-testid="session-notes-chip"]')) e.preventDefault();
					}
					break;
				case "toggle-question-thread":
					{
						const event = new CustomEvent(kbdEventForAction(action), { cancelable: true });
						const dispatched = window.dispatchEvent(event);
						if (!dispatched || event.defaultPrevented || document.querySelector("[data-session-find-root]")) e.preventDefault();
					}
					break;
				case "find":
					{
						const event = new CustomEvent(kbdEventForAction(action), { cancelable: true });
						const dispatched = window.dispatchEvent(event);
						if (!dispatched || event.defaultPrevented || document.querySelector('[data-session-find-root], [data-testid="graph-stage"]')) e.preventDefault();
					}
					break;
				default:
					if (dispatchFocusedPluginShortcut(action, controller)) break;
					// Core dictation is a background-page service, not a modal
					// command. A foreground plugin gets its focused claim above.
					if (action === "toggle-dictation" && !isInteractionScopeEligible(document.body, controller)) break;
					window.dispatchEvent(new CustomEvent(kbdEventForAction(action)));
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [controller, manager]);

	return <CheatSheet open={cheatOpen} onClose={() => setCheatOpen(false)} />;
}

/** The ? overlay — the registry rendered as a table (grouped by scope).
 *  Until the settings milestone ships an editor, this is how shortcuts
 *  stay discoverable. */
function CheatSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
	const t = useT();
	const shortcutKeys = {
		"toggle-dictation": "main.shortcut.toggle-dictation",
		"open-settings": "main.shortcut.open-settings",
		"open-model-picker": "main.shortcut.open-model-picker",
		"cycle-thinking": "main.shortcut.cycle-thinking",
		"toggle-sidebar": "main.shortcut.toggle-sidebar",
		"toggle-right-panel": "main.shortcut.toggle-right-panel",
		"close-right-panel-tab": "main.shortcut.close-right-panel-tab",
		"toggle-session-notes": "main.shortcut.toggle-session-notes",
		"sessions-search": "main.shortcut.sessions-search",
		"jump-graph": "main.shortcut.jump-graph",
		"new-session": "main.shortcut.new-session",
		"rename-session": "main.shortcut.rename-session",
		"toggle-user-thinking": "main.shortcut.toggle-user-thinking",
		"toggle-why": "main.shortcut.toggle-why",
		"find": "main.shortcut.find",
		"cheat-sheet": "main.shortcut.cheat-sheet",
		"question-focus": "main.shortcut.question-focus",
		"question-next-row": "main.shortcut.question-next-row",
		"question-prev-row": "main.shortcut.question-prev-row",
		"question-pick-row": "main.shortcut.question-pick-row",
		"question-pick-number": "main.shortcut.question-pick-number",
		"question-submit": "main.shortcut.question-submit",
		"toggle-question-thread": "main.shortcut.toggle-question-thread",
	} as const;
	const headingId = useId();
	const { rows: pluginRows } = usePluginShortcutRows();
	const scopes = ["global", "right-panel", "chat", "graph"] as const;
	const scopeLabels: Record<(typeof scopes)[number], string> = {
		global: t("main.global"),
		"right-panel": t("main.rightPanel"),
		chat: t("main.chat"),
		graph: t("main.graphView"),
	};
	return (
		<HostDialog open={open} onClose={() => { onClose(); return "closed"; }} aria-labelledby={headingId}
			backdropProps={{
				"data-testid": "cheat-sheet",
				className: "fixed inset-0 z-50 flex items-center justify-center bg-black/50",
			}}
			frame={<div
				className="max-h-[80vh] w-full max-w-[36rem] overflow-y-auto rounded-xl border bg-card p-5 shadow-2xl"
				onClick={(e) => e.stopPropagation()}
			/>}
		>
				<div className="mb-4 flex items-baseline justify-between">
					<span id={headingId} role="heading" aria-level={2} className="text-sm font-medium text-card-foreground">{t("main.keyboardShortcuts")}</span>
					<span className="text-xs text-muted-foreground">{t("main.escClose")}</span>
				</div>
				{scopes.map((scope) => {
					const actions = KEYBOARD_ACTIONS.filter((a) => a.scope === scope);
					if (actions.length === 0) return null;
					return (
						<div key={scope} className="mb-4">
							<div className="mb-1.5 text-xs uppercase tracking-widest text-muted-foreground/70">
								{scopeLabels[scope]}
							</div>
							<div className="flex flex-col gap-1">
								{actions.map((a) => (
									<div key={a.id} className="flex items-center justify-between gap-4 text-sm">
										<span className="text-muted-foreground">{t(shortcutKeys[a.id])}</span>
										<kbd className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-card-foreground">
											{formatBinding(bindingForAction(a.id))}
										</kbd>
									</div>
								))}
							</div>
						</div>
					);
				})}
				{[...new Set(pluginRows.map(row => row.pluginId))].map(pluginId => <div key={pluginId} className="mb-4" data-testid={`kbd-cheat-plugin-${pluginId}`}>
					<div className="mb-1.5 text-xs uppercase tracking-widest text-muted-foreground/70">{pluginRows.find(row => row.pluginId === pluginId)!.pluginName}</div>
					{pluginRows.filter(row => row.pluginId === pluginId).map(row => <div key={row.id} className="mb-1 text-sm">
						<div className="flex items-center justify-between gap-4"><span className="text-muted-foreground">{row.name}</span><kbd className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-card-foreground">{row.binding ? formatBinding(row.binding) : "Unbound"}</kbd></div>
						<div className="text-xs text-muted-foreground/70">{pluginShortcutScopeLabel(row)}{row.reason ? ` · Inactive: ${row.reason}` : ""}</div>
					</div>)}
				</div>)}
		</HostDialog>
	);
}
