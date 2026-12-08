"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
	ChevronDownIcon,
	ChevronRightIcon,
	CrosshairIcon,
	LayersIcon,
	Loader2Icon,
	PanelLeftCloseIcon,
	PanelLeftOpenIcon,
	SparklesIcon,
	Trash2Icon,
	WaypointsIcon,
	XIcon,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { sourceResponseError } from "@/components/source-directory";
import type {
	GraphAnalogyBridge,
	GraphContinent,
	GraphNode,
	GraphPlate,
	GraphRegionMode,
	GraphRegionsPayload,
} from "@/src/core";

export interface RegionFilterState {
	continentId: string;
	plateId: string;
	sourceId: string;
}

export const EMPTY_REGION_FILTER: RegionFilterState = {
	continentId: "",
	plateId: "",
	sourceId: "",
};

export function GraphRegionSidebar({
	regions,
	analogies,
	regionView,
	onRegionView,
	regionFilter,
	onRegionFilter,
	showAnalogies,
	onShowAnalogies,
	selectedAnalogyId,
	onSelectAnalogy,
	onFocusContinent,
	onFocusPlate,
	onFocusSource,
	onDiscoverAnalogies,
	discoveringAnalogies,
	onRenameRegions,
	renamingRegions,
	nodeNameById,
	onAnalogiesChanged,
}: {
	regions: GraphRegionsPayload;
	analogies: readonly GraphAnalogyBridge[];
	regionView: GraphRegionMode;
	onRegionView: (mode: GraphRegionMode) => void;
	regionFilter: RegionFilterState;
	onRegionFilter: (next: RegionFilterState) => void;
	showAnalogies: boolean;
	onShowAnalogies: (show: boolean) => void;
	selectedAnalogyId: string | null;
	onSelectAnalogy: (bridge: GraphAnalogyBridge) => void;
	onFocusContinent: (continent: GraphContinent) => void;
	onFocusPlate: (plate: GraphPlate) => void;
	onFocusSource: (sourceId: string) => void;
	onDiscoverAnalogies: () => void;
	discoveringAnalogies: boolean;
	onRenameRegions: () => void;
	renamingRegions: boolean;
	nodeNameById: ReadonlyMap<string, string>;
	onAnalogiesChanged: () => void;
}) {
	const { t } = useI18n();
	const [open, setOpen] = useState(true);
	const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
		const init: Record<string, boolean> = {};
		if (regions.continents[0]) init[regions.continents[0].id] = true;
		return init;
	});

	const hasActiveFilter = Boolean(regionFilter.continentId || regionFilter.plateId || regionFilter.sourceId);
	const hasAutoNames = regions.continents.some((c) => c.namedBy === "auto") || regions.plates.some((p) => p.namedBy === "auto");
	const propCount = (members: readonly string[]) => members.filter((id) => !id.startsWith("arg_")).length;

	if (!open) {
		return (
			<div className="lh-no-drag absolute right-3 top-[5.75rem] z-20 hidden md:block">
				<button
					type="button"
					data-testid="graph-region-sidebar-open"
					onClick={() => setOpen(true)}
					className="flex h-9 items-center gap-1.5 rounded-xl border bg-card/90 px-3 text-xs font-medium text-foreground shadow-lg backdrop-blur hover:bg-accent"
				>
					<PanelLeftOpenIcon className="size-3.5 text-primary" />
					<span>{t("terrain.regionsNav")}</span>
					{hasActiveFilter && <span className="size-1.5 rounded-full bg-primary" />}
				</button>
			</div>
		);
	}

	return (
		<aside
			data-testid="graph-region-sidebar"
			aria-label={t("terrain.regionsNav")}
			className="lh-no-drag absolute right-3 top-[5.75rem] z-20 hidden max-h-[calc(100%-19.5rem)] w-64 flex-col overflow-hidden rounded-xl border bg-card/92 text-xs shadow-lg backdrop-blur md:flex"
		>
			<header className="flex items-center justify-between gap-2 border-b px-2.5 py-2">
				<div className="flex items-center gap-1.5 font-semibold text-foreground">
					<LayersIcon className="size-3.5 text-primary" />
					<span>{t("terrain.regionsNav")}</span>
				</div>
				<div className="flex items-center gap-1">
					{hasActiveFilter && (
						<button
							type="button"
							data-testid="region-filter-clear"
							onClick={() => onRegionFilter(EMPTY_REGION_FILTER)}
							className="rounded-md px-1.5 py-0.5 text-[11px] text-primary hover:bg-accent"
						>
							{t("terrain.clearRegionFilter")}
						</button>
					)}
					<button
						type="button"
						aria-label={t("graph.learn.close")}
						onClick={() => setOpen(false)}
						className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
					>
						<PanelLeftCloseIcon className="size-3.5" />
					</button>
				</div>
			</header>

			{/* Layer mode switch: Continents & Plates vs Source view */}
			<div className="border-b px-2 py-1.5">
				<div role="tablist" className="grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-0.5">
					<button
						type="button"
						role="tab"
						aria-selected={regionView === "hierarchy"}
						data-testid="region-view-hierarchy"
						onClick={() => onRegionView("hierarchy")}
						className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
							regionView === "hierarchy" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
						}`}
					>
						{t("terrain.viewHierarchy")}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={regionView === "source"}
						data-testid="region-view-source"
						onClick={() => onRegionView("source")}
						className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
							regionView === "source" ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
						}`}
					>
						{t("terrain.viewSource")}
					</button>
				</div>
			</div>

			{/* Scrollable tree / list */}
			<div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2">
				{regionView === "hierarchy" ? (
					<div className="space-y-1.5">
						{regions.continents.map((cont) => {
							const contPlates = regions.plates.filter((p) => p.continentId === cont.id);
							const isExpanded = expanded[cont.id] ?? contPlates.length <= 3;
							const isSelected = regionFilter.continentId === cont.id && !regionFilter.plateId;
							return (
								<div key={cont.id} className="rounded-lg border border-border/60 bg-background/50">
									<div className="flex items-center gap-1 px-1.5 py-1.5">
										{contPlates.length > 1 ? (
											<button
												type="button"
												aria-expanded={isExpanded}
												onClick={() => setExpanded((cur) => ({ ...cur, [cont.id]: !isExpanded }))}
												className="rounded p-0.5 text-muted-foreground hover:bg-accent"
											>
												{isExpanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />}
											</button>
										) : (
											<span className="w-4 shrink-0" />
										)}
										<span
											aria-hidden="true"
											className="size-2.5 shrink-0 rounded-full"
											style={{ backgroundColor: `hsl(${cont.hue}, 70%, 52%)` }}
										/>
										<button
											type="button"
											data-testid={`region-continent-${cont.id}`}
											onClick={() =>
												onRegionFilter(
													isSelected
														? EMPTY_REGION_FILTER
														: { continentId: cont.id, plateId: "", sourceId: "" },
												)
											}
											className={`min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left font-medium transition-colors ${
												isSelected ? "bg-primary/15 text-primary" : "text-foreground hover:bg-accent"
											}`}
											title={cont.label}
										>
											{cont.label}
										</button>
										<span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
											{propCount(cont.members)}
										</span>
										<button
											type="button"
											title={t("terrain.focusRegion")}
											aria-label={`${t("terrain.focusRegion")} ${cont.label}`}
											onClick={() => onFocusContinent(cont)}
											className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
										>
											<CrosshairIcon className="size-3" />
										</button>
									</div>

									{isExpanded && contPlates.length > 0 && (
										<div className="space-y-0.5 border-t border-border/40 px-1.5 py-1">
											{contPlates.map((plate) => {
												const plateActive = regionFilter.plateId === plate.id;
												return (
													<div key={plate.id} className="flex items-center gap-1 pl-3">
														<span
															aria-hidden="true"
															className="size-2 shrink-0 rounded-full"
															style={{ backgroundColor: `hsl(${plate.hue}, 68%, 54%)` }}
														/>
														<button
															type="button"
															data-testid={`region-plate-${plate.id}`}
															onClick={() =>
																onRegionFilter(
																	plateActive
																		? { continentId: cont.id, plateId: "", sourceId: "" }
																		: { continentId: cont.id, plateId: plate.id, sourceId: "" },
																)
															}
															className={`min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left text-[11px] transition-colors ${
																plateActive
																	? "bg-primary/15 font-medium text-primary"
																	: "text-muted-foreground hover:bg-accent hover:text-foreground"
															}`}
															title={plate.label}
														>
															{plate.label}
														</button>
														<span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
															{propCount(plate.members)}
														</span>
														<button
															type="button"
															title={t("terrain.focusRegion")}
															aria-label={`${t("terrain.focusRegion")} ${plate.label}`}
															onClick={() => onFocusPlate(plate)}
															className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
														>
															<CrosshairIcon className="size-3" />
														</button>
													</div>
												);
											})}
										</div>
									)}
								</div>
							);
						})}
					</div>
				) : (
					<div className="space-y-1">
						{regions.sources.map((src) => {
							const active = regionFilter.sourceId === src.id;
							return (
								<div key={src.id} className="flex items-center gap-1.5 rounded-lg border border-border/50 bg-background/50 px-2 py-1.5">
									<span
										aria-hidden="true"
										className="size-2.5 shrink-0 rounded-full"
										style={{ backgroundColor: `hsl(${src.hue}, 68%, 52%)` }}
									/>
									<button
										type="button"
										data-testid={`region-source-${src.id}`}
										onClick={() =>
											onRegionFilter(active ? EMPTY_REGION_FILTER : { continentId: "", plateId: "", sourceId: src.id })
										}
										className={`min-w-0 flex-1 truncate text-left text-[11px] ${
											active ? "font-semibold text-primary" : "text-foreground hover:underline"
										}`}
										title={src.label}
									>
										{src.label}
									</button>
									<span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
										{propCount(src.members)}
									</span>
									<button
										type="button"
										title={t("terrain.focusRegion")}
										onClick={() => onFocusSource(src.id)}
										className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
									>
										<CrosshairIcon className="size-3" />
									</button>
								</div>
							);
						})}
					</div>
				)}

				{hasAutoNames && (
					<button
						type="button"
						disabled={renamingRegions}
						onClick={onRenameRegions}
						className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-2 py-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
					>
						{renamingRegions ? <Loader2Icon className="size-3 animate-spin" /> : <SparklesIcon className="size-3 text-primary" />}
						<span>{t(renamingRegions ? "terrain.renamingRegions" : "terrain.renameRegions")}</span>
					</button>
				)}

				<div className="border-t border-border/60 pt-2">
					<div className="mb-1.5 flex items-center justify-between gap-1 px-0.5">
						<span className="flex items-center gap-1 text-[11px] font-semibold text-foreground">
							<WaypointsIcon className="size-3 text-amber-500" />
							{t("terrain.analogies")}
							<span className="text-[10px] font-normal text-muted-foreground">({analogies.length})</span>
						</span>
						<label className="flex cursor-pointer items-center gap-1 text-[10px] text-muted-foreground">
							<input
								type="checkbox"
								checked={showAnalogies}
								data-testid="toggle-analogies"
								onChange={(e) => onShowAnalogies(e.target.checked)}
								className="size-3 accent-primary"
							/>
						</label>
					</div>

					<AnalogyBridgeActions nodeNameById={nodeNameById} onChanged={onAnalogiesChanged} bridgeCount={analogies.length} />
					{analogies.length === 0 ? (
						<p className="px-1 py-1 text-[11px] leading-relaxed text-muted-foreground">
							{t("terrain.noAnalogies")}
						</p>
					) : (
						<div className="space-y-1">
							{analogies.map((bridge) => {
								const active = selectedAnalogyId === bridge.id;
								return (
									<button
										key={bridge.id}
										type="button"
										data-testid={`analogy-item-${bridge.id}`}
										onClick={() => onSelectAnalogy(bridge)}
										className={`block w-full rounded-lg border border-dashed px-2 py-1.5 text-left transition-colors ${
											active
												? "border-amber-500/80 bg-amber-500/12 text-foreground"
												: "border-sky-500/45 bg-sky-500/5 text-foreground hover:bg-accent"
										}`}
									>
										{bridge.title && <div className="truncate text-[11px] font-medium">⟡ {bridge.title}</div>}
										<div className="mt-0.5 truncate text-[10px] text-muted-foreground">
											{nodeNameById.get(bridge.from) ?? bridge.from} ↔ {nodeNameById.get(bridge.to) ?? bridge.to}
										</div>
									</button>
								);
							})}
						</div>
					)}

					{regions.continents.length >= 2 && (
						<button
							type="button"
							data-testid="discover-analogies-btn"
							disabled={discoveringAnalogies}
							onClick={onDiscoverAnalogies}
							className="mt-1.5 flex w-full items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2 py-1.5 text-[11px] font-medium text-sky-700 hover:bg-sky-500/15 disabled:opacity-50 dark:text-sky-300"
						>
							{discoveringAnalogies ? <Loader2Icon className="size-3 animate-spin" /> : <SparklesIcon className="size-3" />}
							<span>{t(discoveringAnalogies ? "terrain.discoveringAnalogies" : "terrain.discoverAnalogies")}</span>
						</button>
					)}
				</div>
			</div>
		</aside>
	);
}

