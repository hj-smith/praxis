"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPluginSessionActionContext, pluginShortcutMatches } from "@/src/core";
import type { MobilePluginSession } from "@/src/server";
import { hasMobilePluginExercise, MobilePluginExercise, type ExerciseCommand } from "./mobile-plugin-exercise";
import { InteractionLayersProvider, useInteractionLayers } from "./interaction-layers";
import { placedPluginActions, pluginActionDisabled, PluginSessionTopBarActions, PluginTopBarActions } from "./plugin-chrome";
import { PluginsSection } from "./settings/plugins-section";
import { PluginSettingsPage } from "./settings/plugin-settings-page";
import { PluginCodeBlock } from "./plugin-renderers";
import { pluginItemLabel } from "@/lib/i18n/plugin-copy";
import { useI18n, useT } from "@/lib/i18n";
import { type PluginHost } from "./plugin-manager";
import { dispatchPluginActionShortcut, usePluginShortcutPage, usePluginShortcutRows } from "./plugin-shortcuts";
import { SurfaceRegion, usePageSurfaceBoundary } from "./plugin-surfaces";
import { importPluginModule, PluginMountPoint, PluginWidgets, SessionPluginsProvider, usePlugins } from "./plugins";

type Command = { type: "run" | "key" | "close" | "refresh" | "exercise" | "exercise-result";
	key?: string; draft?: string; request?: number; accepted?: boolean; error?: string };

