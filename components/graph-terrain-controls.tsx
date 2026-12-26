"use client";

import { useT } from "@/lib/i18n";
import { useRef, useState } from "react";
import { Grid2X2Icon, Layers3Icon, MountainIcon, SlidersHorizontalIcon } from "lucide-react";
import { usePopoverDismiss } from "./popover-dismiss";
import type { TerrainMemoryBand } from "@/src/core";
import { SourceLearningAction } from "./graph-learning";

export interface TerrainFilters {
	source: string;
	language: string;
	status: string;
}

const buttonClass = "flex h-9 shrink-0 items-center gap-1.5 rounded-xl border bg-card/85 px-2.5 text-xs "
		+ "text-muted-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent max-md:min-h-10 "
		+ "aria-pressed:border-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground "
		+ "focus-visible:outline-2 focus-visible:outline-ring";

export function GraphOverviewToggle({ regions, onRegions, className }: {
	regions: boolean;
	onRegions: () => void;
	className: string;
}) {
	const t = useT();
	const label = t(regions ? "terrain.allNodes" : "terrain.regionOverview");
	return <button type="button" aria-pressed={regions} data-testid="graph-region-toggle"
		onClick={onRegions} title={label} aria-label={label} className={`${buttonClass} ${className}`}>
		<Grid2X2Icon className="size-3.5 shrink-0" aria-hidden="true" />
		<span className="md:hidden">{label}</span>
	</button>;
}

