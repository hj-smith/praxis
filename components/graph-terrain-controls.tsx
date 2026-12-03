"use client";

import { useT } from "@/lib/i18n";
import { useRef, useState } from "react";
import { Layers3Icon, MountainIcon, SlidersHorizontalIcon } from "lucide-react";
import { usePopoverDismiss } from "./popover-dismiss";
import type { NodeTerrainState } from "./graph-canvas";
import { SourceLearningAction } from "./graph-learning";

export interface TerrainFilters {
	source: string;
	language: string;
	status: string;
}

export function GraphTerrainControls({
	terrain, perspective, onTerrain, onPerspective, filters, onFilters, sources, languages, count,
}: {
	terrain: boolean;
	perspective: boolean;
	onTerrain: (value: boolean) => void;
	onPerspective: (value: boolean) => void;
	filters: TerrainFilters;
	onFilters: (filters: TerrainFilters) => void;
	sources: { id: string; label: string; file?: boolean }[];
	languages: string[];
	count: number;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);
	usePopoverDismiss(rootRef, open, () => setOpen(false));
	const active = filters.source !== "" || filters.language !== "" || filters.status !== "";
	const selectedFile = sources.find((source) => source.id === filters.source && source.file);
	const buttonClass = "flex h-9 shrink-0 items-center gap-1.5 rounded-xl border bg-card/85 px-2 text-xs "
		+ "text-muted-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent "
		+ "aria-pressed:border-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground "
		+ "focus-visible:outline-2 focus-visible:outline-ring";
	const states: NodeTerrainState["memory"][] = ["unpracticed", "stable", "fading", "due", "forgotten"];
	return (
		<div ref={rootRef} className="lh-no-drag relative flex shrink-0 gap-1 sm:gap-2" data-testid="terrain-controls">
			<button type="button" aria-pressed={terrain} data-testid="terrain-mode" onClick={() => onTerrain(!terrain)}
				title={t(terrain ? "terrain.terrain" : "terrain.flat")} aria-label={t(terrain ? "terrain.terrain" : "terrain.flat")}
				className={buttonClass}>
				<MountainIcon className="size-3.5" aria-hidden="true" />
				<span className="hidden xl:inline">{t(terrain ? "terrain.terrain" : "terrain.flat")}</span>
			</button>
			<button type="button" onClick={() => onPerspective(!perspective)} aria-pressed={perspective}
				title={`${t("terrain.perspective")} · ${t("terrain.tiltHint")}`} aria-label={t("terrain.perspective")}
				data-testid="terrain-perspective" className={buttonClass}>
				<Layers3Icon className="size-3.5" aria-hidden="true" />
				<span className="hidden xl:inline">{t("terrain.perspective")}</span>
			</button>
			<button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
				aria-label={t("terrain.filters")} title={t("terrain.filters")} data-testid="terrain-filter-toggle"
				className={`relative ${buttonClass}`}>
				<SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />
				<span className="hidden xl:inline">{t("terrain.filters")}</span>
				{active && <span className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" data-testid="terrain-filter-active" />}
			</button>
			{open && <div role="region" aria-label={t("terrain.filters")} data-testid="terrain-filter-panel"
				className="absolute right-0 top-11 max-h-[65vh] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border bg-card p-3 shadow-lg">
			<div className="flex items-center justify-between text-xs">
				<span className="font-medium">{t("terrain.filters")}</span>
				<span className="text-muted-foreground tabular-nums">{t("terrain.visibleCount", { n: count })}</span>
			</div>
			<div className="mt-3 grid gap-3">
				<label className="min-w-0 text-xs text-muted-foreground">
					{t("terrain.source")}
					<select aria-label={t("terrain.source")} value={filters.source} data-testid="terrain-source"
						onChange={(e) => onFilters({ ...filters, source: e.target.value })}
						className="mt-1 block h-9 w-full min-w-0 rounded-md border border-input bg-background px-1 text-xs text-foreground">
						<option value="">{t("terrain.allSources")}</option>
						{sources.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
					</select>
				</label>
				{selectedFile && <SourceLearningAction key={selectedFile.id} source={{ id: selectedFile.id, name: selectedFile.label }} />}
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
				<div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
					{states.map((state) => <span key={state} className="inline-flex items-center gap-1.5">
						<span aria-hidden="true" className={
							state === "forgotten" ? "size-2.5 rotate-45 border-2 border-[#a43c24] dark:border-[#f1a894]"
								: state === "due" ? "size-3 rounded-full border-[3px] border-[#87610b] dark:border-[#ffd966]"
									: state === "unpracticed" ? "size-3 rounded-full border border-dashed border-current"
										: state === "stable" ? "size-2.5 rounded-full bg-[#42692b] dark:bg-[#b4d88e]"
											: "size-2.5 rounded-full bg-[#246d9c] dark:bg-[#8dc7e9]"
						} />{t(`terrain.${state}`)}
					</span>)}
				</div>
			</details>
			{perspective && <p className="mt-1 text-xs text-muted-foreground">{t("terrain.tiltHint")}</p>}
			</div>}
		</div>
	);
}