function notify(payload: object) {
	(window as Window & { ReactNativeWebView?: { postMessage(value: string): void } }).ReactNativeWebView?.postMessage(JSON.stringify(payload));
}
function prefix() { return location.pathname.split("/api/praxis-plugin/")[0] ?? ""; }
function pluginUrl(path: string) {
	if (path === "/api/plugins") return `${prefix()}/api/praxis-plugin/registry`;
	const resource = path.replace(/^\/api\/plugins\//, "/api/praxis-plugin/")
		.replace(/^\/api\/praxis-plugin\/([^/]+)\/assets\//, "/api/praxis-plugin/$1/bundle/");
	return prefix() + resource;
}
function pluginPathname() {
	const query = new URLSearchParams(location.search);
	const page = query.get("page"), chat = query.get("chat"), plugin = query.get("plugin"), view = query.get("view");
	if (page) return page;
	if (chat) return `/chat/${encodeURIComponent(chat)}`;
	return plugin && view ? `/plugins/${encodeURIComponent(plugin)}/${encodeURIComponent(view)}` : "/plugins";
}
const host: PluginHost = {
	fetch: (input, init) => fetch(pluginUrl(String(input)), init),
	importModule: path => importPluginModule(pluginUrl(path), `${prefix()}/plugin-loader.js?v=3`),
	pathname: pluginPathname,
	navigate: path => window.dispatchEvent(new CustomEvent("praxis-plugin-navigation", { detail: path })),
	style: (path, onError) => {
		const link = document.createElement("link");
		link.rel = "stylesheet"; link.href = pluginUrl(path); link.onerror = onError;
		document.head.append(link);
		return () => link.remove();
	},
};

export function MobilePluginWorkspace({ pluginId, viewId, settings, codeBlock, inline = false }: { pluginId?: string; viewId?: string; settings: boolean; codeBlock: boolean; inline?: boolean }) {
	return <InteractionLayersProvider><SessionPluginsProvider host={host}>
		{codeBlock ? <WorkspaceCodeBlock inline={inline} /> : <Workspace pluginId={pluginId} viewId={viewId} settings={settings} />}
	</SessionPluginsProvider></InteractionLayersProvider>;
}

function WorkspaceCodeBlock({ inline }: { inline: boolean }) {
	const { locale } = useI18n();
	const en = locale === "en";
	const { snapshot } = usePlugins();
	const wrapRef = useRef<HTMLElement>(null);
	const [block, setBlock] = useState<{ language: string; source: string } | undefined>(() =>
		typeof window === "undefined" ? undefined : (window as Window & { __praxisMobileCode?: { language: string; source: string } }).__praxisMobileCode);
	useEffect(() => {
		const w = window as Window & { __praxisMobileCode?: { language: string; source: string } };
		if (w.__praxisMobileCode) setBlock(w.__praxisMobileCode);
		const receive = (event: Event) => {
			const detail = (event as CustomEvent<{ language: string; source: string }>).detail;
			w.__praxisMobileCode = detail;
			setBlock(detail);
		};
		const close = (event: KeyboardEvent) => { if (!inline && event.key === "Escape") notify({ type: "close" }); };
		window.addEventListener("praxis-mobile-code", receive);
		window.addEventListener("keydown", close);
		notify({ type: "block-ready" });
		return () => { window.removeEventListener("praxis-mobile-code", receive); window.removeEventListener("keydown", close); };
	}, [inline]);
	useEffect(() => {
		const el = wrapRef.current;
		if (!el || snapshot.loading || !block) return;
		const registered = snapshot.codeBlocks.some(entry => entry.renderer.language === block.language);
		let lastKey = "";
		const measure = () => {
			const settled = !registered || Boolean(el.querySelector(".rich-code-blocks--rendered, [role='alert']"));
			const h = Math.max(Math.ceil(el.getBoundingClientRect().height), el.scrollHeight);
			const key = `${h}:${settled ? 1 : 0}`;
			if (h > 0 && key !== lastKey) {
				lastKey = key;
				notify({ type: "block-size", height: h, settled });
			}
		};
		measure();
		const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
		ro?.observe(el);
		const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(measure) : undefined;
		mo?.observe(el, { childList: true, subtree: true, attributes: true });
		void document.fonts?.ready.then(measure);
		return () => { ro?.disconnect(); mo?.disconnect(); };
	}, [block, snapshot.codeBlocks, snapshot.loading]);
	return <main ref={wrapRef} className={inline ? "bg-background text-foreground" : "min-h-dvh bg-background p-4 text-foreground"}>
		{snapshot.loading || !block ? <p role="status" className={inline ? "p-3 text-xs text-muted-foreground" : undefined}>{en ? "Preparing plugin preview…" : "正在准备插件图块"}</p> : <PluginCodeBlock {...block} meta="" incomplete={false}
			fallback={<div className={inline ? "p-3" : undefined}><p className="mb-3 text-sm text-muted-foreground">{en ? "Preview is unavailable. The source is shown below." : "这类图块当前不可渲染，可查看原文。"}</p><pre className="overflow-x-auto text-sm">{block.source}</pre></div>} />}
	</main>;
}

function Workspace({ pluginId, viewId, settings }: { pluginId?: string; viewId?: string; settings: boolean }) {
	const t = useT();
	const { locale } = useI18n();
	const en = locale === "en";
	const title = en ? "Plugins" : "插件";
	const { snapshot, manager } = usePlugins();
	const controller = useInteractionLayers();
	const body = useRef<HTMLElement>(null);
	const [openSettings, setOpenSettings] = useState(settings);
	const [settingsPlugin, setSettingsPlugin] = useState(settings ? pluginId : undefined);
	const key = pluginId && viewId ? `/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(viewId)}` : "/plugins";
	const target = usePageSurfaceBoundary({ active: true, viewKey: key, bodyRef: body });
	const plugin = snapshot.plugins.find((item) => item.info.id === pluginId);
	const view = plugin?.views.find((item) => item.id === viewId);
	const activeSettings = snapshot.plugins.find((item) => item.info.id === settingsPlugin);
	const sidebar = { surface: "sidebar", placement: "sidebar" } as const;
	const context = pluginId && viewId ? { surface: "plugin-view" as const, pluginId, viewId } : sidebar;
	const viewNames = new Set(snapshot.plugins.flatMap((item) => item.views.map((entry) => `${item.info.id}:${entry.name}`)));
	const sidebarActions = placedPluginActions(snapshot.plugins, sidebar).filter((item) => !viewNames.has(`${item.pluginId}:${item.action.name}`));
	usePluginShortcutPage(key, () => {
		if (openSettings) return undefined;
		return context.surface === "plugin-view" ? context : { surface: "app", pathname: key };
	});
	useEffect(() => {
		if (!manager) return;
		const interval = window.setInterval(() => void manager.reload(false), 10000);
		return () => window.clearInterval(interval);
	}, [manager]);
	useEffect(() => {
		const navigate = (event: Event) => notify({ type: "navigate", path: (event as CustomEvent<string>).detail });
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") { dispatchPluginActionShortcut(event, manager, controller); return; }
			if (event.defaultPrevented || controller.isEscapeOwned(event)) return;
			if (settingsPlugin) setSettingsPlugin(undefined);
			else if (openSettings && !settings) setOpenSettings(false);
			else notify({ type: "close" });
		};
		window.addEventListener("praxis-plugin-navigation", navigate);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("praxis-plugin-navigation", navigate);
			window.removeEventListener("keydown", onKey);
		};
	}, [controller, manager, openSettings, settings, settingsPlugin]);
	return <main ref={body} className="relative flex h-dvh min-h-0 flex-col bg-background text-foreground">
		<header className="flex min-h-12 flex-wrap items-center gap-2 border-b px-3">
			<span className="flex-1 text-sm font-semibold">{openSettings ? (en ? "Plugin settings" : "插件设置") : view ? pluginItemLabel(t, pluginId!, view.name) : title}</span>
			{!openSettings && context.surface === "plugin-view" && <PluginTopBarActions context={{ placement: "top-bar", ...context }} />}
			{!openSettings && <button type="button" onClick={() => { setOpenSettings(true); setSettingsPlugin(pluginId); }} className="lh-button">{en ? "Manage plugins" : "管理插件"}</button>}
			{openSettings && (settingsPlugin || !settings) && <button type="button" className="lh-button" onClick={() => {
				if (settingsPlugin) setSettingsPlugin(undefined); else setOpenSettings(false);
			}}>{en ? "Back" : "返回"}</button>}
		</header>
		<div className="min-h-0 flex-1 overflow-y-auto p-3">
			{snapshot.error && <p role="alert" className="text-sm text-destructive">{snapshot.error}</p>}
			{snapshot.loading ? <p role="status" className="text-sm text-muted-foreground">{en ? "Loading plugins…" : "正在加载插件"}</p> : openSettings ? activeSettings
				? <PluginSettingsPage plugin={activeSettings} />
				: <div className="space-y-5"><PluginsSection origin="core" onOpenSettings={setSettingsPlugin} /><PluginsSection onOpenSettings={setSettingsPlugin} /></div>
				: pluginId && viewId ? plugin?.info.enabled && view
					? <PluginMountPoint key={`${key}/${plugin.info.revision}`} pluginId={pluginId} mount={view.mount} label={view.name} />
					: <p role="status" className="text-sm text-muted-foreground">{!plugin ? (en ? "Plugin not installed" : "插件未安装") : !plugin.info.enabled ? (en ? "Plugin disabled" : "插件已停用") : (en ? "This view is unavailable" : "此视图不可用")}</p>
					: <>
						<div className="grid gap-2">{snapshot.plugins.flatMap((item) => item.info.enabled ? item.views.map((entry) => {
							const path = `/plugins/${encodeURIComponent(item.info.id)}/${encodeURIComponent(entry.id)}`;
							return <button key={path} type="button" className="lh-button w-full justify-start" onClick={() => notify({ type: "navigate", path })}>
								{pluginItemLabel(t, item.info.id, entry.name)}
							</button>;
						}) : [])}</div>
						{sidebarActions.map((item) => <button key={item.key} type="button" className="lh-button mt-2 w-full justify-start"
							disabled={item.busy || pluginActionDisabled(item.action, sidebar)} onClick={() => void manager?.runAction(item.pluginId, item.action, () => sidebar)}>
							{item.action.name}
						</button>)}
					</>}
		</div>
		<SurfaceRegion target={target} /><PluginWidgets />
	</main>;
}

