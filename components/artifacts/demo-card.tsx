"use client";

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { DownloadIcon, PanelRightIcon, Rows3Icon, SparklesIcon, XIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { Toggle } from "@/components/settings/controls";
import { InvertDiscIcon } from "@/components/artifacts/invert-disc";
import { ChatActionsContext } from "@/components/chat";
import { downloadFile, slugFilename } from "@/components/artifacts/download";
import { DispatchCard } from "@/components/artifacts/dispatch-card";
import { useArtifactInversion } from "@/components/artifacts/visual-card";
import { moveNodePreservingState, useOptionalRightPanel } from "@/components/right-panel-state";
import type { ArtifactPartProps, DemoResult } from "@/src/core";

/**
 * Demo artifact card (W6 + ZX-M60): while the part is input-available, a job
 * activity card; when delivered, defaults to a compact summary card in the
 * transcript so tall interactive demos don't push the conversation away.
 * Clicking opens the demo in an independent tab of the shared right panel
 * (remembered per session), with one-click switching between inline and
 * right-panel while preserving live demo state.
 */

// ─── bridge injection + message handling (pure, testable) ───────────────────

export const DEMO_BRIDGE_SCRIPT = `<script>(function(){
var send=function(m){try{parent.postMessage(m,"*")}catch(e){}};
var post=function(){
var b=document.body;
if(!b){send({type:"demo-resize",height:document.documentElement.scrollHeight});return}
var h=Math.max(b.scrollHeight,b.getBoundingClientRect().height);
var cs=getComputedStyle(b);
h+=(parseFloat(cs.marginTop)||0)+(parseFloat(cs.marginBottom)||0);
send({type:"demo-resize",height:Math.ceil(h)})
};
if(typeof ResizeObserver!=="undefined"){new ResizeObserver(post).observe(document.documentElement)}
window.addEventListener("resize",post);
window.addEventListener("load",post);
window.addEventListener("error",function(e){send({type:"demo-error",message:e.message||String(e)})});
setTimeout(post,50);
setTimeout(post,400);
})();</script>`;

/** Inject the bridge before </body> (or at the end of a body-less document). */
export function buildDemoSrcDoc(html: string): string {
	if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${DEMO_BRIDGE_SCRIPT}</body>`);
	return `${html}${DEMO_BRIDGE_SCRIPT}`;
}

export interface DemoBridgeState {
	height: number | null;
	error: string | null;
}

export const INITIAL_DEMO_BRIDGE_STATE: DemoBridgeState = { height: null, error: null };

const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2400;

/** Pure reducer over incoming postMessage data (contracts.ts DemoBridgeMessage). */
export function reduceDemoBridgeState(state: DemoBridgeState, data: unknown): DemoBridgeState {
	if (typeof data !== "object" || data === null) return state;
	const message = data as { type?: unknown; height?: unknown; message?: unknown };
	if (message.type === "demo-resize") {
		if (typeof message.height !== "number" || !Number.isFinite(message.height) || message.height <= 0) return state;
		const height = Math.min(Math.max(Math.round(message.height), MIN_HEIGHT), MAX_HEIGHT);
		return height === state.height ? state : { ...state, height };
	}
	if (message.type === "demo-error") {
		const text = typeof message.message === "string" && message.message.trim() ? message.message : "unknown error";
		return text === state.error ? state : { ...state, error: text };
	}
	return state;
}

export function demoTabId(title: string, messageId?: string): string {
	return `demo:${messageId || slugFilename(title)}`;
}

// ─── the demo card ──────────────────────────────────────────────────────────

export function DemoCard({ part }: ArtifactPartProps) {
	if (part.state !== "output-available") return null;
	return <DispatchCard toolCallId={part.toolCallId} kind="demo" />;
}

export function DemoOutputCard({
	output,
	messageId,
	initialInverted = false,
	initialDisplay = "compact",
}: {
	output: unknown;
	messageId?: string;
	initialInverted?: boolean;
	initialDisplay?: "compact" | "inline";
}) {
	const t = useT();
	const result = output as DemoResult | undefined;
	if (!result || typeof result.html !== "string" || typeof result.title !== "string") {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				{t("graph.demo.completed.but.the.result.could.not.be.displayed")}
			</div>
		);
	}
	const failed = result.html.length === 0;
	if (failed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="demo-card-failed">
				<div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					{t("graph.interactive.demo")}
					<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">{t("graph.failed")}</span>
				</div>
				<p className="mt-2 text-sm text-muted-foreground">{result.notes ?? t("graph.the.demo.could.not.be.built")}</p>
			</div>
		);
	}
	return (
		<DemoPresentation
			title={result.title}
			html={result.html}
			messageId={messageId}
			initialInverted={initialInverted}
			initialDisplay={initialDisplay}
		/>
	);
}

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const noopSubscribe = () => () => {};

function DemoPresentation({
	title,
	html,
	messageId,
	initialInverted,
	initialDisplay,
}: {
	title: string;
	html: string;
	messageId?: string;
	initialInverted: boolean;
	initialDisplay: "compact" | "inline";
}) {
	const t = useT();
	const rightPanel = useOptionalRightPanel();
	const tabId = useMemo(() => demoTabId(title, messageId), [title, messageId]);
	const [mode, setMode] = useState<"compact" | "panel" | "inline">(initialDisplay);
	const [portalHost, setPortalHost] = useState<HTMLDivElement | null>(null);
	const inlineSlotRef = useRef<HTMLDivElement | null>(null);
	const restoredRef = useRef(false);

	const panelSnapshot = useSyncExternalStore(
		rightPanel ? rightPanel.subscribe : noopSubscribe,
		() => rightPanel?.getSnapshot() ?? null,
		() => null,
	);
	const panelSlot = useSyncExternalStore(
		rightPanel ? rightPanel.subscribeSlots : noopSubscribe,
		() => rightPanel?.getSlot(tabId) ?? null,
		() => null,
	);

	const showInline = useCallback(() => {
		if (rightPanel) rightPanel.closeTab(tabId, { silent: true });
		setMode("inline");
	}, [rightPanel, tabId]);

	const openInRightPanel = useCallback((opts?: { activate?: boolean; show?: boolean }) => {
		if (!rightPanel) {
			setMode("inline");
			return;
		}
		rightPanel.openTab({
			id: tabId,
			kind: "demo",
			title,
			headerAction: {
				label: t("main.demoShowInline"),
				title: t("main.demoShowInline"),
				testId: "demo-show-inline",
				onClick: showInline,
			},
		}, opts);
		setMode("panel");
	}, [rightPanel, tabId, title, t, showInline]);

	const closeInline = useCallback(() => {
		setMode("compact");
	}, []);

	// Keep the headerAction label fresh if locale changes while docked.
	useEffect(() => {
		if (mode !== "panel" || !rightPanel) return;
		rightPanel.updateTab(tabId, {
			title,
			headerAction: {
				label: t("main.demoShowInline"),
				title: t("main.demoShowInline"),
				testId: "demo-show-inline",
				onClick: showInline,
			},
		});
	}, [mode, rightPanel, tabId, title, t, showInline]);

	// Restore previously open demo tabs for this session once hydrated.
	useEffect(() => {
		if (!rightPanel || !panelSnapshot?.hydrated || restoredRef.current) return;
		restoredRef.current = true;
		if (rightPanel.shouldRestoreTab(tabId)) {
			const wasActive = rightPanel.getRestoredActiveTabId() === tabId;
			openInRightPanel({ activate: wasActive, show: false });
		}
	}, [rightPanel, panelSnapshot?.hydrated, tabId, openInRightPanel]);

	// Sync when the user closes this demo tab from the right panel (X or Ctrl+W).
	useEffect(() => {
		if (!rightPanel) return;
		return rightPanel.onTabClosed((closed) => {
			if (closed.id === tabId) setMode("compact");
		});
	}, [rightPanel, tabId]);

	// Create one persistent portal host while live (panel or inline) so switching
	// between panel and inline moves the live DOM node without unmounting React state.
	useIsoLayoutEffect(() => {
		if (mode === "compact") {
			if (portalHost) {
				portalHost.remove();
				setPortalHost(null);
			}
			return;
		}
		if (!portalHost && typeof document !== "undefined") {
			const div = document.createElement("div");
			div.dataset.demoPortalHost = tabId;
			div.className = "flex min-h-0 min-w-0 flex-1 flex-col";
			setPortalHost(div);
		}
	}, [mode, portalHost, tabId]);

	// Attach portalHost into either the right-panel slot or the inline slot.
	useIsoLayoutEffect(() => {
		if (!portalHost) return;
		if (mode === "panel" && panelSlot) {
			moveNodePreservingState(portalHost, panelSlot);
		} else if (mode === "inline" && inlineSlotRef.current) {
			moveNodePreservingState(portalHost, inlineSlotRef.current);
		}
	}, [portalHost, mode, panelSlot]);

	// Clean up portalHost on unmount.
	useEffect(() => {
		return () => {
			portalHost?.remove();
		};
	}, [portalHost]);

	const openInPanelNow = mode === "panel";
	const activeInPanel = openInPanelNow && panelSnapshot?.visible === true && panelSnapshot.activeTabId === tabId;

	return (
		<>
			{mode === "inline" ? (
				<div ref={inlineSlotRef} data-testid="demo-inline-host" className="w-full" />
			) : (
				<div
					data-testid="demo-preview"
					className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card px-4 py-3 text-card-foreground transition-colors ${
						activeInPanel ? "border-primary/50" : "border-border hover:border-muted-foreground/50"
					}`}
				>
					<button
						type="button"
						data-testid="demo-open-panel"
						aria-label={t("main.demoOpenInPanelAria", { title })}
						onClick={() => openInRightPanel({ activate: true, show: true })}
						className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
					>
						<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent text-foreground">
							<SparklesIcon className="size-3.5" aria-hidden="true" />
						</span>
						<span className="min-w-0 flex-1">
							<span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
								{t("graph.interactive.demo2")}
								{openInPanelNow ? ` · ${t("main.demoOpenBadge")}` : ""}
							</span>
							<span className="block truncate text-sm font-medium text-foreground">{title}</span>
						</span>
					</button>
					<div className="flex shrink-0 items-center gap-1.5">
						<button
							type="button"
							data-testid="demo-preview-inline"
							onClick={showInline}
							className="inline-flex items-center gap-1 rounded-md border border-border/80 px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<Rows3Icon className="size-3" aria-hidden="true" />
							{t("main.demoShowInline")}
						</button>
						<button
							type="button"
							data-testid="demo-preview-panel"
							onClick={() => openInRightPanel({ activate: true, show: true })}
							className="inline-flex items-center gap-1 rounded-md border border-border bg-accent/60 px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
						>
							<PanelRightIcon className="size-3" aria-hidden="true" />
							{openInPanelNow ? t("main.demoFocusPanel") : t("main.demoOpenRight")}
						</button>
					</div>
				</div>
			)}

			{portalHost && createPortal(
				<DemoFrame
					title={title}
					html={html}
					messageId={messageId}
					initialInverted={initialInverted}
					docked={mode === "panel"}
					canPin={rightPanel !== null}
					onPinToSide={() => openInRightPanel({ activate: true, show: true })}
					onCollapseInline={closeInline}
				/>,
				portalHost,
			)}
		</>
	);
}

