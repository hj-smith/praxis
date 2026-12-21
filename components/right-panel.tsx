"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { NotebookPenIcon, PanelRightCloseIcon, PenToolIcon, SparklesIcon, XIcon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { Hint } from "@/components/ui/hint";
import {
	DEFAULT_RIGHT_PANEL_WIDTH,
	MAX_RIGHT_PANEL_WIDTH,
	MIN_RIGHT_PANEL_WIDTH,
	type RightPanelStore,
	type RightPanelTab,
	type RightPanelTabKind,
} from "@/components/right-panel-state";

function tabIcon(kind: RightPanelTabKind) {
	switch (kind) {
		case "notes":
			return <NotebookPenIcon className="size-3.5 shrink-0" aria-hidden="true" />;
		case "demo":
			return <SparklesIcon className="size-3.5 shrink-0" aria-hidden="true" />;
		case "drawing-pad":
			return <PenToolIcon className="size-3.5 shrink-0" aria-hidden="true" />;
	}
}

export function RightPanel({
	store,
	renderNotes,
	onOpenNotes,
}: {
	store: RightPanelStore;
	renderNotes?: () => ReactNode;
	onOpenNotes?: () => void;
}) {
	const t = useT();
	const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
	const regionRef = useRef<HTMLElement | null>(null);
	const [dragging, setDragging] = useState(false);

	useEffect(() => {
		store.setRegionElement(regionRef.current);
		return () => store.setRegionElement(null);
	}, [store]);

	const open = snapshot.visible;
	const activeTab: RightPanelTab | undefined = snapshot.tabs.find(tab => tab.id === snapshot.activeTabId) ?? snapshot.tabs[0];

	const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		event.preventDefault();
		const target = event.currentTarget;
		const startX = event.clientX;
		const startWidth = snapshot.width;
		setDragging(true);
		target.setPointerCapture?.(event.pointerId);

		const onMove = (moveEvent: PointerEvent) => {
			const delta = startX - moveEvent.clientX;
			store.setWidth(startWidth + delta, window.innerWidth);
		};
		const onEnd = () => {
			setDragging(false);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	};

	const panelStyle = {
		"--lh-right-panel-width": `${snapshot.width}px`,
	} as CSSProperties;

	return (
		<aside
			ref={regionRef}
			data-right-panel=""
			data-right-panel-open={open ? "true" : "false"}
			aria-label={t("main.rightPanel")}
			hidden={!open}
			aria-hidden={!open || undefined}
			className="lh-right-panel lh-no-drag relative flex min-h-0 min-w-0 shrink-0 flex-col bg-background"
			style={panelStyle}
		>
			{/* Left-edge drag handle for smooth resizing */}
			<div
				role="separator"
				aria-orientation="vertical"
				aria-label={t("main.rightPanelResize")}
				aria-valuemin={MIN_RIGHT_PANEL_WIDTH}
				aria-valuemax={MAX_RIGHT_PANEL_WIDTH}
				aria-valuenow={snapshot.width}
				data-testid="right-panel-resize"
				onPointerDown={startResize}
				onDoubleClick={() => store.setWidth(DEFAULT_RIGHT_PANEL_WIDTH, window.innerWidth)}
				className="lh-right-panel-resizer absolute inset-y-0 -left-1 z-20 hidden w-2 cursor-col-resize select-none md:block"
			/>

			<div data-right-panel-inner="" className="flex h-full min-h-0 w-full flex-col">
				{/* Header: aligns with the 60px (h-15) TopBar border */}
				<div className="flex h-15 shrink-0 items-center gap-1 border-b border-border px-2">
					<div
						role="tablist"
						aria-label={t("main.rightPanelTabs")}
						className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1"
					>
						{snapshot.tabs.map((tab) => {
							const selected = activeTab?.id === tab.id;
							return (
								<div
									key={tab.id}
									data-testid={`right-panel-tab-${tab.id}`}
									className={`group flex max-w-[13rem] shrink-0 items-center rounded-md border text-xs transition-colors ${
										selected
											? "border-border bg-accent text-foreground"
											: "border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground"
									}`}
								>
									<button
										type="button"
										role="tab"
										aria-selected={selected}
										onClick={() => store.selectTab(tab.id)}
										className="flex min-w-0 items-center gap-1.5 py-1 pl-2 pr-1 text-left font-medium"
									>
										{tabIcon(tab.kind)}
										<span className="truncate">{tab.title}</span>
									</button>
									<button
										type="button"
										aria-label={t("main.rightPanelCloseTab", { title: tab.title })}
										title={t("main.rightPanelCloseTabTitle")}
										data-testid={`right-panel-close-${tab.id}`}
										onClick={(e) => {
											e.stopPropagation();
											store.closeTab(tab.id);
										}}
										className="mr-0.5 flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
									>
										<XIcon className="size-3" aria-hidden="true" />
									</button>
								</div>
							);
						})}
					</div>

					<div className="flex shrink-0 items-center gap-1">
						{activeTab?.headerAction && (
							<button
								type="button"
								data-testid={activeTab.headerAction.testId}
								title={activeTab.headerAction.title ?? activeTab.headerAction.label}
								onClick={activeTab.headerAction.onClick}
								className="rounded-md border border-border/80 px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								{activeTab.headerAction.label}
							</button>
						)}
						<Hint label={t("main.rightPanelHide")} action="toggle-right-panel" side="bottom">
							<button
								type="button"
								data-testid="right-panel-hide"
								aria-label={t("main.rightPanelHide")}
								onClick={() => store.hide()}
								className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<PanelRightCloseIcon className="size-4" aria-hidden="true" />
							</button>
						</Hint>
					</div>
				</div>

				{/* Tab bodies — kept mounted so switching tabs preserves state */}
				<div className={`relative flex min-h-0 flex-1 flex-col overflow-hidden ${dragging ? "pointer-events-none select-none" : ""}`}>
					{snapshot.tabs.length === 0 ? (
						<div data-testid="right-panel-empty" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
							<p className="text-sm font-medium text-foreground">{t("main.rightPanelEmptyTitle")}</p>
							<p className="max-w-xs text-xs text-muted-foreground">{t("main.rightPanelEmptyHint")}</p>
							{onOpenNotes && (
								<button
									type="button"
									data-testid="right-panel-empty-notes"
									onClick={onOpenNotes}
									className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
								>
									<NotebookPenIcon className="size-3.5" aria-hidden="true" />
									{t("main.sessionNotes")}
								</button>
							)}
						</div>
					) : (
						snapshot.tabs.map((tab) => {
							const active = activeTab?.id === tab.id;
							return (
								<RightPanelTabBody
									key={tab.id}
									tab={tab}
									active={active}
									store={store}
									renderNotes={renderNotes}
								/>
							);
						})
					)}
				</div>
			</div>
		</aside>
	);
}

function RightPanelTabBody({
	tab,
	active,
	store,
	renderNotes,
}: {
	tab: RightPanelTab;
	active: boolean;
	store: RightPanelStore;
	renderNotes?: () => ReactNode;
}) {
	const slotRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (tab.kind === "notes") return;
		store.registerSlot(tab.id, slotRef.current);
		return () => store.registerSlot(tab.id, null);
	}, [store, tab.id, tab.kind]);

	return (
		<div
			role="tabpanel"
			data-right-panel-entry={tab.id}
			data-right-panel-kind={tab.kind}
			hidden={!active}
			aria-hidden={!active || undefined}
			className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
		>
			{tab.kind === "notes" ? (
				renderNotes?.()
			) : (
				<div
					ref={slotRef}
					data-right-panel-slot={tab.id}
					className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
				/>
			)}
		</div>
	);
}