function dispatchMobileKey(command: Command, fallback: HTMLElement | null) {
	const pieces = command.type === "close" ? ["Escape"] : (command.key ?? "").split("+");
	const key = pieces.at(-1) === "escape" ? "Escape" : pieces.at(-1);
	(document.activeElement ?? fallback)?.dispatchEvent(new KeyboardEvent("keydown", { key,
		ctrlKey: pieces.includes("mod"), shiftKey: pieces.includes("shift"), altKey: pieces.includes("alt"), bubbles: true, cancelable: true }));
}

export function MobilePagePluginHost({ path }: { path: string }) {
	return <InteractionLayersProvider><SessionPluginsProvider host={host}><PageActions path={path} /></SessionPluginsProvider></InteractionLayersProvider>;
}

const sidebar = { placement: "sidebar", surface: "sidebar" } as const;
const graph = { placement: "graph", surface: "graph" } as const;

function PageActions({ path }: { path: string }) {
	const { manager, snapshot } = usePlugins();
	const { rows } = usePluginShortcutRows();
	const controller = useInteractionLayers();
	const body = useRef<HTMLElement>(null);
	const target = usePageSurfaceBoundary({ active: true, viewKey: path, bodyRef: body });
	const page = { surface: "app", pathname: path } as const;
	usePluginShortcutPage(path, () => page);
	const actions = [sidebar, ...(path === "/graph" ? [graph] : [])].flatMap(context =>
		placedPluginActions(snapshot.plugins, context).map(item => ({ ...item, context })));
	const bindings = rows.filter(row => row.status === "active" && pluginShortcutMatches(row, page)).map(row => row.binding);
	const payload = JSON.stringify({ type: "actions", actions: actions.map(item => ({ key: item.key, title: item.action.name,
		placement: item.context.placement, disabled: item.busy || pluginActionDisabled(item.action, item.context) })), bindings });
	useEffect(() => {
		if (snapshot.error) notify({ type: "error", text: snapshot.error });
		else if (!snapshot.loading && target) notify(JSON.parse(payload));
	}, [payload, snapshot.error, snapshot.loading, target]);
	useEffect(() => {
		if (!manager) return;
		const interval = window.setInterval(() => void manager.reload(false), 10000);
		return () => window.clearInterval(interval);
	}, [manager]);
	useEffect(() => {
		const navigate = (event: Event) => notify({ type: "navigate", path: (event as CustomEvent<string>).detail });
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") { dispatchPluginActionShortcut(event, manager, controller); return; }
			if (!event.defaultPrevented && !controller.isEscapeOwned(event)) notify({ type: "close" });
		};
		const onCommand = (event: Event) => {
			const command = (event as CustomEvent<Command>).detail;
			if (command.type === "run") {
				const item = actions.find(action => action.key === command.key);
				if (item) void manager?.runAction(item.pluginId, item.action, item.context);
			} else if (command.type === "key" || command.type === "close") dispatchMobileKey(command, body.current);
		};
		window.addEventListener("praxis-plugin-navigation", navigate);
		window.addEventListener("keydown", onKey);
		window.addEventListener("praxis-mobile-command", onCommand);
		return () => {
			window.removeEventListener("praxis-plugin-navigation", navigate);
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("praxis-mobile-command", onCommand);
		};
	}, [actions, controller, manager]);
	return <main ref={body} className="relative min-h-dvh bg-background text-foreground"><SurfaceRegion target={target} /><PluginWidgets /></main>;
}