function DemoFrame({
	title,
	html,
	messageId,
	initialInverted = false,
	docked = false,
	canPin = false,
	onPinToSide,
	onCollapseInline,
}: {
	title: string;
	html: string;
	messageId?: string;
	initialInverted?: boolean;
	docked?: boolean;
	canPin?: boolean;
	onPinToSide?: () => void;
	onCollapseInline?: () => void;
}) {
	const t = useT();
	const actions = useContext(ChatActionsContext);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const [state, setState] = useState<DemoBridgeState>(INITIAL_DEMO_BRIDGE_STATE);
	const { inverted, saving, saveError, toggleInverted } = useArtifactInversion(initialInverted, messageId);
	const srcDoc = useMemo(() => buildDemoSrcDoc(html), [html]);

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
			setState((prev) => reduceDemoBridgeState(prev, event.data));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, []);

	const controls = (
		<div className="flex shrink-0 items-center gap-1.5" data-testid="demo-actions">
			{!docked && canPin && onPinToSide && (
				<button
					type="button"
					data-testid="demo-pin-to-side"
					title={t("main.demoPinToSide")}
					onClick={onPinToSide}
					className="inline-flex items-center gap-1 rounded-md border border-border/80 px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<PanelRightIcon className="size-3" aria-hidden="true" />
					{t("main.demoPinToSide")}
				</button>
			)}
			<Toggle
				checked={inverted}
				disabled={saving}
				onChange={toggleInverted}
				label={t("graph.invert.demo.brightness")}
				title={t("graph.invert.colors")}
				discIcon={<InvertDiscIcon className="size-3" />}
			/>
			<button
				type="button"
				aria-label={t("graph.download.demo.as.html")}
				title={t("graph.download.as.html")}
				onClick={() => downloadFile(`${slugFilename(title)}.html`, html, "text/html")}
				data-testid="demo-download"
				className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<DownloadIcon className="size-3.5" />
			</button>
			{!docked && onCollapseInline && (
				<button
					type="button"
					aria-label={t("main.close")}
					title={t("main.close")}
					data-testid="demo-collapse-inline"
					onClick={onCollapseInline}
					className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-3.5" />
				</button>
			)}
		</div>
	);

	return (
		<div
			className={docked
				? "flex min-h-0 flex-1 flex-col bg-background text-card-foreground"
				: "rounded-xl border bg-card p-4 text-card-foreground"}
			data-testid="demo-card"
			data-demo-docked={docked ? "true" : "false"}
		>
			{!docked && (
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-baseline gap-2">
						<span className="shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground">
							{t("graph.interactive.demo2")}
						</span>
						<span className="truncate text-xs font-medium tracking-wide text-foreground">{title}</span>
					</div>
					{controls}
				</div>
			)}
			{state.error && (
				<div className={docked ? "px-3 pt-2" : ""}>
					<DemoErrorChip
						title={title}
						message={state.error}
						onSend={actions ? () => actions.sendText(`The demo "${title}" threw an error: ${state.error}`) : undefined}
					/>
				</div>
			)}
			<iframe
				ref={iframeRef}
				title={title}
				sandbox="allow-scripts"
				srcDoc={srcDoc}
				scrolling={docked ? "auto" : "no"}
				className={docked
					? "min-h-0 w-full flex-1 border-0 bg-white"
					: "mt-2 w-full rounded-lg border bg-white"}
				style={{
					height: docked ? undefined : state.height ?? 360,
					boxSizing: docked ? undefined : "content-box",
					filter: inverted ? "invert(1) hue-rotate(180deg)" : undefined,
				}}
				data-testid="demo-iframe"
			/>
			{docked && (
				<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-1.5">
					<span className="truncate text-xs text-muted-foreground">{title}</span>
					{controls}
				</div>
			)}
			{saveError && (
				<p role="alert" className={docked ? "px-3 pb-2 break-words text-xs text-error" : "mt-1 break-words text-xs text-error"}>
					{t("graph.invert.saveFailed", { reason: saveError })}
				</p>
			)}
		</div>
	);
}

export function DemoErrorChip({
	title,
	message,
	onSend,
}: {
	title: string;
	message: string;
	onSend?: () => void;
}) {
	const t = useT();
	return (
		<div
			className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-error/10 px-3 py-2 text-sm text-error"
			data-testid="demo-error-chip"
		>
			<span className="font-medium">{t("graph.this.demo.threw.an.error")}</span>
			<span className="min-w-0 flex-1 truncate font-mono text-xs" title={message}>
				{message}
			</span>
			{onSend && (
				<button
					type="button"
					onClick={onSend}
					className="rounded-md border border-error/40 px-2 py-1 text-xs font-medium hover:bg-error/15"
					data-testid="demo-error-send"
				>
					{t("graph.send.to.teacher")}
				</button>
			)}
		</div>
	);
}