export function GraphTerrainControls({
	terrain, perspective, onTerrain, onPerspective, memoryWeakness, onMemoryWeakness, regions, onRegions, filters, onFilters, sources, languages, count, onConclusionMap,
}: {
	terrain: boolean;
	perspective: boolean;
	onTerrain: (value: boolean) => void;
	memoryWeakness: boolean;
	onMemoryWeakness: (value: boolean) => void;
	regions: boolean;
	onRegions: () => void;
	onPerspective: (value: boolean) => void;
	filters: TerrainFilters;
	onFilters: (filters: TerrainFilters) => void;
	sources: { id: string; label: string; file?: boolean }[];
	languages: string[];
	count: number;
	onConclusionMap?: (id: string) => void;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	usePopoverDismiss(rootRef, open, () => setOpen(false));
	const active = filters.source !== "" || filters.language !== "" || filters.status !== "";
	const selectedFile = sources.find((source) => source.id === filters.source && source.file);
	const states: TerrainMemoryBand[] = ["unpracticed", "stable", "fading", "due", "forgotten"];
	return (
		<div ref={rootRef} className="lh-no-drag relative flex shrink-0 gap-2 max-md:flex-wrap" data-testid="terrain-controls">
			<button type="button" aria-pressed={terrain && !perspective} data-testid="terrain-mode" onClick={() => onTerrain(!terrain)}
				title={t("terrain.terrain")} aria-label={t("terrain.terrain")}
				className={buttonClass}>
				<MountainIcon className="size-3.5 shrink-0" aria-hidden="true" />
				<span className="inline md:hidden xl:inline">{t("terrain.terrain")}</span>
			</button>
			<button type="button" onClick={() => onPerspective(!perspective)} aria-pressed={perspective}
				title={`${t("terrain.perspective")} · ${t("terrain.tiltHint")}`} aria-label={t("terrain.perspective")}
				data-testid="terrain-perspective" className={buttonClass}>
				<Layers3Icon className="size-3.5 shrink-0" aria-hidden="true" />
				<span className="inline md:hidden xl:inline">{t("terrain.perspective")}</span>
			</button>
			{!perspective && <GraphOverviewToggle regions={regions} onRegions={onRegions} className="max-md:min-w-11 max-md:justify-center" />}
			<button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
				aria-label={t("terrain.filters")} title={t("terrain.filters")} data-testid="terrain-filter-toggle"
				className={`relative max-md:hidden ${buttonClass}`}>
				<SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
				<span className="hidden xl:inline">{t("terrain.filters")}</span>
				{active && <span className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" data-testid="terrain-filter-active" />}
			</button>
			<div role="region" aria-label={t("terrain.filters")} data-testid="terrain-filter-panel"
				className={`max-md:w-full max-md:border-y max-md:py-2 md:absolute md:right-0 md:top-11 md:max-h-[65vh] md:w-72 md:max-w-[calc(100vw-1rem)] md:overflow-y-auto md:rounded-xl md:border md:bg-card md:p-3 md:shadow-lg ${open ? "" : "md:hidden"}`}>
			<div className="flex items-center justify-between text-xs">
				<span className="font-medium">{t("terrain.filters")}</span>
				<span className="text-muted-foreground tabular-nums">{t("terrain.visibleCount", { n: count })}</span>
			</div>
			<div className="mt-3 grid gap-3">
				{!perspective && <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm md:min-h-9 md:text-xs">
					{t("terrain.memoryWeakness")}
					<input type="checkbox" role="switch" checked={terrain && memoryWeakness} data-testid="terrain-memory-weakness"
						onChange={(event) => onMemoryWeakness(event.target.checked)} className="size-4 accent-primary" />
				</label>}
				<label className="min-w-0 text-xs text-muted-foreground">
					{t("terrain.source")}
					<select aria-label={t("terrain.source")} value={filters.source} data-testid="terrain-source"
						onChange={(e) => onFilters({ ...filters, source: e.target.value })}
						className="mt-1 block h-9 w-full min-w-0 rounded-md border border-input bg-background px-1 text-xs text-foreground">
						<option value="">{t("terrain.allSources")}</option>
						{sources.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
					</select>
				</label>
				{selectedFile && <div className="flex flex-wrap gap-2">
					<SourceLearningAction key={selectedFile.id} source={{ id: selectedFile.id, name: selectedFile.label }} />
					{onConclusionMap && <button type="button" className="min-h-11 rounded-md border px-2.5 text-xs font-medium hover:bg-accent"
						onClick={() => { setOpen(false); onConclusionMap(selectedFile.id); }}>{t("graph.route.showConclusions")}</button>}
				</div>}
				<label className="min-w-0 text-xs text-muted-foreground">
					{t("terrain.language")}
					<select aria-label={t("terrain.language")} value={filters.language} data-testid="terrain-language"
						onChange={(e) => onFilters({ ...filters, language: e.target.value })}
						className="mt-1 block h-9 w-full min-w-0 rounded-md border border-input bg-background px-1 text-xs text-foreground">
						<option value="">{t("terrain.allLanguages")}</option>
						<option value="language">{t("terrain.languageOnly")}</option>
						<option value="knowledge">{t("terrain.knowledgeOnly")}</option>
						{languages.map((language) => <option key={language} value={language}>{language}</option>)}
					</select>
				</label>
				<label className="min-w-0 text-xs text-muted-foreground">
					{t("terrain.status")}
					<select aria-label={t("terrain.status")} value={filters.status} data-testid="terrain-status"
						onChange={(e) => onFilters({ ...filters, status: e.target.value })}
						className="mt-1 block h-9 w-full min-w-0 rounded-md border border-input bg-background px-1 text-xs text-foreground">
						<option value="">{t("terrain.allStates")}</option>
						{states.map((state) => <option key={state} value={state}>{t(`terrain.${state}`)}</option>)}
					</select>
				</label>
			</div>
			<details className="mt-2 text-xs text-muted-foreground">
				<summary className="w-fit cursor-pointer py-1">{t("terrain.legend")}</summary>
				<p className="mt-1">{t("terrain.elevationHint")}</p>
				<p className="mt-1">{t("terrain.memoryHint")}</p>
				<div className="mt-2 grid grid-cols-2 gap-2" data-testid="terrain-learning-legend">
					{([
						["lit", "bg-primary"],
						["due", "border border-warning bg-primary/45"],
						["seen", "border border-primary/80 bg-primary/25"],
						["frontier", "border border-primary/70"],
						["fog", "scale-75 border border-muted-foreground/30 bg-muted-foreground/20"],
						["struggling", "bg-primary/65 after:absolute after:-right-0.5 after:-top-0.5 after:size-1.5 after:rounded-full after:bg-error"],
						["gold", "scale-75 bg-primary ring-1 ring-warning/65 ring-offset-1 ring-offset-card"],
						["powered", "scale-y-15 bg-primary/75"],
					] as const).map(([key, swatch]) => (
						<span key={key} className="inline-flex items-center gap-1.5">
							<span aria-hidden="true" className={`relative size-3 shrink-0 rounded-full ${swatch}`} />
							{t(`terrain.learn.${key}`)}
						</span>
					))}
				</div>
			</details>
			{perspective && <p className="mt-1 text-xs text-muted-foreground">{t("terrain.tiltHint")}</p>}
			</div>
		</div>
	);
}