function AnalogyBridgeActions({ nodeNameById, onChanged, bridgeCount }: {
	nodeNameById: ReadonlyMap<string, string>;
	onChanged: () => void;
	bridgeCount: number;
}) {
	const { t } = useI18n();
	const [trashOpen, setTrashOpen] = useState(false);
	const [trash, setTrash] = useState<GraphAnalogyBridge[]>();
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [creating, setCreating] = useState(false);
	useEffect(() => {
		if (!trashOpen) return;
		const request = new AbortController();
		void fetch("/api/graph/analogies?view=trash", { signal: request.signal }).then(async (response) => {
			if (!response.ok) throw await sourceResponseError(response);
			const data: { trash: GraphAnalogyBridge[] } = await response.json();
			if (!request.signal.aborted) setTrash(data.trash);
		}).catch((cause: unknown) => {
			if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
		});
		return () => request.abort();
	}, [trashOpen, bridgeCount]);
	async function write(body: Record<string, FormDataEntryValue>) {
		setBusy(true);
		setError(undefined);
		try {
			const response = await fetch("/api/graph/analogies", {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
			});
			if (!response.ok) throw await sourceResponseError(response);
			if (body.action === "restore") setTrash((items) => items?.filter(({ id }) => id !== body.id));
			else setCreating(false);
			onChanged();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	}
	function add(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		void write({ action: "add", ...Object.fromEntries(new FormData(event.currentTarget)) });
	}
	const button = "rounded-md border px-2 py-1 hover:bg-accent";
	return <div className="mb-2 space-y-1.5 text-[11px]">
		<div className="flex flex-wrap gap-1">
			<button type="button" className={button} aria-expanded={creating} onClick={() => setCreating(!creating)}>{t("terrain.analogyAdd")}</button>
			<button type="button" className={button} aria-expanded={trashOpen} onClick={() => { setError(undefined); setTrashOpen(!trashOpen); }}>{t("terrain.analogyTrash")}</button>
		</div>
		{creating && <form onSubmit={add} className="space-y-1.5 rounded-md border p-2">
			{([ ["from", "terrain.analogyFrom"], ["to", "terrain.analogyTo"] ] as const).map(([name, label]) => <label key={name} className="block space-y-0.5">
				<span>{t(label)}</span>
				<select name={name} required defaultValue="" className="lh-field w-full">
					<option value="">{t(label)}</option>
					{[...nodeNameById].map(([id, text]) => <option key={id} value={id}>{text || id}</option>)}
				</select>
			</label>)}
			<label className="block space-y-0.5"><span>{t("terrain.analogyTitle")}</span><input name="title" className="lh-field w-full" /></label>
			<label className="block space-y-0.5"><span>{t("terrain.analogyMapping")}</span><textarea name="mapping" className="lh-field w-full" /></label>
			<label className="block space-y-0.5"><span>{t("terrain.analogyEvidence")}</span><textarea name="evidence" className="lh-field w-full" /></label>
			<button type="submit" disabled={busy} className={button}>{t("terrain.analogySave")}</button>
		</form>}
		{trashOpen && <div className="space-y-1.5 rounded-md border p-2" aria-label={t("terrain.analogyTrash")}>
			{trash?.length === 0 && <p>{t("terrain.analogyTrashEmpty")}</p>}
			{trash?.map(({ id, title, from, to }) => <div key={id} className="flex items-center justify-between gap-1">
				<span className="break-words">{title || `${nodeNameById.get(from) ?? from} ↔ ${nodeNameById.get(to) ?? to}`}</span>
				<button type="button" className={`${button} shrink-0`} disabled={busy} onClick={() => void write({ action: "restore", id })}>{t("terrain.analogyRestore")}</button>
			</div>)}
		</div>}
		{error && <p role="alert" className="whitespace-pre-wrap break-words text-destructive">{error}</p>}
	</div>;
}

export function AnalogyBridgeCard({
	bridge,
	fromNode,
	toNode,
	fromContinent,
	toContinent,
	onJumpNode,
	onDelete,
	onClose,
}: {
	bridge: GraphAnalogyBridge;
	fromNode?: Pick<GraphNode, "id" | "name">;
	toNode?: Pick<GraphNode, "id" | "name">;
	fromContinent?: GraphContinent;
	toContinent?: GraphContinent;
	onJumpNode: (id: string) => void;
	onDelete?: (id: string) => void;
	onClose: () => void;
}) {
	const { t } = useI18n();
	return (
		<section
			data-testid="analogy-bridge-card"
			aria-label={bridge.title || t("terrain.analogies")}
			className="lh-no-drag absolute bottom-24 left-1/2 z-30 max-h-[60%] w-[min(28rem,calc(100%-1.5rem))] -translate-x-1/2 overflow-auto break-words rounded-xl border border-amber-500/50 bg-card/96 p-3.5 text-left shadow-xl backdrop-blur"
		>
			<header className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
						<WaypointsIcon className="size-3.5 shrink-0" />
						<span>{t("terrain.analogyZeroSpring")}</span>
					</div>
					<h3 className="mt-0.5 text-sm font-semibold text-foreground">{bridge.title}</h3>
				</div>
				<button
					type="button"
					aria-label={t("graph.learn.close")}
					onClick={onClose}
					className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-4" />
				</button>
			</header>

			<div className="mt-2.5 grid grid-cols-2 gap-2">
				{[
					{ node: fromNode, id: bridge.from, cont: fromContinent },
					{ node: toNode, id: bridge.to, cont: toContinent },
				].map(({ node, id, cont }) => (
					<button
						key={id}
						type="button"
						onClick={() => onJumpNode(id)}
						className="min-w-0 rounded-lg border bg-background/80 p-2 text-left transition-colors hover:bg-accent"
					>
						{cont && (
							<div className="flex items-center gap-1 text-[10px] text-muted-foreground">
								<span
									className="size-2 shrink-0 rounded-full"
									style={{ backgroundColor: `hsl(${cont.hue}, 70%, 52%)` }}
								/>
								<span className="truncate">{cont.label}</span>
							</div>
						)}
						<div className="mt-0.5 truncate text-xs font-medium text-primary">
							{node?.name ?? id}
						</div>
					</button>
				))}
			</div>

			<div className="mt-3 space-y-2 text-xs">
				{bridge.mapping && <div>
					<div className="text-[11px] font-medium text-muted-foreground">{t("terrain.analogyMapping")}</div>
					<p className="mt-0.5 whitespace-pre-wrap leading-relaxed text-foreground">{bridge.mapping}</p>
				</div>}
				{bridge.evidence && <div>
					<div className="text-[11px] font-medium text-muted-foreground">{t("terrain.analogyEvidence")}</div>
					<p className="mt-0.5 whitespace-pre-wrap leading-relaxed text-muted-foreground">{bridge.evidence}</p>
				</div>}
			</div>

			{onDelete && (
				<div className="mt-3 flex justify-end border-t border-border/50 pt-2">
					<button
						type="button"
						onClick={() => onDelete(bridge.id)}
						className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
					>
						<Trash2Icon className="size-3" />
						<span>{t("terrain.analogyRemove")}</span>
					</button>
				</div>
			)}
		</section>
	);
}