export function MobilePluginHost({ session }: { session: MobilePluginSession }) {
	return <InteractionLayersProvider><SessionPluginsProvider host={host}><SessionActions initial={session} /></SessionPluginsProvider></InteractionLayersProvider>;
}

function SessionActions({ initial }: { initial: MobilePluginSession }) {
	const { locale } = useI18n();
	const [session, setSession] = useState(initial);
	const [exerciseOpen, setExerciseOpen] = useState(false);
	const [exerciseError, setExerciseError] = useState("");
	const sequence = useRef(0);
	const refreshSequence = useRef(0);
	const requests = useRef(new Map<number, (accepted: boolean) => void>());
	const reload = useCallback(async () => {
		const sequence = ++refreshSequence.current;
		try {
			const response = await fetch(`${prefix()}/api/praxis-plugin/session/${encodeURIComponent(initial.sessionId)}`, { cache: "no-store" });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const fresh: MobilePluginSession = await response.json();
			if (sequence === refreshSequence.current) setSession(fresh);
		} catch (error) {
			if (sequence === refreshSequence.current) setExerciseError(String(error));
		}
	}, [initial.sessionId]);
	useEffect(() => {
		const pending = requests.current;
		return () => { for (const finish of pending.values()) finish(false); pending.clear(); };
	}, []);
	const sendExercise = useCallback((input: ExerciseCommand) => new Promise<boolean>((resolve) => {
		setExerciseError("");
		const request = ++sequence.current;
		requests.current.set(request, resolve);
		notify({ type: "exercise-submit", request, input });
	}), []);
	const { manager, snapshot } = usePlugins();
	useEffect(() => {
		if (!manager) return;
		const interval = window.setInterval(() => { void manager.reload(false); }, 10000);
		return () => window.clearInterval(interval);
	}, [manager]);
	const { rows } = usePluginShortcutRows();
	const controller = useInteractionLayers();
	const body = useRef<HTMLElement>(null);
	const refreshActions = useRef<(() => void) | null>(null);
	const draft = useRef("");
	const [extension, setExtension] = useState<{ plugin: string; view: string }>();
	const target = usePageSurfaceBoundary({ active: true, viewKey: session.sessionId, bodyRef: body });
	const actionContext = () => target ? createPluginSessionActionContext({ placement: "top-bar", surface: "session", sessionId: session.sessionId, kind: session.kind, surfaceTarget: target },
		() => ({ ...session, status: session.busy ? "streaming" : "ready", reconciliation: "ready", busy: session.busy, compacting: false, contextTokens: null, queuedSteers: [],
			composer: { text: draft.current }, input: { type: "text", sessionId: session.sessionId, sessionKind: session.kind, channels: ["content"], surfaceTarget: target } })) : undefined;
	const context = actionContext();
	const capture = () => { const current = actionContext(); if (current) void current.view; return current; };
	usePluginShortcutPage(`/chat/${encodeURIComponent(session.sessionId)}`, () => exerciseOpen ? undefined : capture());
	const actions = context ? placedPluginActions(snapshot.plugins, context) : [];
	const bindings = context ? rows.filter(row => row.status === "active" && pluginShortcutMatches(row, context)).map(row => row.binding) : [];
	const payload = JSON.stringify({ type: "actions", actions: context ? actions.map(item => ({ key: item.key, title: item.action.name, disabled: item.busy || pluginActionDisabled(item.action, context) })) : [],
		bindings, exercise: hasMobilePluginExercise(session), exercisePending: Boolean(session.question || session.problem) });
	useEffect(() => {
		if (!snapshot.loading && target) {
			if (snapshot.error) notify({ type: "error", text: snapshot.error });
			else notify(JSON.parse(payload));
		}
	}, [payload, snapshot.error, snapshot.loading, target]);
	useEffect(() => {
		const onNavigate = (event: Event) => {
			const path = (event as CustomEvent<string>).detail;
			const [, plugin, view] = /^\/plugins\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
			if (plugin && view) setExtension({ plugin: decodeURIComponent(plugin), view: decodeURIComponent(view) });
			else notify({ type: "navigate", path });
		};
		window.addEventListener("praxis-plugin-navigation", onNavigate);
		return () => window.removeEventListener("praxis-plugin-navigation", onNavigate);
	}, []);
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") { dispatchPluginActionShortcut(event, manager, controller); return; }
			if (event.defaultPrevented || controller.isEscapeOwned(event)) return;
			if (extension) setExtension(undefined);
			else { setExerciseOpen(false); notify({ type: "close" }); }
		};
		const onCommand = (event: Event) => {
			const command = (event as CustomEvent<Command>).detail;
			if (typeof command.draft === "string") draft.current = command.draft;
			if (command.type === "refresh") { void reload(); return; }
			if (command.type === "exercise") { setExerciseOpen(true); setExerciseError(""); void reload(); return; }
			if (command.type === "exercise-result" && command.request !== undefined) {
				requests.current.get(command.request)?.(command.accepted === true);
				requests.current.delete(command.request);
				setExerciseError(command.error ?? "");
				void reload();
				return;
			}
			if (command.type === "run") {
				const item = actions.find(action => action.key === command.key);
				if (item) void manager?.runAction(item.pluginId, item.action, capture);
				return;
			}
			dispatchMobileKey(command, body.current);
		};
		window.addEventListener("keydown", onKey);
		window.addEventListener("praxis-mobile-command", onCommand);
		return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("praxis-mobile-command", onCommand); };
	}, [actions, context, controller, extension, manager, reload]);
	const plugin = extension && snapshot.plugins.find(item => item.info.id === extension.plugin);
	const view = plugin && plugin.views.find(item => item.id === extension.view);
	return <main ref={body} className="relative flex h-dvh min-h-0 flex-col bg-background text-foreground">
		{!exerciseOpen && <header className="flex min-h-12 items-center gap-2 border-b px-3">
			<PluginSessionTopBarActions readContext={() => actionContext()} captureContext={capture} refreshRef={refreshActions} />
			{extension && <button onClick={() => setExtension(undefined)} className="px-2 py-1">{locale === "en" ? "Back to lesson plugins" : "返回课堂插件"}</button>}
		</header>}
		{!exerciseOpen && plugin && view && <PluginMountPoint pluginId={plugin.info.id} mount={view.mount} label={view.name} />}
		<div className="min-h-0 flex-1 overflow-y-auto" style={{ display: exerciseOpen ? undefined : "none" }}>
			{exerciseError && <p role="alert" className="p-3 text-destructive">{exerciseError}</p>}
			<MobilePluginExercise session={session} send={sendExercise} />
		</div>
		{snapshot.error && <p role="alert" className="p-3 text-destructive">{snapshot.error}</p>}
		<SurfaceRegion target={target} />
		<PluginWidgets />
	</main>;
}
