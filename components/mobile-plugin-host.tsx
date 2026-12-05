"use client";

import { useEffect, useRef, useState } from "react";
import { createPluginSessionActionContext, pluginShortcutMatches, type LhMessage, type LhViewMessage, type PluginSessionViewContext } from "@/src/core";
import { InteractionLayersProvider, useInteractionLayers } from "./interaction-layers";
import { placedPluginActions, pluginActionDisabled, PluginSessionTopBarActions } from "./plugin-chrome";
import { type PluginHost } from "./plugin-manager";
import { dispatchPluginActionShortcut, usePluginShortcutPage, usePluginShortcutRows } from "./plugin-shortcuts";
import { SurfaceRegion, usePageSurfaceBoundary } from "./plugin-surfaces";
import { importPluginModule, PluginMountPoint, PluginWidgets, SessionPluginsProvider, usePlugins } from "./plugins";

type Session = Pick<PluginSessionViewContext, "sessionId" | "title" | "kind" | "phase"> & { messages: LhMessage[]; transcript: LhViewMessage[] };
type Command = { type: "run" | "key" | "close"; key?: string; draft?: string };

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
const host: PluginHost = {
	fetch: (input, init) => fetch(pluginUrl(String(input)), init),
	importModule: path => importPluginModule(pluginUrl(path), `${prefix()}/plugin-loader.js`),
	pathname: () => location.pathname,
	navigate: path => window.dispatchEvent(new CustomEvent("praxis-plugin-navigation", { detail: path })),
	style: (path, onError) => {
		const link = document.createElement("link");
		link.rel = "stylesheet"; link.href = pluginUrl(path); link.onerror = onError;
		document.head.append(link);
		return () => link.remove();
	},
};

export function MobilePluginHost({ session }: { session: Session }) {
	return <InteractionLayersProvider><SessionPluginsProvider host={host}><SessionActions session={session} /></SessionPluginsProvider></InteractionLayersProvider>;
}

function SessionActions({ session }: { session: Session }) {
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
	const [pathname, setPathname] = useState("");
	useEffect(() => { setPathname(location.pathname); }, []);
	const target = usePageSurfaceBoundary({ active: true, viewKey: session.sessionId, bodyRef: body });
	const actionContext = () => target ? createPluginSessionActionContext({ placement: "top-bar", surface: "session", sessionId: session.sessionId, kind: session.kind, surfaceTarget: target },
		() => ({ ...session, status: "ready", reconciliation: "ready", busy: false, compacting: false, contextTokens: null, queuedSteers: [],
			composer: { text: draft.current }, input: { type: "text", sessionId: session.sessionId, sessionKind: session.kind, channels: ["content"], surfaceTarget: target } })) : undefined;
	const context = actionContext();
	const capture = () => { const current = actionContext(); if (current) void current.view; return current; };
	usePluginShortcutPage(pathname, capture);
	const actions = context ? placedPluginActions(snapshot.plugins, context) : [];
	const bindings = context ? rows.filter(row => row.status === "active" && pluginShortcutMatches(row, context)).map(row => row.binding) : [];
	const payload = JSON.stringify({ type: "actions", actions: context ? actions.map(item => ({ key: item.key, title: item.action.name, disabled: item.busy || pluginActionDisabled(item.action, context) })) : [], bindings });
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
			else notify({ type: "close" });
		};
		const onCommand = (event: Event) => {
			const command = (event as CustomEvent<Command>).detail;
			if (typeof command.draft === "string") draft.current = command.draft;
			if (command.type === "run") {
				const item = actions.find(action => action.key === command.key);
				if (item) void manager?.runAction(item.pluginId, item.action, capture);
				return;
			}
			const pieces = command.type === "close" ? ["Escape"] : (command.key ?? "").split("+");
			const key = pieces.at(-1) === "escape" ? "Escape" : pieces.at(-1);
			(document.activeElement ?? body.current)?.dispatchEvent(new KeyboardEvent("keydown", { key,
				ctrlKey: pieces.includes("mod"), shiftKey: pieces.includes("shift"), altKey: pieces.includes("alt"), bubbles: true, cancelable: true }));
		};
		window.addEventListener("keydown", onKey);
		window.addEventListener("praxis-mobile-command", onCommand);
		return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("praxis-mobile-command", onCommand); };
	}, [actions, context, controller, extension, manager]);
	const plugin = extension && snapshot.plugins.find(item => item.info.id === extension.plugin);
	const view = plugin && plugin.views.find(item => item.id === extension.view);
	return <main ref={body} className="relative flex h-dvh min-h-0 flex-col bg-background text-foreground">
		<header className="flex min-h-12 items-center gap-2 border-b px-3">
			<PluginSessionTopBarActions readContext={() => actionContext()} captureContext={capture} refreshRef={refreshActions} />
			{extension && <button onClick={() => setExtension(undefined)} className="px-2 py-1">返回课堂插件</button>}
		</header>
		{plugin && view && <PluginMountPoint pluginId={plugin.info.id} mount={view.mount} label={view.name} />}
		{snapshot.error && <p role="alert" className="p-3 text-destructive">{snapshot.error}</p>}
		<SurfaceRegion target={target} />
		<PluginWidgets />
	</main>;
}
