"use client";
import { GraphPathTree, GraphRefactor, GraphViewModes, GraphViewSelect, GraphWalkButton } from "./graph-refactor";
import { AnalogyBridgeCard, EMPTY_REGION_FILTER, GraphRegionSidebar, type RegionFilterState } from "./graph-region-sidebar";
import {
	continentByNodeId,
	plateByNodeId,
	footprintIds,
	graphActivity,
	graphLevels,
	graphModeIds,
	type Footprint,
	type GraphAnalogyBridge,
	type GraphContinent,
	type GraphMode,
	type GraphPlate,
	type GraphRegionMode,
} from "@/src/core";
import { graphChatHref, readGraphReturn } from "@/lib/graph-journey";
import { sourceStudyHref } from "@/src/core/source-study";
import { useI18n, useT, englishT, type T } from "@/lib/i18n";

/**
 * The home knowledge-graph view (W4; vision §1 "Rendering (DECIDED)").
 *
 * ARCHITECTURE (2026-09-13, decided after the research pass —
 * docs/research/graph-rendering.md, Option B): sigma.js is GONE. The
 * renderer shares one camera and frame loop (./graph-canvas.ts) —
 * a DUMB DRAW FUNCTION over plain data with ONE requestAnimationFrame
 * loop and a dirty flag. Everything that made the sigma era fragile is
 * structurally impossible now: hulls cannot lag nodes (one loop, one
 * camera, one frame), settings changes cannot shift anything (the
 * camera lives in the renderer and no rebuild ever happens), and the
 * per-camera-event full-canvas repaints (GPU spikes + coil whine) are
 * gone (at most one draw per frame, and NO frame at all while idle).
 *
 * The opening layout keeps saved positions and places missing points around neighbors.
 * No opening simulation runs on the canvas.
 *
 * The component's job is everything AROUND drawing: fetch + refetch the
 * snapshot, run the layout, resolve theme colors to hex, filter via the
 * search box, own the settings panel / detail card / import button /
 * pipeline chips, and FEED the renderer (data, settings, visibility).
 * The renderer's contract stays presentation-only — which is exactly
 * what the upcoming playground and cluster-first layout work needs: a
 * renderer that draws whatever data it is given, never questioning it.
 *
 * Visual semantics, all preserved verbatim from the sigma era:
 *   - Node titles wrap underneath their nodes. A screen-space label pass
 *     gives selected, search and linked names priority within the zoom gate.
 *   - Hover: a soft glow halo in the node's own color at a constant
 *     radius, opacity cross-faded ~180ms with the name brightening on
 *     the same factor; the whole halo is hit-testable (picking pad).
 *   - Cluster hulls (vision §1): soft layered translucent fills + a
 *     dashed boundary per cluster, stable hue from the cluster id; the
 *     region label at the centroid fades in over the exact zoom span
 *     node labels fade out (THE single zoom control) — and is
 *     toggleable in the settings panel (hulls always draw).
 *   - The persisted labelZoom setting keeps sigma's camera-ratio
 *     convention (1 = fit zoom, SMALLER = zoomed in): labels until
 *     zoom 0.5x means labels appear once zoomed in past 2x fit.
 *   - Click a node to open the learning drawer. Camera moves leave it open.
 *
 * Rendering settings (2026-09-13): the gear in the search panel reveals
 * five sliders (node size, edge width, arrowhead length, label size, the
 * zoom threshold), and the cluster-labels checkbox. (The supports-edge
 * draw toggle + thickness slider died with supports edges themselves —
 * chains-primary, 2026-09-30.) SERVER-persisted
 * (data/render-settings.json via /api/graph/render-settings): loaded
 * once after mount, saved debounced on every user change — one source
 * of truth shared by every browser. The label-zoom slider is log-scaled
 * (its useful band 0.25–0.5 sits mid-slider, not crammed at the left)
 * and displays normalized units where the default 0.5 reads as "1×".
 * Settings apply by just redrawing — no rebuild, no re-layout, and the
 * camera never moves.
 */

import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { GraphFolderFilterControl, useGraphFolderSelection } from "@/components/graph-folder-filter";
import { sourceResponseError, useSourceDirectory } from "@/components/source-directory";
import { graphProbeCandidates, routeSatisfied } from "@/src/core";
import { GraphDiagnostic, GraphLearningDrawer, NodeLearningActions, setGraphNodeKnown, SourceLearningAction } from "@/components/graph-learning";
import { NotesImportControl, NotesImportErrors, NotesImportNotices, useNotesImport } from "@/components/notes-import.tsx";
import { PluginGraphActions } from "@/components/plugin-chrome";
import { SettingsSlider as SettingSlider } from "@/components/settings/controls";
import Link from "next/link";
import { FileTextIcon, ListTreeIcon, Loader2Icon, Maximize2Icon, SearchIcon, SettingsIcon, SlidersHorizontalIcon, WaypointsIcon } from "lucide-react";
import dynamic from "next/dynamic";
import type { GraphHistoryEvent } from "@/src/core";
import { formatChainLine, graphFolderIds, graphFolderVisibleIds, incrementalLayout, propositionSessionHref, type GraphCostSummary, type GraphNode, type GraphSnapshot } from "@/src/core";
import { planCostLabel } from "@/components/usage-format";
import { CLUSTER_LIGHTNESS, GraphCanvasRenderer, summarizeGraphRegions, type GraphOverviewMode, type GraphRenderSettings } from "./graph-canvas.ts";
import { useAppearance } from "@/components/settings/appearance";
import { GraphTimeline } from "./graph-timeline";
import type { SpaceInk, SpaceInput, SpaceShape } from "@/src/core/graph-space-kernel.ts";
import type { SpaceCamera, SpacePaint } from "./graph-space-renderer";
import type { GraphNextStepsReply, GraphNextStepsRequest } from "./graph-terrain.worker.ts";
import { GraphTerrainControls, type TerrainFilters } from "./graph-terrain-controls";
import { NodeEpistemicQuickBar } from "./graph-intel-dock";
import { displayTitle } from "./session-title";
import {
	computeConclusionMap, computeGraphNextSteps, computeGraphRoute, computeElevations, computeNodeLearnStates, filePathLabel, filterGraphAtTime, graphNeighbors, terrainViewEdges,
	liveRetrievability, memoryAtTime, memoryBand, taughtNodeIds, type TerrainGraphSnapshot,
} from "@/src/core";
import type { GraphHistoryView, GraphNodeDetail, GraphOverview } from "@/app/api/graph/contract";
import { usePopoverDismiss } from "@/components/popover-dismiss";
import { INTERACTION_LAYER_Z_BASE } from "@/components/host-dialog";
import { useActivity } from "@/components/activity-dock";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { MenuShell } from "@/components/menu-shell.tsx";
import { useInteractionLayers } from "@/components/interaction-layers";
import { isInteractionScopeEligible } from "@/components/plugin-input-focus";
import { deleteGraphSelection, GraphDeletePicker } from "@/components/delete-node-dialog.tsx";
import { GraphTrashPanel } from "@/components/graph-trash-panel.tsx";
import { ChainTableOverlay } from "@/components/chain-table.tsx";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { Hint } from "@/components/ui/hint";
import {
	ARROW_LENGTH_LADDER,
	CHARGE_RANGE,
	CLUSTER_LABEL_SIZE_LADDER,
	CLUSTER_PULL_RANGE,
	DEPTH_BASE_RADIUS_RANGE,
	DEPTH_SPACING_RANGE,
	DEPTH_STRENGTH_RANGE,
	DEFAULT_RENDER_SETTINGS,
	EDGE_WIDTH_LADDER,
	GRAVITY_RANGE,
	LABEL_SIZE_LADDER,
	LABEL_ZOOM_LADDER,
	LINK_DISTANCE_RANGE,
	LINK_STRENGTH_RANGE,
	NODE_SIZE_LADDER,
	REGION_BITMAP_OPTIONS,
	REGION_BLUR_LADDER,
	fromLadderPosition,
	snapToLadder,
	toLadderPosition,
	REGION_DILATION_LADDER,
	REGION_EDGE_ALPHA_LADDER,
	VELOCITY_DECAY_RANGE,
	fromOffSliderPosition,
	fromSliderPosition,
	labelZoomDisplay,
	sanitizeRenderSettings,
	toOffSliderPosition,
	toSliderPosition,
} from "@/src/core";

const loadGraphPaperSpace = () => import("./graph-paper-space").then((module) => module.GraphPaperSpace);
const GraphPaperSpace = dynamic(() => loadGraphPaperSpace(), {
	ssr: false,
	loading: () => <p role="status" className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-xs text-muted-foreground">正在铺开图谱</p>,
});

function graphAnchorHref(anchor: NonNullable<GraphNodeDetail["sourceAnchors"]>[number], node: string) {
	return "/read?" + new URLSearchParams({ sourceId: anchor.sourceId, page: String(anchor.page), highlight: String(anchor.paragraph),
		offset: String(anchor.offset), length: String(anchor.length), node });
}

/** The uniform node look (no state classes — canvas wants hex, not oklch):
 *  the accent color, until the state model lands. */
const NODE_COLOR_TOKEN = "--primary";

/** Per-device graph camera persistence (zoom+pan view state). v1 in the
 *  key: the stored shape is the renderer's d3 transform {k, x, y}. */
const CAMERA_STORAGE_KEY = "lh.graph.camera.v1";

// ---- Render settings (the settings-panel controls) ------------------------
//
// The shape, defaults, sanitizer, and slider mappings live in
// src/core/render-settings.ts (shared with the server store + tests).

type RenderSettings = GraphRenderSettings;

/** In-place sessions patch for a live rename (rename-shuffle fix,
 *  2026-09-23). The OLD path built a fresh snapshot object, which
 *  flowed through the [snapshot]-keyed setData effect → geometry
 *  rebuild → last-fetched ledger became authoritative + pending drag
 *  commit cancelled → the graph visibly rewound whenever display had
 *  drifted. This seam NEVER changes object identity: same snapshot
 *  reference, same clusters array — so the data feed cannot re-fire.
 *  The display refresh rides a separate tick state, and the cluster
 *  label itself goes through the renderer's label-only channel
 *  (setClusterLabels). Exported for tests; pure display state only —
 *  the server derives the same join on its next read. */
export function renameSessionsPatch(snapshot: Pick<GraphSnapshot, "sessions">, id: string, title: string): void {
	snapshot.sessions[id] = title;
}

// ---- Color helpers (canvas wants hex, not oklch) ---------------------------

/** Resolve a CSS variable (oklch in this app) to #rrggbb via the canvas. */
function cssColorToHex(css: string): string {
	const canvas = document.createElement("canvas");
	canvas.width = 1;
	canvas.height = 1;
	const ctx = canvas.getContext("2d");
	if (!ctx) return "#888888";
	ctx.fillStyle = css;
	ctx.fillRect(0, 0, 1, 1);
	const { data } = ctx.getImageData(0, 0, 1, 1);
	return `#${[data[0]!, data[1]!, data[2]!]
		.map((v) => v.toString(16).padStart(2, "0"))
		.join("")}`;
}

function tokenHex(cssVar: string): string {
	const value = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim();
	return value ? cssColorToHex(value) : "#888888";
}

// ---- Component ------------------------------------------------------------

interface Selection {
	node: GraphNode;
	/** The sources that touched this node: chat ids (deep-linkable sessions)
	 *  and notes-source ids ("src_…" — imported files, static entries). */
	sourceIds: string[];

}

function unpackGraphNode({ id, name, createdAt, sourceIds }: GraphOverview["nodes"][number]): GraphNode {
	return { id, name, createdAt, statement: "", aliases: [], provenance: sourceIds.map((chatId) => ({ chatId, messageId: "" })) };
}

function unpackGraphOverview({ nodes: outlines, terrainSessions, chains, edges, logicalEdges, impLinks, clusters, regions, analogies, sessions, fileSources, positions }: GraphOverview): TerrainGraphSnapshot {
	const nodes = outlines.map(unpackGraphNode);
	const junctionIds = new Set(impLinks.map(({ id }) => id));
	const nodeSessions: GraphSnapshot["nodeSessions"] = {};
	for (const { id, sourceIds } of outlines) {
		const available = sourceIds.filter((source) => Object.hasOwn(sessions, source) || Object.hasOwn(fileSources, source));
		if (available.length > 0) nodeSessions[id] = available;
	}
	return { nodes, propositions: nodes.filter(({ id }) => !junctionIds.has(id)), chains, edges, logicalEdges, impLinks, clusters, regions, analogies, sessions, fileSources, positions, nodeSessions,
		terrain: { events: [], sessions: terrainSessions } };
}

async function requestGraphData<T>(url: string, signal: AbortSignal): Promise<T> {
	const response = await fetch(url, { signal, cache: "no-store", headers: { Accept: "application/json" } });
	const data = await response.json();
	if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
	return data as T;
}

/** One labeled range row for the rendering-settings panel. */
/** Compact size display for the log sliders: "2", "1.6", "0.75". */
function sizeDisplay(v: number): string {
	return `${v >= 1 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100}`;
}

/** Compact token display: 45231 → "45.2k"; absent → "—". */
function fmtTokens(n: number | undefined): string {
	if (n === undefined) return "—";
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
	return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Relative time for run rows: "now", "12m", "3h", "2d". */
function timeAgo(startedAt: number, t: T = englishT): string {
	const mins = Math.round((Date.now() - startedAt) / 60_000);
	if (mins < 1) return t("graph.now");
	if (mins < 60) return t("graph.minutes", { n: mins });
	const hours = Math.round(mins / 60);
	if (hours < 24) return t("graph.hours", { n: hours });
	return t("graph.days", { n: Math.round(hours / 24) });
}

/** Run/stage cost at 3 decimals (pipeline pennies are real money at this
 *  scale); headline totals use 2. Null (unpriced model) renders "—". */
function fmtRunCost(dollars: number | null, providers: readonly string[] = []): string {
	return planCostLabel(dollars, providers, (value) => `$${value.toFixed(3)}`);
}
function graphProviders(value: { subscriptionRuns?: number; subscriptionProviders?: string[] }): string[] {
	return value.subscriptionProviders ?? ((value.subscriptionRuns ?? 0) > 0 ? ["ChatGPT"] : []);
}
function graphUsageLabel(costs: Pick<GraphCostSummary, "stages">): string {
	const stages = [costs.stages.extraction, costs.stages.audit];
	const providers = [...new Set(stages.flatMap(graphProviders))];
	const priced = stages.some((stage) => stage.runs - stage.unpricedRuns - (stage.subscriptionRuns ?? 0) > 0);
	const dollars = displayCostTotals(costs).totalDollars;
	return planCostLabel(priced ? dollars : null, providers, (value) => `$${value.toFixed(2)}`);
}

/**
 * The cost figures the UI DISPLAYS (owner refinement round, 2026-09-24):
 * extraction + audit only. Cluster naming is dead — labels are session
 * titles / file names — so the core's naming fold (and its historical
 * spend) is deliberately not shown anywhere: the pill and the panel must
 * agree, and both read THIS, never GraphCostSummary.totalDollars.
 * (The core fold's naming stage was then culled outright — 2026-09-24 —
 * so the recent-runs list carries extraction runs only.)
 */
export function displayCostTotals(costs: Pick<GraphCostSummary, "stages">): {
	totalDollars: number;
	unpricedRuns: number;
} {
	// The two live stages (the spine came and went on one day,
	// 2026-09-30 — digest-aware extraction replaced it).
	return {
		totalDollars: costs.stages.extraction.dollars + costs.stages.audit.dollars,
		unpricedRuns: costs.stages.extraction.unpricedRuns + costs.stages.audit.unpricedRuns,
	};
}

/**
 * The graph-pipeline cost control (2026-09-20 placement wave): a bare
 * cumulative-dollars number — no pill chrome (owner: "just a number"),
 * hover-highlighted, click toggles the breakdown panel. Same dismiss
 * pattern as the settings gear: outside click or Escape closes. The
 * panel is viewport-capped + scrollable like the coverage dropdown.
 */
/** Exported for the chains home (graph rendering off, owner
 * 2026-10-06): the same bare cumulative-dollars pill + panel. */
export function GraphCostControl({ costs }: { costs: GraphCostSummary }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	// Click anywhere outside (or Escape) closes the panel — the root
	// wraps button + panel, so the toggle itself keeps working.
	const rootRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const popupLayer = usePopoverDismiss(rootRef, open, () => setOpen(false), { layerRootRef: panelRef });
	return (
		<div ref={rootRef} className="relative">
			<Hint
				// Trimmed (owner, subtlety round 2026-09-25).
				label={t("graph.graph.costs.click.for.details")}
				side="bottom"
			>
				<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
				className={`rounded-lg px-2 py-1 text-xs tabular-nums transition-colors hover:bg-accent ${
					open ? "text-foreground" : "text-muted-foreground hover:text-foreground"
				}`}
			>
				{graphUsageLabel(costs)}
			</button>
			</Hint>
			{open && (
				<div ref={panelRef} style={{ zIndex: INTERACTION_LAYER_Z_BASE + popupLayer.order }} className="absolute right-0 top-full mt-2 max-h-[60vh] overflow-y-auto">
					<GraphCostPanel costs={costs} />
				</div>
			)}
		</div>
	);
}

/**
 * The cost control's expanded panel: stage totals (extraction / audit —
 * dollars headline, tokens secondary) + the recent-runs list.
 * Presentational: the fold happens server-side (core/cost-summary.ts);
 * dollars are inferred read-time, never stored. Cluster naming is GONE
 * from the panel (owner refinement round, 2026-09-24): labels are session
 * titles / file names now, the namer is dead, and its historical spend is
 * not tracked anymore — the headline sums the displayed stages only and
 * naming-kind runs never reach the list.
 */
function GraphCostPanel({ costs }: { costs: GraphCostSummary }) {
	const t = useT();
	const stageRows: [string, GraphCostSummary["stages"]["extraction"]][] = [
		[t("graph.extraction"), costs.stages.extraction],
		[t("graph.audit"), costs.stages.audit],
	];
	// The displayed figures come from displayCostTotals (naming excluded —
	// the pill and this panel must agree).
	const { unpricedRuns } = displayCostTotals(costs);
	return (
		<div className="w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border bg-card/95 p-3 text-xs shadow-lg backdrop-blur">
			<div className="mb-2 flex items-baseline justify-between">
				<span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
					{t("graph.graph.pipeline.costs")}
				</span>
				<span className="text-foreground tabular-nums">
					{graphUsageLabel(costs)}
					{unpricedRuns > 0 && (
						<span className="text-muted-foreground"> · {unpricedRuns} {t("graph.unpriced")}</span>
					)}
				</span>
			</div>
			<div className="flex flex-col gap-1">
				{stageRows.map(([label, stage]) => (
					<div key={label} className="flex items-baseline justify-between gap-2 text-[11px]">
						<span className="shrink-0 text-muted-foreground">{label}</span>
						<span className="min-w-0 text-right tabular-nums">
							{fmtRunCost(stage.runs - stage.unpricedRuns - (stage.subscriptionRuns ?? 0) <= 0 ? null : stage.dollars, graphProviders(stage))}
							{stage.unpricedRuns > 0 && (stage.runs - stage.unpricedRuns - (stage.subscriptionRuns ?? 0) > 0 || (stage.subscriptionRuns ?? 0) > 0) && (
								<span className="text-muted-foreground"> +{stage.unpricedRuns} {t("graph.unpriced")}</span>
							)}
							<span className="text-muted-foreground">
								{" "}
								· {fmtTokens(stage.tokens.inputTokens)} {t("graph.in")} {fmtTokens(stage.tokens.outputTokens)} {t("graph.out")}
							</span>
						</span>
					</div>
				))}
			</div>
			<div className="mt-2 flex flex-col gap-0.5 border-t pt-2">
				{costs.runs.map((run) => (
						<div key={run.startedAt} className="flex items-baseline justify-between gap-2 text-[11px]">
							<span className="min-w-0 flex-1 truncate text-muted-foreground">
								<span className="text-foreground/70">{timeAgo(run.startedAt, t)}</span>{" "}
								{run.title}
								{run.merged && (
									<span className="text-muted-foreground">
										{" "}
										+{t("graph.count.nodes", { n: run.merged.nodes })}
									</span>
								)}
							</span>
							<span className="shrink-0 tabular-nums">{fmtRunCost(run.dollars, graphProviders(run))}{run.dollars === null && run.subscriptionRuns === 1 ? ` ${t("graph.1.unpriced")}` : ""}</span>
						</div>
					))}
			</div>
		</div>
	);
}

/**
 * The rendering-settings gear + its collapsible panel (owner, graph-view
 * round 2): its own container at the top right, separate from the search
 * box and the import button — clicking the gear expands/collapses the
 * panel, which drops below the button, right-aligned with it.
 */
function GraphSettingsControl({
	settings,
	changeSettings,
}: {
	settings: GraphRenderSettings;
	changeSettings: (update: (cur: RenderSettings) => RenderSettings) => void;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	// Click anywhere outside (or Escape) closes the panel (2026-09-17) —
	// the root wraps button + panel, so the toggle itself keeps working.
	const rootRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const popupLayer = usePopoverDismiss(rootRef, open, () => setOpen(false), { layerRootRef: panelRef });
	const regionTuning = settings.regions;
	const physicsTuning = settings.physics;
	return (
		<div ref={rootRef} className="relative">
			<Hint
				// User language (tooltip wave) — "rendering" is internal.
				label={t("graph.graph.display.settings")}
				side="bottom"
			>
				<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((o) => !o)}
				className={`flex size-9 items-center justify-center rounded-xl border bg-card/85 shadow-lg backdrop-blur transition-colors hover:bg-accent ${
					open ? "text-foreground" : "text-muted-foreground hover:text-foreground"
				}`}
			>
				<SettingsIcon className="size-4" />
			</button>
			</Hint>
			{open && (
				// Viewport-capped + internally scrollable — the coverage
				// dropdown's exact pattern (owner, 2026-09-17): max-h keeps a
				// floor of free space above the window bottom at any height,
				// and the overflow-y-auto column (which also zeroes the flex
				// item's min-height) scrolls instead of stretching the page.
				// w-72 + inner pr (owner, 2026-09-20): the scrollbar used to
				// press against the content — the panel widens so the scroll
				// gutter gets real air. Spacing concentric: content -> 10px
				// (pr-2.5) -> scrollbar -> 10px (p-2.5) -> panel edge. The
				// scrollbar itself does NOT move: it stays pinned at the same
				// distance from the panel's right border.
				<div ref={panelRef} style={{ zIndex: INTERACTION_LAYER_Z_BASE + popupLayer.order }} className="lh-graph-tool-detail absolute right-0 top-full mt-2 flex max-h-[60vh] w-72 flex-col rounded-xl border bg-card/85 p-2.5 shadow-lg backdrop-blur">
					<div className="flex flex-col gap-2 overflow-y-auto pr-2.5">
							{/* Size/zoom/region sliders: LADDER-mapped 0-100, step 10 (11
							    stops, every DEFAULT dead-center at 50, every value a nice
							    number — src/core/render-settings.ts). Physics keeps the
							    fine-grained log sliders (step 5). */}
							<SettingSlider
								label={t("graph.node.size")}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(settings.nodeSize, NODE_SIZE_LADDER)}
								display={sizeDisplay(settings.nodeSize)}
								onChange={(p) =>
									changeSettings((cur) => ({ ...cur, nodeSize: fromLadderPosition(p, NODE_SIZE_LADDER) }))}
							/>
							<SettingSlider
								label={t("graph.edge.width")}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(settings.edgeWidth, EDGE_WIDTH_LADDER)}
								display={sizeDisplay(settings.edgeWidth)}
								onChange={(p) =>
									changeSettings((cur) => ({ ...cur, edgeWidth: fromLadderPosition(p, EDGE_WIDTH_LADDER) }))}
							/>
							<SettingSlider
								label={t("graph.arrowhead.size")}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(settings.arrowLength, ARROW_LENGTH_LADDER)}
								display={sizeDisplay(settings.arrowLength)}
								onChange={(p) =>
									changeSettings((cur) => ({ ...cur, arrowLength: fromLadderPosition(p, ARROW_LENGTH_LADDER) }))}
							/>
							<SettingSlider
								label={t("graph.label.size")}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(settings.labelSize, LABEL_SIZE_LADDER)}
								display={sizeDisplay(settings.labelSize)}
								onChange={(p) =>
									changeSettings((cur) => ({ ...cur, labelSize: fromLadderPosition(p, LABEL_SIZE_LADDER) }))}
							/>
							{/* Display is absolute (ratio / 0.5): "1×" is the default, dead-center (owner, 2026-10-07). */}
							<SettingSlider
								label={t("graph.labels.until.zoom")}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(settings.labelZoom, LABEL_ZOOM_LADDER)}
								display={labelZoomDisplay(settings.labelZoom)}
								onChange={(p) =>
									changeSettings((cur) => ({ ...cur, labelZoom: fromLadderPosition(p, LABEL_ZOOM_LADDER) }))}
							/>
							{/* Regions: the blurred cluster tints. Sliders + a fixed-set
						    dropdown for the bitmap resolution (it's a discrete
						    choice, not a free number). Server-persisted like the
						    sizes; every range end was sweep-validated on the real
						    graph. The enable switch is a COMPUTE switch: off skips
						    the whole build (splat/blur/readback/blit), not just
						    the paint. */}
						<div className="mt-1.5 flex flex-col gap-1.5 border-t pt-1.5">
							<span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
								{t("graph.regions")}
							</span>
							<label className="flex cursor-pointer items-center justify-between text-[11px] text-muted-foreground">
								<span>{t("graph.background.colors")}</span>
								<input
									type="checkbox"
									checked={settings.regions.enabled}
									onChange={(e) =>
										changeSettings((cur) => ({
											...cur,
											regions: { ...cur.regions, enabled: e.target.checked },
										}))}
										className="accent-primary"
								/>
							</label>
							<SettingSlider
								label={t("graph.dilation")}
								disabled={!regionTuning.enabled}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(regionTuning.dilation, REGION_DILATION_LADDER)}
								display={sizeDisplay(regionTuning.dilation)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										regions: { ...cur.regions, dilation: fromLadderPosition(p, REGION_DILATION_LADDER) },
									}))}
							/>
							<SettingSlider
								label={t("graph.blur")}
								disabled={!regionTuning.enabled}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(regionTuning.blur, REGION_BLUR_LADDER)}
								display={sizeDisplay(regionTuning.blur)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										regions: { ...cur.regions, blur: fromLadderPosition(p, REGION_BLUR_LADDER) },
									}))
								}
							/>
							<SettingSlider
								label={t("graph.edge.alpha")}
								disabled={!regionTuning.enabled}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(regionTuning.edgeAlpha, REGION_EDGE_ALPHA_LADDER)}
								display={sizeDisplay(regionTuning.edgeAlpha)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										regions: { ...cur.regions, edgeAlpha: fromLadderPosition(p, REGION_EDGE_ALPHA_LADDER) },
									}))}
							/>
							<label
								className={`flex items-center justify-between gap-2 text-[11px] text-muted-foreground${!regionTuning.enabled ? " opacity-40" : ""}`}
							>
								<span>{t("graph.bitmap.resolution")}</span>
								<select
									disabled={!regionTuning.enabled}
									className="rounded-md border bg-background px-1.5 py-0.5 text-xs tabular-nums text-foreground"
									value={regionTuning.bitmap}
									onChange={(e) =>
										changeSettings((cur) => ({
											...cur,
											regions: { ...cur.regions, bitmap: Number(e.target.value) },
										}))
									}
								>
									{REGION_BITMAP_OPTIONS.map((o) => (
										<option key={o} value={o}>
											{o}
										</option>
									))}
								</select>
							</label>
							{/* Cluster labels moved here 2026-09-16 (user: cluster
							    stuff lives in the regions section). Decoupled from
							    the Background colors switch above — labels follow
							    their own clusterLabels toggle. Size is screen px
							    (constant at any zoom, unlike node labels). */}
							<label className="flex cursor-pointer items-center justify-between text-[11px] text-muted-foreground">
								<span>{t("graph.cluster.labels")}</span>
								<input
									type="checkbox"
									checked={settings.clusterLabels}
									onChange={(e) => changeSettings((cur) => ({ ...cur, clusterLabels: e.target.checked }))}
									className="accent-primary"
								/>
							</label>
							<SettingSlider
								label={t("graph.cluster.label.size")}
								disabled={!settings.clusterLabels}
								min={0}
								max={100}
								step={10}
								value={toLadderPosition(settings.clusterLabelSize, CLUSTER_LABEL_SIZE_LADDER)}
								display={sizeDisplay(settings.clusterLabelSize)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										clusterLabelSize: fromLadderPosition(p, CLUSTER_LABEL_SIZE_LADDER),
									}))}
							/>
						</div>
						{/* Physics: the live sim's forces. Every value feeds the SAME
						    engine the server settle runs (createGraphSimulation);
						    changing one rebuilds the sim from the current positions —
						    drag mid-settle re-anneals, pins survive. Sliders over
						    sweep-validated ranges (src/core/render-settings.ts):
						    range ends and all four corners settle cleanly — no NaN,
						    no explosion, no non-settle. Repulsion is displayed as
						    the negative it is; cluster pull's far left = off.
						    Order (user 2026-09-17): general forces first; depth
						    anchor + its gray-out-able controls last. */}
						<div className="mt-1.5 flex flex-col gap-1.5 border-t pt-1.5">
							<span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
								{t("graph.physics")}
							</span>
							<SettingSlider
								label={t("graph.node.repulsion")}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(-physicsTuning.chargeStrength, -CHARGE_RANGE.max, -CHARGE_RANGE.min)}
								display={`-${Math.round(-physicsTuning.chargeStrength)}`}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, chargeStrength: -fromSliderPosition(p, -CHARGE_RANGE.max, -CHARGE_RANGE.min) },
									}))}
							/>
							<SettingSlider
								label={t("graph.edge.attraction")}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.linkStrength, LINK_STRENGTH_RANGE.min, LINK_STRENGTH_RANGE.max)}
								display={sizeDisplay(physicsTuning.linkStrength)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, linkStrength: fromSliderPosition(p, LINK_STRENGTH_RANGE.min, LINK_STRENGTH_RANGE.max) },
									}))}
							/>
							<SettingSlider
								label={t("graph.edge.length")}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.linkDistance, LINK_DISTANCE_RANGE.min, LINK_DISTANCE_RANGE.max)}
								display={sizeDisplay(physicsTuning.linkDistance)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, linkDistance: fromSliderPosition(p, LINK_DISTANCE_RANGE.min, LINK_DISTANCE_RANGE.max) },
									}))}
							/>
							<SettingSlider
								label={t("graph.central.pull")}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.gravity, GRAVITY_RANGE.min, GRAVITY_RANGE.max)}
								display={sizeDisplay(physicsTuning.gravity)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, gravity: fromSliderPosition(p, GRAVITY_RANGE.min, GRAVITY_RANGE.max) },
									}))}
							/>
							<SettingSlider
								label={t("graph.cluster.pull")}
								min={0}
								max={100}
								step={5}
								value={toOffSliderPosition(physicsTuning.clusterPull, CLUSTER_PULL_RANGE.min, CLUSTER_PULL_RANGE.max)}
								display={physicsTuning.clusterPull <= 0 ? "off" : sizeDisplay(physicsTuning.clusterPull)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, clusterPull: fromOffSliderPosition(p, CLUSTER_PULL_RANGE.min, CLUSTER_PULL_RANGE.max) },
									}))}
							/>
							<SettingSlider
								label={t("graph.friction")}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.velocityDecay, VELOCITY_DECAY_RANGE.min, VELOCITY_DECAY_RANGE.max)}
								display={sizeDisplay(physicsTuning.velocityDecay)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, velocityDecay: fromSliderPosition(p, VELOCITY_DECAY_RANGE.min, VELOCITY_DECAY_RANGE.max) },
									}))}
							/>
							{/* Depth anchor LAST (user 2026-09-17): general
							    forces first, then the mode + its conditional
							    controls at the very bottom — the grayed group reads
							    as a self-contained sub-section. */}
							<label className="flex items-center justify-between gap-2 text-xs">
								{t("graph.depth.anchor")}
								<select
									className="rounded border bg-background px-1 py-0.5 text-xs"
									value={physicsTuning.depthMode}
									onChange={(e) =>
										changeSettings((cur) => ({
											...cur,
											physics: { ...cur.physics, depthMode: e.target.value as GraphRenderSettings["physics"]["depthMode"] },
										}))
									}
								>
									<option value="off">{t("graph.off")}</option>
									<option value="vertical">{t("graph.vertical.up")}</option>
									<option value="radial">{t("graph.radial.outward")}</option>
								</select>
							</label>
							<SettingSlider
								label={t("graph.depth.strength")}
								disabled={physicsTuning.depthMode === "off"}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.depthStrength, DEPTH_STRENGTH_RANGE.min, DEPTH_STRENGTH_RANGE.max)}
								display={sizeDisplay(physicsTuning.depthStrength)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, depthStrength: fromSliderPosition(p, DEPTH_STRENGTH_RANGE.min, DEPTH_STRENGTH_RANGE.max) },
									}))}
							/>
							<SettingSlider
								label={t("graph.depth.spacing")}
								disabled={physicsTuning.depthMode === "off"}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.depthSpacing, DEPTH_SPACING_RANGE.min, DEPTH_SPACING_RANGE.max)}
								display={sizeDisplay(physicsTuning.depthSpacing)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, depthSpacing: fromSliderPosition(p, DEPTH_SPACING_RANGE.min, DEPTH_SPACING_RANGE.max) },
									}))}
							/>
							<SettingSlider
								label={t("graph.base.ring.radius")}
								disabled={physicsTuning.depthMode !== "radial"}
								min={0}
								max={100}
								step={5}
								value={toSliderPosition(physicsTuning.depthBaseRadius, DEPTH_BASE_RADIUS_RANGE.min, DEPTH_BASE_RADIUS_RANGE.max)}
								display={sizeDisplay(physicsTuning.depthBaseRadius)}
								onChange={(p) =>
									changeSettings((cur) => ({
										...cur,
										physics: { ...cur.physics, depthBaseRadius: fromSliderPosition(p, DEPTH_BASE_RADIUS_RANGE.min, DEPTH_BASE_RADIUS_RANGE.max) },
									}))}
							/>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}

/** The top-chrome actions row's body (empty-graph chrome wave, owner
 *  2026-09-25): Import Notes renders ALWAYS (graph enabled) — it's the
 *  one action that works on an empty graph, the entry point itself;
 *  search + settings render only when the snapshot has nodes (dead
 *  controls are lies — the honesty principle). The two gated controls
 *  fade in on their mount (graph-chrome-fade-in, globals.css — the
 *  appear-once transition as the first nodes land). Exported pure for
 *  the empty/populated SSR pins (the DeleteNodeBody pattern). */
export function GraphChromeRow({
	isEmpty,
	query,
	onQuery,
	noMatch,
	importing,
	searchInputRef,
	onImportFiles,
	settings,
	changeSettings,
	onOpenChains,
	terrainControls,
	onSearch,
	searchChoices,
}: {
	isEmpty: boolean;
	query: string;
	onQuery: (v: string) => void;
	/** The search panel's "No matching nodes." note (computed by the
	 *  wrapper — it owns visibleIds + the snapshot). */
	noMatch: boolean;
	importing: boolean;
	searchInputRef: React.RefObject<HTMLInputElement | null>;
	onImportFiles: (files: FileList | null) => void;
	settings: GraphRenderSettings;
	changeSettings: (update: (cur: RenderSettings) => RenderSettings) => void;
	/** Opens the chain table overlay (the chains-overlay plan,
	 *  2026-09-29). */
	onOpenChains: () => void;
	terrainControls?: React.ReactNode;
	onSearch?: (index?: number) => void;
	searchChoices?: readonly { id: string; name: string; select: () => void }[];
}) {
	const t = useT();
	const [activeChoice, setActiveChoice] = useState(0);
	const choiceCount = searchChoices?.length ?? 0;
	useEffect(() => { setActiveChoice(0); }, [query, choiceCount]);
	const boundedChoice = choiceCount ? Math.min(activeChoice, choiceCount - 1) : 0;
	return (
		<>
			{!isEmpty && (
				<div className="graph-chrome-fade-in relative hidden w-56 shrink rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg backdrop-blur md:block">
					<Hint
						// ⌘F focuses node search (surface-scoped registry action).
						label={t("graph.search.nodes")}
						action="find"
						side="bottom"
					>
					<div className="relative">
						<SearchIcon className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
						<input
							ref={searchInputRef}
							value={query}
							onChange={(e) => onQuery(e.target.value)}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								if (event.key === "ArrowDown" && choiceCount > 0) {
									event.preventDefault();
									setActiveChoice((index) => (index + 1) % choiceCount);
								} else if (event.key === "ArrowUp" && choiceCount > 0) {
									event.preventDefault();
									setActiveChoice((index) => (index - 1 + choiceCount) % choiceCount);
								} else if (event.key === "Enter") {
									const chosen = searchChoices?.[boundedChoice];
									if (chosen) chosen.select();
									else onSearch?.(boundedChoice);
								}
							}}
							placeholder={t("graph.search.nodes2")}
							aria-label={t("graph.search.nodes")}
							spellCheck={false}
							className="h-7 w-full rounded-lg border bg-background pl-8 text-xs outline-none placeholder:text-muted-foreground focus:border-ring"
						/>
					</div>
					</Hint>
					{noMatch && (
						<div className="px-1.5 pt-1 text-[11px] text-muted-foreground">{t("graph.no.matching.nodes")}</div>
					)}
					{!!searchChoices?.length && <ul role="listbox" aria-label="图谱搜索结果" className="absolute inset-x-0 top-full z-50 mt-1 max-h-72 space-y-0.5 overflow-y-auto rounded-lg border bg-card p-1 shadow-lg">
						{searchChoices.map(({ id, name, select }, index) => <li key={id} role="option" aria-selected={index === boundedChoice}>
							<button type="button"
								className={`block w-full truncate rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent focus-visible:bg-accent ${index === boundedChoice ? "bg-accent font-medium" : ""}`}
								onMouseEnter={() => setActiveChoice(index)}
								onFocus={() => setActiveChoice(index)}
								onClick={select} title={name}>{name}</button>
						</li>)}
					</ul>}
				</div>
			)}
			{/* The chain table (chains overlay, owner plan 2026-09-29). Own
			    container (36px band), between the search and Import. */}
			<div className="graph-chrome-fade-in shrink-0 rounded-xl border bg-card/85 px-1 py-[3px] shadow-lg backdrop-blur">
					<Hint label={t("graph.every.reasoning.chain")} side="bottom">
						<button
							type="button"
							onClick={onOpenChains}
							data-testid="open-chain-table"
							className="flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent sm:px-2.5"
						>
							<ListTreeIcon className="size-3" />
							<span className="hidden sm:inline">{t("graph.chains")}</span>
						</button>
					</Hint>
				</div>
			{/* Import notes — its own container (36px, header band); ALWAYS
			    rendered (the empty-graph ruling above — the entry point). */}
			<div className="shrink-0 max-sm:[&_button[data-testid=import-notes]]:w-7
				max-sm:[&_button[data-testid=import-notes]]:justify-center max-sm:[&_button[data-testid=import-notes]]:gap-0
				max-sm:[&_button[data-testid=import-notes]]:p-0 max-sm:[&_button[data-testid=import-notes]]:text-[0px]">
				<NotesImportControl importing={importing} onImportFiles={onImportFiles} />
			</div>
			{terrainControls}
			{!isEmpty && (
				// Rendering settings — own component; the gear toggles it. The
				// gear sits at the far right (owner, round 3) so its panel drops
				// at the very right edge, over less of the graph. The fade wrapper
				// is a plain shrink-0 flex child — the panel itself positions
				// within GraphSettingsControl's own relative root, unaffected.
				<div className="graph-chrome-fade-in shrink-0">
					<GraphSettingsControl settings={settings} changeSettings={changeSettings} />
				</div>
			)}
		</>
	);
}

/** The detail card's name and statement, as a pure seam for render pins
 *  (the GraphChromeRow pattern). Both are extractor tool arguments, so
 *  they render through ToolContentResponse like other tool content: math
 *  and Markdown, never streamed. `.lh-prose` sets the chat font and size
 *  in unlayered CSS that beats Tailwind's type utilities — the variable
 *  overrides are what keep the card's own type. */
const NODE_CARD_TYPE = "[--font-prose:var(--font-ui)] " +
	"[&_[data-streamdown=inline-code]]:[font-size:inherit] [&_[data-streamdown=inline-code]]:[color:inherit]";

/** Supply geometry for deleted objects while replay controls their visibility. */
export function graphWithHistoricalNodes(snapshot: TerrainGraphSnapshot): TerrainGraphSnapshot {
	const propositions = new Map(snapshot.propositions.map((node) => [node.id, node]));
	const chains = new Map(snapshot.chains.map((chain) => [chain.id, chain]));
	const nodes = [...snapshot.nodes];
	const impLinks = [...snapshot.impLinks];
	const nodeSessions = { ...snapshot.nodeSessions };
	for (const mutation of [...(snapshot.mutations ?? [])].reverse()) {
		for (const node of [...(mutation.deletedNodes ?? []), ...(mutation.changes?.nodes.flatMap(({ before }) => before) ?? [])]) {
			if (propositions.has(node.id)) continue;
			propositions.set(node.id, node);
			nodes.push(node);
			nodeSessions[node.id] = [...new Set(node.provenance.map((point) => point.chatId))];
		}
		for (const chain of [...(mutation.deletedChains ?? []), ...(mutation.changes?.chains.flatMap(({ before }) => before) ?? [])]) {
			if (!chains.has(chain.id)) chains.set(chain.id, chain);
		}
	}
	const names = Object.fromEntries(propositions);
	const liveChainIds = new Set(snapshot.chains.map((chain) => chain.id));
	for (const chain of chains.values()) {
		if (chain.premises.length < 2 || liveChainIds.has(chain.id)) continue;
		const { id, premises, conclusion, provenance, createdAt } = chain;
		impLinks.push({ id, premises, conclusion });
		nodes.push({ id, name: "⟹", statement: formatChainLine(chain, names), aliases: [], provenance, createdAt });
	}
	return { ...snapshot, nodes, impLinks, nodeSessions, propositions: [...propositions.values()], chains: [...chains.values()] };
}

export function GraphView({
	chainSelectOpen = false,
	practiceSelection,
	onPracticeSelectionChange,
	onBeginSelection,
	onChainSelectClose,
	folderFilterSlot,
	quietOnMobile = false,
	indexStatusSlot,
	onPerspectiveChange,
}: {
	quietOnMobile?: boolean;
	indexStatusSlot?: HTMLElement | null;
	onPerspectiveChange?: (active: boolean) => void;
	/** Where the folder filter control portals: the home header's top-left
	 *  chrome, after the sidebar toggle. Absent → no folder filter control. */
	folderFilterSlot?: HTMLElement | null;
	/** PRACTICE SELECT (owner vision, 2026-10-04): the LIFTED, persistent
	 *  pick set — every check/clear in the chain table (however opened)
	 *  reports the full node list up immediately; the composer-side chip
	 *  reflects it live. chainSelectOpen still drives the picker mode
	 *  (Done instead of Delete). */
	chainSelectOpen?: boolean;
	practiceSelection?: ReadonlySet<string>;
	onPracticeSelectionChange?: (nodes: { id: string; name: string; statement: string }[]) => void;
	onBeginSelection?: () => void;
	onChainSelectClose?: () => void;
}) {
	const { t, locale } = useI18n();
	const [toolsOpen, setToolsOpen] = useState(false);
	const toolsRootRef = useRef<HTMLDivElement>(null);
	const toolsButtonRef = useRef<HTMLButtonElement>(null);
	const toolsId = useId();
	usePopoverDismiss(toolsRootRef, toolsOpen, (reason) => {
		setToolsOpen(false);
		if (reason === "escape") toolsButtonRef.current?.focus();
	});
	const containerRef = useRef<HTMLDivElement | null>(null);
	const interactions = useInteractionLayers();
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const backdropRef = useRef<HTMLCanvasElement | null>(null);
	const gpuRef = useRef<HTMLCanvasElement | null>(null);
	const drawerHostRef = useRef<HTMLDivElement | null>(null);
	const returnContext = useRef<ReturnType<typeof readGraphReturn>>(null);
	const { resolvedMode, colors } = useAppearance();
	const [liveSnapshot, setSnapshot] = useState<TerrainGraphSnapshot | null>(null);
	const [overview, setOverview] = useState<Pick<GraphOverview, "memories" | "fsrsWeights" | "hasHistory" | "at" | "selfKnownIds" | "latestFileSourceId" | "fileSourceNames" | "nodePins" | "activity" | "aliases"> | null>(null);
	const [historyRequested, setHistoryRequested] = useState(false);
	const [historyData, setHistoryData] = useState<TerrainGraphSnapshot | null>(null);
	const [selected, setSelected] = useState<Selection | null>(null);
	const selectedId = selected?.node.id;
	useEffect(() => {
		if (selectedId && window.matchMedia?.("(max-width: 639px)").matches &&
			document.activeElement instanceof HTMLElement &&
			document.activeElement.matches("input, textarea, [contenteditable=true]")) document.activeElement.blur();
	}, [selectedId]);
	const [detail, setDetail] = useState<{ id: string; data?: GraphNodeDetail; error?: string } | null>(null);
	const selectedDetail = detail?.id === selectedId ? detail?.data : undefined;
	const [hovered, setHovered] = useState<{ id: string; x: number; y: number } | null>(null);
	const [terrain, setTerrain] = useState(false);
	const [memoryWeakness, setMemoryWeakness] = useState(false);
	const [overviewMode, setOverviewMode] = useState<GraphOverviewMode>("nodes");
	const [showRegions, setShowRegions] = useState(false);
	const [regionLayout, setRegionLayout] = useState(0);
	const [regionView, setRegionView] = useState<GraphRegionMode>("hierarchy");
	const [regionFilter, setRegionFilter] = useState<RegionFilterState>(EMPTY_REGION_FILTER);
	const [showAnalogies, setShowAnalogies] = useState(true);
	const [selectedAnalogy, setSelectedAnalogy] = useState<GraphAnalogyBridge | null>(null);
	const [discoveringAnalogies, setDiscoveringAnalogies] = useState(false);
	const [renamingRegions, setRenamingRegions] = useState(false);
	const [analogyError, setAnalogyError] = useState<string>();
	const [perspective, setPerspective] = useState(false);
	const [paperWorker, setPaperWorker] = useState<Worker | null>(null);
	const [paperWorkerError, setPaperWorkerError] = useState<string | null>(null);
	const [paperRetryKey, setPaperRetryKey] = useState(0);
	useEffect(() => {
		if (typeof Worker === "undefined") {
			setPaperWorker(null);
			setPaperWorkerError("当前运行环境不支持 Web Worker，无法在后台构建三维图谱几何。");
			return;
		}
		try {
			const job = new Worker(new URL("./graph-space.worker.ts", import.meta.url), { type: "module" });
			setPaperWorkerError(null);
			setPaperWorker(job);
			return () => job.terminate();
		} catch (error) {
			setPaperWorker(null);
			setPaperWorkerError(`创建三维图谱工作线程失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}, [paperRetryKey]);
	const [spaceShape, setSpaceShape] = useState<SpaceShape>("stars");
	const [spaceInk, setSpaceInk] = useState<SpaceInk>("stage");
	const [spaceFocus, setSpaceFocus] = useState<{ id: string } | null>(null);
	const paperCamera = useRef<SpaceCamera>(undefined);
	const [spaceBeat, setSpaceBeat] = useState<SpacePaint["beat"]>(null);
	const [spaceArea, setSpaceArea] = useState<string[]>([]);
	const [searchClosed, setSearchClosed] = useState(false);
	useEffect(() => {
		onPerspectiveChange?.(perspective || terrain);
	}, [onPerspectiveChange, perspective, terrain]);
	const paperSpace = perspective;
	const [highlightedEvent, setHighlightedEvent] = useState<GraphHistoryEvent | null>(null);
	const [present, setPresent] = useState(() => Date.now());
	const [historicalTime, setHistoricalTime] = useState<number | null>(null);
	const viewingHistory = historicalTime !== null;
	const timeline = useMemo(() => historyData?.timeline && ({
		...historyData.timeline,
		events: historyData.timeline.events.map((event) => {
			const label = event.subkind === "restoration" ? "graph.trashRestoration"
				: event.subkind === "refactor" ? "graph.refactor.editGraph"
				: event.subkind === "refactor-undo" ? "graph.refactor.undone" : undefined;
			return label ? { ...event, title: t(label) } : event;
		}),
	}), [historyData, t]);
	const snapshot = useMemo(() => historyData && viewingHistory
		? graphWithHistoricalNodes(historyData) : liveSnapshot, [liveSnapshot, historyData, viewingHistory]);
	const [routeView, setRouteView] = useState<{ target: string; source?: string; stop: string | null; list: boolean }>();
	const [conclusionSource, setConclusionSource] = useState<string>();
	const [graphMode, setGraphMode] = useState<GraphMode>("map");
	const [footprint, setFootprint] = useState<Footprint>(0);
	const [treeRoot, setTreeRoot] = useState<string>();
	const [refactorPanel, setRefactorPanel] = useState<"edit" | "ai" | null>(null);
	const [showSkipped, setShowSkipped] = useState(false);
	const [baseNotice, setBaseNotice] = useState<string>();
	const [pendingKnown, setPendingKnown] = useState<ReadonlyMap<string, boolean>>(new Map());
	const [knownError, setKnownError] = useState(false);
	const [nextChoice, setNextChoice] = useState(0);
	const [filters, setFilters] = useState<TerrainFilters>({ source: "", language: "", status: "" });
	const at = historicalTime === null ? present : historicalTime;
	const start = useMemo(() => {
		let first = present;
		const include = (time: number) => { if (Number.isFinite(time)) first = Math.min(first, time); };
		for (const node of liveSnapshot?.propositions ?? []) include(Date.parse(node.createdAt));
		for (const mutation of historyData?.mutations ?? []) {
			for (const node of mutation.deletedNodes ?? []) include(Date.parse(node.createdAt));
		}
		for (const event of timeline?.events ?? []) include(event.at);
		return first;
	}, [liveSnapshot, historyData, timeline, present]);
	// Structural height stays fixed as the time cursor moves; time never changes inference depth.
	const elevations = useMemo(() => snapshot
		? computeElevations(snapshot.propositions, snapshot.chains)
		: new Map<string, { level: number; elevation: number }>(), [snapshot]);
	const timeSource = viewingHistory ? historyData ?? liveSnapshot : liveSnapshot;
	const historyGraph = useMemo(() => timeSource
		? filterGraphAtTime(timeSource.propositions, timeSource.chains, at, timeSource.mutations) : { nodes: [], chains: [] }, [timeSource, at]);
	const temporalEdges = useMemo(() => terrainViewEdges(historyGraph.chains), [historyGraph]);
	// A theme-only data refresh must not restore full present-day edges at a historical cursor.
	const temporalEdgesRef = useRef(temporalEdges);
	temporalEdgesRef.current = temporalEdges;
	// While scrubbing or replaying, what was just recorded lights up for a moment as the cursor passes it.
	const passingWindow = Math.max(1, (present - start) / 30);
	const highlightedIds = useMemo(() => new Set([
		...(highlightedEvent && highlightedEvent.at <= at ? highlightedEvent.nodeIds : []),
		...(historicalTime === null ? [] : (snapshot?.timeline?.events ?? [])
			.filter((event) => event.at <= at && event.at > at - passingWindow)
			.flatMap((event) => event.nodeIds)),
	]), [highlightedEvent, at, historicalTime, snapshot, passingWindow]);
	const liveMemories = useMemo(() => new Map(Object.entries(overview?.memories ?? {}).map(([id, item]) => [
		id, !overview || present <= overview.at ? item : { ...item, retrievability: liveRetrievability(item, present, overview.fsrsWeights) },
	])), [overview, present]);
	const historicalMemories = useMemo(() => snapshot && viewingHistory
		? memoryAtTime(snapshot.propositions, snapshot.terrain, at, true) : null, [snapshot, viewingHistory, at]);
	const memories = historicalMemories ?? liveMemories;
	const knownIds = useMemo(() => {
		const ids = new Set(overview?.selfKnownIds);
		for (const [id, known] of pendingKnown) {
			if (known) ids.add(id);
			else ids.delete(id);
		}
		return ids;
	}, [overview?.selfKnownIds, pendingKnown]);
	const learnStates = useMemo(() => computeNodeLearnStates(
		historyGraph.nodes, historyGraph.chains, memories,
		new Set([...taughtNodeIds(historyGraph.nodes, snapshot?.terrain.sessions ?? {}, at),
			...(!viewingHistory ? knownIds : [])]), at,
	), [historyGraph, memories, snapshot, at, knownIds, viewingHistory]);
	const routeNodesById = useMemo(() => new Map(historyGraph.nodes.map((node) => [node.id, node])), [historyGraph]);
	const nodesBySource = useMemo(() => {
		const groups = new Map<string, GraphNode[]>();
		for (const node of historyGraph.nodes) {
			for (const chatId of new Set(node.provenance.map((point) => point.chatId))) {
				if (!groups.has(chatId)) groups.set(chatId, []);
				groups.get(chatId)!.push(node);
			}
		}
		return groups;
	}, [historyGraph]);
	const route = useMemo(() => !viewingHistory && routeView?.target ? computeGraphRoute(
		routeView.target, routeView.source ? nodesBySource.get(routeView.source) ?? [] : historyGraph.nodes,
		historyGraph.chains, learnStates, knownIds,
	) : null, [viewingHistory, routeView?.target, routeView?.source, nodesBySource, historyGraph, learnStates, knownIds]);
	const targetNode = route?.full.length && routeView ? routeNodesById.get(routeView.target) : undefined;
	const fullStopIndex = route?.full.indexOf(routeView?.stop ?? "") ?? -1;
	const stationIds = useMemo(() => new Set(route?.stations), [route]);
	const stop = routeView?.stop && fullStopIndex >= 0 ? routeView.stop : route?.stations[0];
	const nextStop = route && (route.full.slice(fullStopIndex + 1).find((id) => stationIds.has(id))
		?? route.stations.find((id) => id !== stop));
	const position = route?.stations.length ? Math.max(1, Math.min(route.stations.length,
		route.full.slice(0, fullStopIndex + 1).filter((id) => stationIds.has(id)).length)) : 0;
	const routeVisual = useMemo(() => {
		if (!route?.full.length) return null;
		const nodes = new Set(route.full);
		const edges = new Map<string, Set<string>>();
		for (const chain of route.chains) if (chain.premises.length > 1) nodes.add(chain.id);
		for (const { from, to } of terrainViewEdges(route.chains)) {
			if (!edges.has(from)) edges.set(from, new Set());
			edges.get(from)!.add(to);
		}
		return { nodes, edges, target: route.full.at(-1)! };
	}, [route]);
	const routeVisualRef = useRef(routeVisual);
	routeVisualRef.current = routeVisual;
	const recommendedStop = stop && stationIds.has(stop) ? stop : nextStop ?? undefined;
	const latestSourceId = overview?.latestFileSourceId;
	const fileSourceNames = overview?.fileSourceNames;
	const latestSourcePath = latestSourceId ? snapshot?.fileSources[latestSourceId] : undefined;
	const nextStepInput = useMemo(() => ({
		nodes: historyGraph.nodes, chains: historyGraph.chains, states: learnStates, memories, known: knownIds,
		nextStation: recommendedStop,
		recentSource: latestSourceId && latestSourcePath ? {
			name: fileSourceNames?.[latestSourceId] ?? filePathLabel(latestSourcePath), ids: new Set(nodesBySource.get(latestSourceId)?.map(({ id }) => id)),
		} : undefined,
	}), [historyGraph, learnStates, memories, knownIds, recommendedStop, latestSourceId, latestSourcePath, fileSourceNames, nodesBySource]);
	const largeGraph = nextStepInput.nodes.length >= 1200;
	const [backgroundSteps, setBackgroundSteps] = useState<GraphNextStepsReply["steps"]>([]);
	useEffect(() => {
		if (viewingHistory || !largeGraph) return;
		// Ancestor ranking can outlive the first paint on a deep graph. The
		// separate worker instance lets terrain sampling continue concurrently.
		const worker = new Worker(new URL("./graph-terrain.worker.ts", import.meta.url), { type: "module" });
		worker.onmessage = ({ data }: MessageEvent<GraphNextStepsReply>) => setBackgroundSteps(data.steps);
		const request: GraphNextStepsRequest = { nextSteps: {
			...nextStepInput,
			nodes: nextStepInput.nodes.map(({ id }) => ({ id })),
			chains: nextStepInput.chains.map(({ id, premises, conclusion }) => ({ id, premises, conclusion })),
		} };
		worker.postMessage(request);
		return () => worker.terminate();
	}, [viewingHistory, largeGraph, nextStepInput]);
	const nextSteps = useMemo(() => viewingHistory ? [] : largeGraph ? backgroundSteps
		: computeGraphNextSteps(nextStepInput), [viewingHistory, largeGraph, backgroundSteps, nextStepInput]);
	const recommendation = nextSteps[nextChoice % nextSteps.length];
	const conclusionMap = useMemo(() => conclusionSource && !viewingHistory ? computeConclusionMap(
		nodesBySource.get(conclusionSource) ?? [], historyGraph.chains, learnStates,
	) : null, [conclusionSource, viewingHistory, nodesBySource, historyGraph, learnStates]);
	const diagnosticCandidates = useMemo(() => conclusionSource ? graphProbeCandidates(
		(nodesBySource.get(conclusionSource) ?? []).filter(({ id }) => !id.startsWith("arg_")), historyGraph.chains,
	) : [], [conclusionSource, nodesBySource, historyGraph.chains]);
	const diagnosticLit = useMemo(() => new Set(diagnosticCandidates.filter(({ id }) => {
		const state = learnStates.get(id);
		return state?.stage === "lit" || routeSatisfied(state);
	}).map(({ id }) => id)), [diagnosticCandidates, learnStates]);
	const diagnosticRemaining = diagnosticCandidates.filter(({ id }) => !knownIds.has(id) && !routeSatisfied(learnStates.get(id))).length;
	const nodeMemoryBand = useCallback((id: string) => memoryBand(memories.get(id), at), [memories, at]);
	const modeSource = conclusionSource ?? (filters.source || overview?.latestFileSourceId);
	const modeRoot = graphMode === "tree" ? routeView?.target ?? treeRoot ?? selectedId : selectedId;
	const levels = useMemo(() => graphMode === "tree" || graphMode === "local"
		? graphLevels(historyGraph.chains, modeRoot, graphMode) : new Map<string, number>(),
		[historyGraph.chains, modeRoot, graphMode]);
	const modeIds = useMemo(() => graphModeIds(historyGraph.nodes, graphMode, levels, modeSource, learnStates, nodeMemoryBand),
		[historyGraph.nodes, graphMode, levels, modeSource, learnStates, nodeMemoryBand]);
	const recentIds = useMemo(() => footprintIds(viewingHistory && snapshot && footprint
		? graphActivity(historyGraph.nodes, snapshot.terrain, at) : overview?.activity ?? {}, footprint, at),
		[viewingHistory, snapshot, historyGraph.nodes, overview?.activity, footprint, at]);
	const displayHighlights = useMemo(() => recentIds ? new Set([...highlightedIds, ...recentIds]) : highlightedIds,
		[recentIds, highlightedIds]);
	const nodeLanguages = useMemo(() => new Map(historyGraph.nodes.map((node) => [node.id,
		node.provenance.flatMap(({ chatId }) => {
			const session = snapshot!.terrain.sessions[chatId];
			return session?.language && Date.parse(session.createdAt) <= at ? [session.language.target] : [];
		}),
	])), [snapshot, historyGraph, at]);
	const languages = useMemo(() => snapshot
		? [...new Set(Object.values(snapshot.terrain.sessions)
			.flatMap((session) => session.language === undefined ? [] : [session.language.target]))].sort()
		: [], [snapshot]);
	const sources = snapshot ? [
		...Object.entries(snapshot.sessions).map(([id, label]) => ({ id, label })),
	...Object.entries(snapshot.fileSources).map(([id, filePath]) => ({ id, label: fileSourceNames?.[id] ?? filePathLabel(filePath), file: true })),
	] : [];
	useEffect(() => {
		const timer = setInterval(() => setPresent(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	// The latest snapshot for the renderer's click callbacks (they are
	// constructed once, so they read through this ref, never a closure).
	const snapshotRef = useRef<GraphSnapshot | null>(null);
	snapshotRef.current = snapshot;
	const viewingHistoryRef = useRef(viewingHistory);
	viewingHistoryRef.current = viewingHistory;

	// Search panel state: the query text + the settings section toggle.
	const [query, setQuery] = useState("");
	const changeQuery = (value: string) => { setQuery(value); setSearchClosed(false); };
	const normalizedQuery = query.trim().toLowerCase();
	const [searchResult, setSearchResult] = useState<{ query: string; ids: ReadonlySet<string> } | null>(null);
	const matchingIds = searchResult?.query === normalizedQuery ? searchResult?.ids : undefined;
	// Surface-scoped Find: the chains overlay owns it while open.
	const searchInputRef = useRef<HTMLInputElement>(null);
	// Render settings: SERVER-persisted (data/render-settings.json via
	// /api/graph/render-settings) — sizes AND the region/physics sections
	// (user-facing since 2026-09-13; the dev-session era is over). Loaded
	// once after mount; every user change saves back, debounced. Defaults
	// render until the load resolves — a fraction of a second at worst.
	const [settings, setSettings] = useState<GraphRenderSettings>(DEFAULT_RENDER_SETTINGS);
	// The two nested sections, unpacked for the renderer feed effects
	// below (same names the old session state had).
	const regionTuning = settings.regions;
	const physicsTuning = settings.physics;
	const settingsRef = useRef(settings);
	settingsRef.current = settings;
	// True once the user has moved a control this mount: the server copy
	// must never clobber a (possibly newer) local change.
	const userTouched = useRef(false);
	// True once the initial GET settled — saves are held back until then,
	// so merely mounting never PUTs defaults over the server copy.
	const serverLoaded = useRef(false);
	const savePending = useRef(false);
	const changeSettings = (update: (cur: RenderSettings) => RenderSettings) => {
		userTouched.current = true;
		setSettings(update);
	};
	const saveToServer = (s: RenderSettings) => {
		fetch("/api/graph/render-settings", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(s),
		}).catch((err) => console.error("[graph] settings save failed:", err));
	};
	useEffect(() => {
		fetch("/api/graph/render-settings")
			.then((res) => (res.ok ? (res.json() as Promise<unknown>) : null))
			.then((raw) => {
				// Apply only if the user hasn't already moved a slider —
				// if they outran the network, their change wins.
				if (raw !== null && !userTouched.current) setSettings(sanitizeRenderSettings(raw));
			})
			.catch(() => {
				// server unreachable → in-memory defaults keep working
			})
			.finally(() => {
				serverLoaded.current = true;
				// A change made during the fetch was held back — send now.
				if (savePending.current) {
					savePending.current = false;
					saveToServer(settingsRef.current);
				}
			});
	}, []);
	useEffect(() => {
		if (!userTouched.current) return; // mount-run / server-apply: no save
		if (!serverLoaded.current) {
			savePending.current = true; // hold until the GET settles
			return;
		}
		const id = setTimeout(() => saveToServer(settings), 400);
		return () => clearTimeout(id);
	}, [settings]);

	// The renderer instance lives across snapshot refetches and settings
	// changes (its camera is never reset by either); `posRef` carries the
	// frozen layout out of the layout effect.
	const rendererRef = useRef<GraphCanvasRenderer | null>(null);
	const posRef = useRef<Map<string, { x: number; y: number }> | null>(null);

	// FOLDER FILTER (approved plan): view only. The shared organization's
	// placements map sources to folders; a proposition shows when ANY of its
	// surviving sources sits in a ticked folder (subfolders included when
	// ticked). Search and folder filter both apply.
	const { directory: sourceDirectoryState, readFailure: sourceDirectoryFailure } = useSourceDirectory(true);
	const organization = sourceDirectoryState?.organization;
	const { selected: folderSelection, setSelected: setFolderSelection } = useGraphFolderSelection(organization);
	useEffect(() => {
		let context: ReturnType<typeof readGraphReturn>;
		try { context = readGraphReturn(window.location?.search ?? "", window.sessionStorage); }
		catch { context = readGraphReturn(window.location?.search ?? "", { getItem: () => null }); }
		returnContext.current = context;
		const view = context?.view;
		if (!view) return;
		setQuery(view.query);
		setFilters(view.filters);
		setFolderSelection(new Set(view.folders));
		setTerrain(view.terrain);
		setPerspective(view.perspective);
		if (view.space) { setSpaceShape(view.space.shape); setSpaceInk(view.space.ink); }
		setRouteView(view.route);
	}, [setFolderSelection]);
	const listedFolders = useMemo(() => {
		if (!organization || !snapshot) return new Set<string>();
		const sources = new Set<string>();
		for (const node of snapshot.propositions) for (const id of snapshot.nodeSessions[node.id] ?? []) sources.add(id);
		return graphFolderIds(organization, sources);
	}, [organization, snapshot]);
	const folderVisibleIds = useMemo(() => !organization || !snapshot ? null : graphFolderVisibleIds({
		organization,
		selected: folderSelection,
		listed: listedFolders,
		propositionIds: snapshot.propositions.map((node) => node.id),
		nodeSources: snapshot.nodeSessions,
		impLinks: snapshot.impLinks,
	}), [organization, snapshot, folderSelection, listedFolders]);
	// The id set that survives the current search — consumed by the
	// visibility feed and the "no matches" hint.
	const regionVisibleIds = useMemo(() => {
		const reg = snapshot?.regions;
		if (!reg) return null;
		if (regionFilter.plateId) {
			const plate = reg.plates.find((p) => p.id === regionFilter.plateId);
			return plate ? new Set(plate.members) : null;
		}
		if (regionFilter.continentId) {
			const cont = reg.continents.find((c) => c.id === regionFilter.continentId);
			return cont ? new Set(cont.members) : null;
		}
		if (regionFilter.sourceId) {
			const src = reg.sources.find((s) => s.id === regionFilter.sourceId);
			return src ? new Set(src.members) : null;
		}
		return null;
	}, [snapshot?.regions, regionFilter]);
	const visibleIds = useMemo(() => {
		const set = new Set<string>();
		for (const node of historyGraph.nodes) {
			if ((modeIds && !modeIds.has(node.id)) || (recentIds && !recentIds.has(node.id))) continue;
			if (regionVisibleIds !== null && !regionVisibleIds.has(node.id)) continue;
			const language = nodeLanguages.get(node.id)!;
			const languageMatches = filters.language === "" || (filters.language === "language" ? language.length > 0
				: filters.language === "knowledge" ? language.length === 0 : language.includes(filters.language));
			const matches = !normalizedQuery || node.name.toLowerCase().includes(normalizedQuery) || matchingIds?.has(node.id);
			if ((folderVisibleIds === null || folderVisibleIds.has(node.id)) && matches && languageMatches
				&& (filters.source === "" || node.provenance.some((p) => p.chatId === filters.source))
				&& (filters.status === "" || (filters.status === "due"
					? memories.get(node.id) !== undefined && memories.get(node.id)!.reps > 0
						&& Date.parse(memories.get(node.id)!.due) <= at
					: nodeMemoryBand(node.id) === filters.status))) set.add(node.id);
		}
		for (const chain of historyGraph.chains) {
			if (chain.premises.every((id) => set.has(id)) && set.has(chain.conclusion)) set.add(chain.id);
		}
		return set;
	}, [historyGraph, normalizedQuery, matchingIds, filters, nodeLanguages, memories, nodeMemoryBand, at, folderVisibleIds, regionVisibleIds, modeIds, recentIds]);
	const visibleCount = historyGraph.nodes.filter((node) => visibleIds.has(node.id)).length;

	// Fetch the derived graph. Re-runs when a background pipeline run
	// finishes (refreshTick) — its merges just landed in the ledger.
	const [refreshTick, setRefreshTick] = useState(0);
	// The chain table overlay (chains-overlay plan, 2026-09-29) —
	// component-local: a browsing surface, not graph state.
	const [chainsOpen, setChainsOpen] = useState(false);
	const [chainTable, setChainTable] = useState<Pick<GraphSnapshot, "propositions" | "chains"> | null>(null);
	useEffect(() => {
		if (chainsOpen) return;
		const onFind = () => { if (isInteractionScopeEligible(searchInputRef.current, interactions)) searchInputRef.current?.focus(); };
		window.addEventListener("lh:kbd-find", onFind);
		return () => window.removeEventListener("lh:kbd-find", onFind);
	}, [chainsOpen, interactions]);
	// PRACTICE SELECT (2026-10-04): the parent's chip drives the select
	// mode; closing (either the picker's confirm or its X) reports back so
	// the chip's open state and the table's never disagree.
	useEffect(() => {
		if (chainSelectOpen) setChainsOpen(true);
	}, [chainSelectOpen]);
	useEffect(() => {
		const request = new AbortController();
		void requestGraphData<GraphOverview>(`/api/graph?view=overview&locale=${locale}`, request.signal)
			.then((data) => {
				if (!request.signal.aborted) {
					setPresent(data.at);
					setOverview({ memories: data.memories, fsrsWeights: data.fsrsWeights, hasHistory: data.hasHistory, at: data.at, selfKnownIds: data.selfKnownIds, nodePins: data.nodePins, latestFileSourceId: data.latestFileSourceId, fileSourceNames: data.fileSourceNames, activity: data.activity, aliases: data.aliases });
					setSnapshot(unpackGraphOverview(data));
				}
			})
			.catch((err) => { if (!request.signal.aborted) console.error("[graph] fetch failed:", err); });
		return () => request.abort();
	}, [locale, refreshTick]);
	useEffect(() => {
		if (!liveSnapshot || !historyRequested) return;
		const request = new AbortController();
		void requestGraphData<GraphHistoryView>("/api/graph?view=history", request.signal)
			.then(({ terrain, timeline, mutations }) => {
				if (!request.signal.aborted) setHistoryData({ ...liveSnapshot, terrain, timeline,
					mutations: mutations.map(({ changes, ...mutation }) => ({ ...mutation, deletedNodes: mutation.deletedNodes?.map(unpackGraphNode),
						...(changes && { changes: { chains: changes.chains, nodes: changes.nodes.map(({ id, before, after }) =>
							({ id, before: before.map(unpackGraphNode), after: after.map(unpackGraphNode) })) } }),
					})),
				});
			})
			.catch((error) => { if (!request.signal.aborted) console.error("[graph] history fetch failed:", error); });
		return () => request.abort();
	}, [liveSnapshot, historyRequested]);
	useEffect(() => {
		if (!liveSnapshot || !normalizedQuery) return;
		const request = new AbortController();
		const timer = setTimeout(() => {
			void requestGraphData<{ ids: string[] }>(`/api/graph?view=search&q=${encodeURIComponent(normalizedQuery)}`, request.signal)
				.then(({ ids }) => {
					if (!request.signal.aborted) setSearchResult({ query: normalizedQuery, ids: new Set(ids) });
				})
				.catch((error) => { if (!request.signal.aborted) console.error("[graph] search failed:", error); });
		}, 120);
		return () => { clearTimeout(timer); request.abort(); };
	}, [liveSnapshot, normalizedQuery]);
	useEffect(() => {
		if (!selectedId) return;
		const request = new AbortController();
		void requestGraphData<GraphNodeDetail>(`/api/graph/nodes/${encodeURIComponent(selectedId)}/detail`, request.signal)
			.then((data) => { if (!request.signal.aborted) setDetail({ id: selectedId, data }); })
			.catch((error: Error) => { if (!request.signal.aborted) setDetail({ id: selectedId, error: error.message }); });
		return () => request.abort();
	}, [selectedId, liveSnapshot]);
	useEffect(() => {
		if (!chainsOpen) return;
		const request = new AbortController();
		void requestGraphData<Pick<GraphSnapshot, "propositions" | "chains">>("/api/graph?view=chains", request.signal)
			.then((data) => { if (!request.signal.aborted) setChainTable(data); })
			.catch((error) => { if (!request.signal.aborted) console.error("[graph] chain table fetch failed:", error); });
		return () => request.abort();
	}, [chainsOpen, liveSnapshot]);
	useServerEvent("turn-settled", () => setRefreshTick((tick) => tick + 1));
	useServerEvent("record-changed", () => setRefreshTick((tick) => tick + 1));
	useServerEvent("graph-changed", () => setRefreshTick((tick) => tick + 1));

	// Notes import (the format-agnostic front door): file picker → POST
	// /api/graph/import; the runs surface in the status chips below, and the
	// graph refetches when they finish (the runs-empty transition).
	// The dock's start-site nudge (accuracy wave, 2026-09-19): the import
	// POST awaits the WHOLE pipeline server-side, so the run registers long
	// before the response — nudge at click and again at +600ms to catch the
	// start; from its first setPhase the run announces itself on the events
	// channel (S5), and the dock rides those announcements thereafter.
	const refreshActivity = useActivity().refresh;
	const notesImport = useNotesImport({
		onStart: () => {
			refreshActivity();
			setTimeout(() => refreshActivity(), 600);
		},
	});
	const { importing, onImportFiles } = notesImport;

	// Background pipeline status: read /api/graph/status; whenever a run
	// LEAVES the feed (finished / aborted / failed), refetch the graph.
	// A run only leaves the registry after its merge + settle + usage
	// persist complete, so disappearance ⇒ the graph change is already on
	// disk. The old some→none transition batched PARALLEL runs into one
	// reveal (owner 2026-09-28): with serialized audits, the first run's
	// merge is its own graph change and must surface immediately, not wait
	// for the whole feed to drain. A redundant fetch on aborted runs is
	// free — the same doctrine as the deletion-refresh path below.
	// Tracked by ROW id (the registry JOB key — source id, or "src#i" for
	// chunk jobs), NOT chatId: chatId-scoping re-batched per-chunk jobs
	// into one end-of-import reveal (the exact bug this rule exists to
	// prevent — a chunk's row leaving IS its merge landing).
	const [pipelineRuns, setPipelineRuns] = useState<{ id: string; chatId: string; title: string; phase: "queued" | "extracting" | "waiting" | "auditing" | "merging"; startedAt: number }[]>([]);
	const [pipelineError, setPipelineError] = useState<string | null>(null);
	const rowIdsRef = useRef<Set<string>>(new Set());
	const readPipelineStatus = useCallback(() => {
		fetch("/api/graph/status")
			.then(async (res) => {
				if (!res.ok) {
					const text = await res.text().catch(() => "");
					let detail = text.trim() || `HTTP ${res.status}`;
					try {
						const body = JSON.parse(text) as { error?: string };
						if (body?.error) detail = body.error;
					} catch { /* plain text response */ }
					throw new Error(detail);
				}
				return res.json() as Promise<{ runs: typeof pipelineRuns }>;
			})
			.then(({ runs }) => {
				setPipelineError(null);
				setPipelineRuns(runs);
				const ids = new Set(runs.map((r) => r.id));
				if ([...rowIdsRef.current].some((id) => !ids.has(id))) setRefreshTick((t) => t + 1);
				rowIdsRef.current = ids;
			})
			.catch((err: unknown) => {
				setPipelineError(err instanceof Error ? err.message : String(err));
			});
	}, []);
	// PUSH (S7, 2026-10-02): the standing 2s poll is RETIRED — the
	// extraction registry announces every phase transition and every
	// finish (activity-changed), so each read lands exactly when truth
	// moved. The per-chunk reveal semantics are PRESERVED event-for-event:
	// setPhase + finishExtraction fire per part, so a chunk's row leaving
	// is still its own, immediately-visible merge landing. Debounced (the
	// S4 law); resync heals a reconnect that ate events.
	const statusDebounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useServerEvent("activity-changed", () => {
		if (statusDebounceRef.current) clearTimeout(statusDebounceRef.current);
		statusDebounceRef.current = setTimeout(() => {
			statusDebounceRef.current = undefined;
			readPipelineStatus();
		}, 250);
	});
	useServerResync(() => readPipelineStatus());
	useEffect(() => {
		readPipelineStatus();
		return () => {
			if (statusDebounceRef.current) clearTimeout(statusDebounceRef.current);
		};
	}, [readPipelineStatus]);

	// Graph pipeline costs (2026-09 cost metrics wave): the cumulative fold
	// of the usage channels (chat + notes extraction runs; the dead namer's
	// channel is not displayed anymore, owner 2026-09-24)
	// behind the bottom-left cost pill. Fetched once on mount and refetched
	// when a pipeline run finishes (running -> none) so fresh spend lands
	// without a manual reload. Best-effort: a fetch failure never blocks
	// the view — the pill just stays on its last numbers.
	const [costs, setCosts] = useState<GraphCostSummary | null>(null);
	const [costsError, setCostsError] = useState<string | null>(null);
	const refreshCosts = useCallback(() => {
		fetch("/api/graph/costs")
			.then(async (res) => {
				if (!res.ok) {
					const text = await res.text().catch(() => "");
					let detail = text.trim() || `HTTP ${res.status}`;
					try {
						const body = JSON.parse(text) as { error?: string };
						if (body?.error) detail = body.error;
					} catch { /* plain text response */ }
					throw new Error(detail);
				}
				return res.json() as Promise<GraphCostSummary>;
			})
			.then((summary) => {
				setCostsError(null);
				setCosts(summary);
			})
			.catch((err: unknown) => {
				setCostsError(err instanceof Error ? err.message : String(err));
			});
	}, []);
	useEffect(() => {
		refreshCosts();
	}, [refreshCosts]);
	// The same disappearance rule as the snapshot refresh (owner
	// 2026-09-28): usage persists per JOB (per-chunk jobs), so costs refresh
	// per job row — not only when the whole feed drains.
	const prevRunIds = useRef(new Set<string>());
	useEffect(() => {
		const gone = [...prevRunIds.current].some((id) => !pipelineRuns.some((r) => r.id === id));
		if (gone && prevRunIds.current.size > 0) refreshCosts();
		prevRunIds.current = new Set(pipelineRuns.map((r) => r.id));
	}, [pipelineRuns, refreshCosts]);

	/* Deletion refresh (wave 6 chunk A): the DELETE /api/chats/:id response
	   carries the new graphRevision, and the sidebar (which owns the delete
	   flow) announces it as lh:graph-revision. The status poll above can't
	   see a deletion — no pipeline run ever disappears from the feed for
	   it — so this event is the one seam. Refetch the snapshot and the
	   costs on every announcement: deletions are rare, a redundant fetch
	   is free. */
	useEffect(() => {
		const onRevision = () => {
			setRefreshTick((t) => t + 1);
			refreshCosts();
		};
		window.addEventListener("lh:graph-revision", onRevision);
		return () => window.removeEventListener("lh:graph-revision", onRevision);
	}, [refreshCosts]);

	/* Live rename labels (rename-shuffle fix, 2026-09-23): a session
	   rename anywhere (sidebar inline row, chat header) announces itself
	   as lh:chat-renamed {id, title} — and the birth-session partition
	   means that title IS the cluster label. The label update goes
	   through the renderer's label-only channel (setClusterLabels): NO
	   new snapshot object, NO setData, NO geometry rebuild — so the
	   position ledger can't assert itself and a pending drag commit
	   survives. The sessions map (the detail card's provenance line)
	   patches in place; a tick bump re-renders the view so an open
	   detail card reads the fresh title. Unlabeled clusters keep their
	   hull-only silence — the null-label guard lives in the channel
	   (applyClusterLabels): a rename can't reach a gone record. */
	const [, setLabelTick] = useState(0);
	useEffect(() => {
		const onRenamed = (e: Event) => {
			const { id, title } = (e as CustomEvent<{ id?: string; title?: string }>).detail ?? {};
			if (typeof id !== "string" || typeof title !== "string" || id === "" || title === "") return;
			const snap = snapshotRef.current;
			if (snap != null) renameSessionsPatch(snap, id, title);
			rendererRef.current?.setClusterLabels(new Map([[id, title]]));
			setLabelTick((t) => t + 1);
		};
		const onSourceRenamed = (event: Event) => {
			const { id, title } = (event as CustomEvent<{ id?: string; title?: string }>).detail ?? {};
			if (typeof id !== "string" || typeof title !== "string") return;
			// Label-only channel: never rebuild geometry or rewrite fileSources.
			rendererRef.current?.setClusterLabels(new Map([[id, title]]));
		};
		window.addEventListener("lh:chat-renamed", onRenamed);
		window.addEventListener("lh:source-renamed", onSourceRenamed);
		return () => { window.removeEventListener("lh:chat-renamed", onRenamed); window.removeEventListener("lh:source-renamed", onSourceRenamed); };
	}, []);

	// The node context menu (node interlude): right-click a node → Delete.
	// The anchor is a zero-size div positioned at the pointer inside the
	// canvas container — MenuShell's placement machine measures it like
	// any element. Camera moves close the menu (it would float stale);
	// the dismissal contract is the sidebar's (wave 6).
	const [ctxNode, setCtxNode] = useState<{ id: string; name: string; x: number; y: number } | null>(null);
	const ctxAnchorRef = useRef<HTMLDivElement | null>(null);
	const [deleteFailure, setDeleteFailure] = useState("");
	const announceGraphChange = (graphRevision: number) => {
		window.dispatchEvent(new CustomEvent("lh:graph-revision", { detail: { graphRevision } }));
	};
	const deleteNodes = async (nodeIds: string[]) => {
		setDeleteFailure("");
		try {
			await deleteGraphSelection({ nodeIds, onDeleted: (ids, graphRevision) => {
				setSelected((selection) => selection && ids.includes(selection.node.id) ? null : selection);
				announceGraphChange(graphRevision);
			} });
		} catch (error) {
			setDeleteFailure(t("graph.deleteFailureReason", { reason: error instanceof Error ? error.message : String(error) }));
		}
	};
	const deleteItems = useMemo(() => {
		if (!liveSnapshot) return [];
		const names = Object.fromEntries(liveSnapshot.propositions.map((node) => [node.id, node]));
		return [...liveSnapshot.propositions, ...liveSnapshot.chains.map((chain) => ({
			id: chain.id, name: formatChainLine(chain, names),
		}))];
	}, [liveSnapshot]);
	useEffect(() => {
		if (ctxNode === null) return;
		const onPointerDown = (e: PointerEvent) => {
			if (!interactions.isElementEligible(document.querySelector<HTMLElement>('[data-testid="node-context-menu"]'))) return;
			const target = e.target as Node;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (ctxAnchorRef.current?.contains(target)) return;
			setCtxNode(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [ctxNode, interactions]);

	// Reuse the ledger and place only points that do not have coordinates yet.
	const layoutPositions = useMemo(() => {
		if (!snapshot || snapshot.nodes.length === 0) return null;
		return incrementalLayout(snapshot.nodes, snapshot.edges, new Map(Object.entries(snapshot.positions ?? {})), { placeMissingOnly: true });
	}, [snapshot]);
	useEffect(() => {
		posRef.current = layoutPositions;
		return () => { posRef.current = null; };
	}, [layoutPositions]);

	// Construct the renderer once the canvas exists; destroy when it goes
	// away (the empty-graph placeholder replaces it). The callbacks are
	// created once and read through refs, so they never go stale.
	const isEmpty = snapshot === null || snapshot.nodes.length === 0;
	useEffect(() => {
		if (isEmpty) return;
		const canvas = canvasRef.current;
		if (!canvas) return;
		// Persisted camera (2026-09-15): the graph reopens exactly where the
		// user left it — zoom AND pan, in localStorage (per-device view
		// state, deliberately NOT the server settings ledger). Absent or
		// corrupt → undefined → the renderer fits on first open, ever.
		let initialCamera: { k: number; x: number; y: number } | null = null;
		try {
			const stored = localStorage.getItem(CAMERA_STORAGE_KEY);
			if (stored) {
				const parsed = JSON.parse(stored) as { k?: unknown; x?: unknown; y?: unknown };
				if (
					typeof parsed.k === "number" && Number.isFinite(parsed.k) && parsed.k > 0 &&
					typeof parsed.x === "number" && Number.isFinite(parsed.x) &&
					typeof parsed.y === "number" && Number.isFinite(parsed.y)
				)
					initialCamera = { k: parsed.k, x: parsed.x, y: parsed.y };
			}
		} catch {
			// Corrupt entry → treat as absent; the renderer fits.
		}
		// Debounced camera writes: a pan emits hundreds of transforms per
		// second; one trailing write per quiet spell is plenty.
		let cameraTimer: ReturnType<typeof setTimeout> | null = null;
		let lastCamera: { k: number; x: number; y: number } | null = null;
		const persistCamera = (t: { k: number; x: number; y: number }) => {
			lastCamera = t;
			if (cameraTimer) clearTimeout(cameraTimer);
			cameraTimer = setTimeout(() => {
				cameraTimer = null;
				try {
					localStorage.setItem(CAMERA_STORAGE_KEY, JSON.stringify(t));
				} catch {
					// Storage full/blocked: camera persistence is best-effort.
				}
			}, 250);
		};
		const renderer = new GraphCanvasRenderer(
			canvas,
			{
				onOverview: setShowRegions,
				selectionViewport: () => {
					const drawer = drawerHostRef.current?.firstElementChild?.getBoundingClientRect();
					if (!drawer) return;
					const stage = canvas.getBoundingClientRect();
					return drawer.left - stage.left < 8 ? { width: stage.width, height: drawer.top - stage.top }
						: { width: drawer.left - stage.left, height: stage.height };
				},
				onHover: (id, pos) => setHovered(id === null ? null : { id, ...pos }),
				onSelect: (nodeId) => {
					const snap = snapshotRef.current;
					const node = snap?.nodes.find((n) => n.id === nodeId);
					if (!snap || !node) return;
					setSelectedAnalogy(null);
					setSelected({
						node,
						sourceIds: snap.nodeSessions[node.id] ?? [],
					});
					if (routeVisualRef.current?.nodes.has(node.id) && !node.id.startsWith("arg_")) {
						setRouteView((current) => current && { ...current, stop: node.id });
						setNextChoice(0);
					}
				},
				onSelectAnalogy: (bridge) => {
					setSelected(null);
					setSelectedAnalogy(bridge);
				},
				onStageClick: () => {
					setCtxNode(null);
					setSelectedAnalogy(null);
				},
				// Right-click → the node context menu (node interlude). Null
				// (empty stage) closes a stale menu; a pick opens one anchored
				// at the pointer. The name comes from the snapshot — what the
				// canvas shows is what the menu and dialog speak.
				onContext: (nodeId, pos) => {
					if (nodeId === null) {
						setCtxNode(null);
						return;
					}
					const node = snapshotRef.current?.nodes.find((n) => n.id === nodeId);
					if (!node) return;
					setCtxNode({ id: node.id, name: node.name, x: pos.x, y: pos.y });
				},
				// Context menu coordinates belong to the pointer.
				onCameraMove: (t) => {
					setHovered(null);
					setCtxNode(null);
					persistCamera(t);
				},
				// Live physics settled: persist the new rest state. Fire-and-
				// forget — the next snapshot fetch carries the ledger anyway.
				onCommit: (positions) => {
					if (viewingHistoryRef.current) return;
					const layout = posRef.current;
					if (layout) {
						for (const [id, position] of Object.entries(positions)) layout.set(id, position);
						setRegionLayout((version) => version + 1);
					}
					void fetch("/api/graph/positions", {
						method: "PUT",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(positions),
					}).catch((err) => console.error("[graph] positions commit failed", err));
				},
			},
			returnContext.current?.view?.camera ?? initialCamera,
			{ backdrop: backdropRef.current!, gpu: gpuRef.current! },
		);
		rendererRef.current = renderer;
		return () => {
			rendererRef.current = null;
			// Flush a pending camera write so an unmount <250ms after a
			// move still persists the user's last standpoint.
			if (cameraTimer && lastCamera) {
				clearTimeout(cameraTimer);
				cameraTimer = null;
				try {
					localStorage.setItem(CAMERA_STORAGE_KEY, JSON.stringify(lastCamera));
				} catch {
					// best-effort
				}
			}
			renderer.destroy();
		};
	}, [isEmpty]);

	// Feed #1 — data: positions + edges + clusters + resolved colors. Runs
	// after the layout effect (same commit, declaration order) and after
	// the construct effect, so the renderer exists and positions are fresh.
	// Palette changes (including same-mode theme switches and overrides)
	// must refresh the canvas's captured paint, not just DOM CSS. The
	// provider applies tokens in a layout effect before this passive feed.
	useEffect(() => {
		const renderer = rendererRef.current;
		const positions = posRef.current;
		if (!renderer || !snapshot || snapshot.nodes.length === 0 || !positions) return;
		renderer.setData({
			nodes: snapshot.nodes.map((n) => ({
				id: n.id,
				x: positions.get(n.id)?.x ?? 0,
				y: positions.get(n.id)?.y ?? 0,
				label: n.name,
			})),
			edges: temporalEdgesRef.current.map((e) => ({ from: e.from, to: e.to })),
			logicalEdges: snapshot.logicalEdges.map((e) => ({ from: e.from, to: e.to })),
			impLinks: snapshot.impLinks,
			clusters: snapshot.clusters.map((c) => ({ id: c.id, label: c.label, members: c.members })),
			continents: snapshot.regions?.continents,
			plates: snapshot.regions?.plates,
			sourceRegions: snapshot.regions?.sources,
			analogyBridges: snapshot.analogies?.filter(({ fromContinentId, toContinentId }) =>
				!fromContinentId || !toContinentId || fromContinentId !== toContinentId),
			colors: {
				node: tokenHex(NODE_COLOR_TOKEN),
				warning: tokenHex("--lh-warning"),
				error: tokenHex("--lh-error"),
				edge: tokenHex("--muted-foreground"),
				label: tokenHex("--muted-foreground"),
				hoverText: tokenHex("--foreground"),
				clusterLightness: CLUSTER_LIGHTNESS[resolvedMode],
				dark: resolvedMode === "dark",
			},
			// Match the app typography (Geist via the body's stack).
			fontFamily: getComputedStyle(document.body).fontFamily,
		});
	}, [snapshot, isEmpty, resolvedMode, colors]);

	const regions = useMemo(() => {
		if (!snapshot) return [];
		const positions = layoutPositions;
		if (!positions) return [];
		const labels = new Map(Object.entries(snapshot.fileSources).map(([id, path]) => [id, fileSourceNames?.[id] ?? filePathLabel(path)]));
		return summarizeGraphRegions(historyGraph.nodes.map((node) => {
			const ids = filters.source ? [filters.source] : snapshot.nodeSessions[node.id] ?? [];
			const file = ids.find((id) => labels.has(id));
			const session = ids.find((id) => snapshot.sessions[id]);
			const source = file ? { id: file, label: labels.get(file)! }
				: session ? { id: session, label: snapshot.sessions[session]! } : undefined;
			return { id: node.id, label: node.name, x: 0, y: 0, ...positions.get(node.id), source };
		}), snapshot.clusters, learnStates, visibleIds, t("terrain.otherRegion"));
	}, [layoutPositions, regionLayout, snapshot, historyGraph, filters.source, learnStates, visibleIds, fileSourceNames, t]);

	useEffect(() => {
		const direct = perspective || chainSelectOpen || (overviewMode === "auto" && (selectedId || normalizedQuery || routeVisual));
		rendererRef.current?.setOverview(direct ? "nodes" : overviewMode, visibleCount);
	}, [perspective, selectedId, normalizedQuery, routeVisual, chainSelectOpen, overviewMode, visibleCount, isEmpty]);

	// Feed #2 — settings: just marks the frame dirty. No rebuild, no
	// re-layout, no camera touch (the whole point of the new renderer).
	const deferredSettings = useDeferredValue(settings);
	useEffect(() => {
		rendererRef.current?.setSettings(deferredSettings);
	}, [deferredSettings, isEmpty]);

	// Feed #3 — visibility: hidden nodes drop out of rendering, picking,
	// hover, AND labels; edges drop when either endpoint is hidden.
	useEffect(() => {
		const pinned = selectedId && historyGraph.nodes.some(({ id }) => id === selectedId) && !visibleIds.has(selectedId);
		const routeIds = routeVisual?.nodes;
		rendererRef.current?.setVisible(!modeIds && !recentIds && (routeIds || pinned)
			? new Set([...visibleIds, ...(routeIds ?? []), ...(pinned ? [selectedId] : [])])
			: visibleIds);
		setHovered((hover) => (hover && visibleIds.has(hover.id) ? hover : null));
	}, [visibleIds, isEmpty, selectedId, historyGraph, routeVisual, modeIds, recentIds]);

	useEffect(() => {
		// The original Canvas renderer remains a flat map. The separate WebGL scene owns 3D.
		rendererRef.current?.setTerrain(terrain && !perspective, false, memoryWeakness);
		setHovered(null);
		setCtxNode(null);
	}, [terrain, perspective, memoryWeakness, isEmpty]);
	useEffect(() => {
		if (!snapshot || !returnContext.current) return;
		const { id: requested, view, focus } = returnContext.current;
		returnContext.current = null;
		const id = overview?.aliases?.[requested] ?? requested;
		const node = snapshot.nodes.find((node) => node.id === id);
		if (!node) return;
		setSelected({ node, sourceIds: snapshot.nodeSessions[id] ?? [] });
		if (view) rendererRef.current?.pulseNode(id);
		if (focus) requestAnimationFrame(() => {
			const mobile = Boolean(window.matchMedia?.("(max-width: 639px)")?.matches);
			rendererRef.current?.focusNode(id, mobile ? 0 : Math.min(376, (containerRef.current?.clientWidth ?? 0) * 0.42) + 12, mobile ? 200 : 0);
		});
	}, [snapshot, overview?.aliases]);
	useEffect(() => {
		if (!selectedId) return;
		const close = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || !isInteractionScopeEligible(containerRef.current, interactions)) return;
			setSelected(null);
		};
		window.addEventListener("keydown", close);
		return () => window.removeEventListener("keydown", close);
	}, [selectedId, interactions]);

	const selectedNodeId = selected?.node.id ?? null;
	const activeChainIds = useMemo(() => {
		if (!selectedNodeId) return highlightedIds;
		const ids = new Set(highlightedIds);
		for (const chain of historyGraph.chains) {
			if (chain.conclusion !== selectedNodeId && !chain.premises.includes(selectedNodeId)) continue;
			if (!visibleIds.has(chain.conclusion) || !chain.premises.every((id) => visibleIds.has(id))) continue;
			ids.add(chain.conclusion);
			for (const id of chain.premises) ids.add(id);
		}
		return ids;
	}, [selectedNodeId, highlightedIds, historyGraph, visibleIds]);
	useEffect(() => {
		rendererRef.current?.setHighlightedNodes(displayHighlights);
	}, [displayHighlights, isEmpty]);
	useEffect(() => {
		rendererRef.current?.setLabelPriorities(selectedNodeId, routeVisual ? null : query.trim() ? visibleIds : null, routeVisual?.nodes ?? activeChainIds);
	}, [selectedNodeId, query, visibleIds, activeChainIds, isEmpty, routeVisual]);
	useEffect(() => {
		rendererRef.current?.setRoute(routeVisual ? { ...routeVisual, current: stop ?? null } : null);
	}, [routeVisual, stop, isEmpty]);

	useEffect(() => {
		const renderer = rendererRef.current;
		if (!renderer || !snapshot) return;
		const states = new Map(snapshot.nodes.map((node) => [node.id, {
			level: elevations.get(node.id)?.level ?? 0,
			elevation: elevations.get(node.id)?.elevation ?? 0,
			learn: learnStates.get(node.id),
			retrievability: memories.get(node.id)?.retrievability,
			powered: recentIds?.has(node.id) ?? false,
		}]));
		for (const chain of historyGraph.chains) {
			states.set(chain.id, {
				level: elevations.get(chain.conclusion)!.level,
				elevation: (Math.max(...chain.premises.map((id) => elevations.get(id)!.elevation))
					+ elevations.get(chain.conclusion)!.elevation) / 2,
				learn: undefined,
				retrievability: undefined,
				powered: recentIds
					? recentIds.has(chain.conclusion) && chain.premises.every((id) => recentIds.has(id))
					: learnStates.get(chain.conclusion)?.stage === "lit"
						&& chain.premises.every((id) => learnStates.get(id)?.stage === "lit"),
			});
		}
		renderer.setNodeTerrain(states);
		renderer.setEdges(temporalEdges);
	}, [snapshot, historyGraph, temporalEdges, elevations, learnStates, memories, isEmpty, recentIds]);

	useEffect(() => {
		rendererRef.current?.setRegionView(regionView);
	}, [regionView, isEmpty]);

	useEffect(() => {
		rendererRef.current?.setAnalogyDisplay(showAnalogies, selectedAnalogy?.id ?? null);
	}, [showAnalogies, selectedAnalogy?.id, isEmpty]);

	// Feed #4 — region tuning. `isEmpty` in the deps (same as Feed #2):
	// the settings fetch resolves BEFORE the snapshot creates the renderer,
	// so the load-time run hits a null renderer and would never re-fire —
	// the renderer would silently keep the default tuning forever.
	useEffect(() => {
		rendererRef.current?.setRegionTuning(regionTuning);
	}, [regionTuning, isEmpty]);

	// Feed #5 — apply the initial knobs without moving the saved map.
	// Deliberate changes after mounting still reshape it.
	useEffect(() => {
		rendererRef.current?.setPhysicsTuning(physicsTuning);
	}, [physicsTuning, isEmpty]);

	const spaceInput = useMemo<SpaceInput | null>(() => {
		if (!snapshot || !paperSpace) return null;
		const plates = plateByNodeId(snapshot.regions);
		const continents = continentByNodeId(snapshot.regions);
		const pointOf = (id: string) => snapshot.positions?.[id] ?? posRef.current?.get(id);
		return {
			nodes: snapshot.propositions.flatMap((node) => {
				const point = pointOf(node.id);
				const sourceId = node.provenance[0]?.chatId ?? snapshot.nodeSessions[node.id]?.[0];
				return point ? [{
					id: node.id,
					name: node.name,
					createdAt: node.createdAt,
					point,
					plate: plates.get(node.id)?.id,
					continent: continents.get(node.id)?.id,
					sourceId,
				}] : [];
			}),
			chains: snapshot.chains.map(({ id, premises, conclusion }) => ({ id, premises, conclusion, point: pointOf(id) })),
			regions: [
				...(snapshot.regions?.continents ?? []).map(({ id, label, members }) => ({ id, name: label, members, kind: "continent" as const })),
				...(snapshot.regions?.plates ?? []).map(({ id, label, members }) => ({ id, name: label, members, kind: "plate" as const })),
			],
			bridges: snapshot.analogies ?? [],
		};
	}, [snapshot, paperSpace]);
	const hasPaperGraph = !!snapshot?.propositions.length;
	useEffect(() => {
		if (hasPaperGraph) void loadGraphPaperSpace().catch(console.error);
	}, [hasPaperGraph]);
	const paperActive = useMemo(() => new Set(historyGraph.nodes.map(({ id }) => id)), [historyGraph.nodes]);
	const paperBirths = useMemo(() => new Map(spaceInput?.nodes.flatMap(({ id, createdAt }) => {
		const time = Date.parse(createdAt);
		return Number.isFinite(time) ? [[id, time] as const] : [];
	})), [spaceInput]);
	const paperSources = useMemo(() => new Map(snapshot?.propositions.flatMap(({ id, provenance }) => {
		const source = provenance[0]?.chatId ?? snapshot.nodeSessions[id]?.[0];
		return source ? [[id, source] as const] : [];
	})), [snapshot]);
	const paperSourceLabels = useMemo(() => {
		const labels = new Map<string, string>();
		if (!snapshot) return labels;
		for (const [id, title] of Object.entries(snapshot.sessions)) labels.set(id, displayTitle(title));
		for (const [id, filePath] of Object.entries(snapshot.fileSources)) labels.set(id, fileSourceNames?.[id] ?? filePathLabel(filePath));
		return labels;
	}, [snapshot, fileSourceNames]);
	const paperMemory = useMemo(() => new Map(historyGraph.nodes.map(({ id }) => [id, nodeMemoryBand(id)])), [historyGraph.nodes, nodeMemoryBand]);
	const paperWeakPremises = useMemo(() => new Set(historyGraph.nodes.filter(({ id }) => {
		const item = memories.get(id);
		return !item || !item.reps || item.state === "new" || item.state === "relearning" || item.routing === "teaching"
			|| item.retrievability === undefined || item.retrievability < 0.85;
	}).map(({ id }) => id)), [historyGraph.nodes, memories]);
	const [reviewDueIds, setReviewDueIds] = useState<ReadonlySet<string> | null>(null);
	useEffect(() => {
		if (!paperSpace || viewingHistory) return;
		const request = new AbortController();
		void requestGraphData<{ dueReviews?: { id: string }[]; dueNew?: { id: string }[] }>(`/api/review?locale=${locale}`, request.signal)
			.then((data) => {
				if (request.signal.aborted) return;
				const ids = new Set<string>();
				for (const item of data.dueReviews ?? []) ids.add(item.id);
				for (const item of data.dueNew ?? []) ids.add(item.id);
				setReviewDueIds(ids);
			})
			.catch(() => { /* fallback to liveMemories when review endpoint is unavailable */ });
		return () => request.abort();
	}, [paperSpace, viewingHistory, locale, refreshTick]);
	const spaceDue = useMemo(() => {
		if (viewingHistory || !paperSpace) return [];
		const matched = reviewDueIds !== null
			? historyGraph.nodes.filter(({ id }) => reviewDueIds.has(id))
			: historyGraph.nodes.filter(({ id }) => {
				const memory = liveMemories.get(id);
				return memory && memory.reps > 0 && memory.routing !== "teaching" && Date.parse(memory.due) <= present;
			});
		return matched.sort((a, b) => (liveMemories.get(a.id)?.retrievability ?? 1) - (liveMemories.get(b.id)?.retrievability ?? 1));
	}, [historyGraph.nodes, liveMemories, paperSpace, present, reviewDueIds, viewingHistory]);
	const spaceDueIds = useMemo(() => new Set(spaceDue.map(({ id }) => id)), [spaceDue]);
	const priorOverview = useRef(overview);
	useEffect(() => {
		const prior = priorOverview.current;
		priorOverview.current = overview;
		if (!prior || !overview || prior === overview || viewingHistory || !paperSpace || spaceShape !== "brain") return;
		const reviews = new Set(Object.entries(overview.memories).filter(([id, memory]) => memory.lastReview &&
			Date.parse(memory.lastReview) > Date.parse(prior.memories[id]?.lastReview ?? new Date(prior.at).toISOString())).map(([id]) => id));
		const lessons = new Set(Object.entries(overview.activity ?? {}).filter(([id, time]) => time > prior.at && !reviews.has(id)).map(([id]) => id));
		if (reviews.size || lessons.size) setSpaceBeat({ at: overview.at, began: performance.now(), duration: 1250, nodeIds: new Set(), reviews, lessons });
	}, [overview, viewingHistory, paperSpace, spaceShape]);
	const replaySpaceBeat = (time: number, events: readonly GraphHistoryEvent[], duration: number) => {
		setHistoricalTime(time >= present ? null : time);
		setHighlightedEvent(events.at(-1) ?? null);
		const reviews = new Set(events.filter(({ kind, subkind }) => kind === "review" && subkind !== "epistemic").flatMap(({ nodeIds }) => nodeIds));
		const lessons = new Set(events.filter(({ kind, subkind }) => kind === "session" && subkind === "teaching").flatMap(({ nodeIds }) => nodeIds));
		const nodeIds = new Set(events.filter(({ kind }) => kind === "extraction").flatMap((event) => {
			const ids = event.nodeIds.filter((id) => paperBirths.get(id) === time);
			const session = event.chatId ? snapshot?.terrain.sessions[event.chatId] : undefined;
			if (session && session.kind !== "practice") {
				for (const id of ids) lessons.add(id);
			}
			return ids;
		}));
		setSpaceBeat({ at: time, began: performance.now(), duration, nodeIds, reviews, lessons });
	};
	const paint = useMemo<SpacePaint>(() => ({ selected: selectedId ?? null, visible: visibleIds, highlighted: displayHighlights,
		active: paperActive, states: learnStates, memory: paperMemory, weakPremises: paperWeakPremises,
		activity: overview?.activity ?? {}, births: paperBirths, sources: paperSources, sourceLabels: paperSourceLabels, chains: historyGraph.chains, at,
		beat: spaceBeat, due: viewingHistory ? undefined : spaceDueIds, ink: spaceInk, analogies: showAnalogies, dark: resolvedMode === "dark",
	}), [selectedId, visibleIds, displayHighlights, paperActive, learnStates, paperMemory, paperWeakPremises,
		overview?.activity, paperBirths, paperSources, paperSourceLabels, historyGraph.chains, at, spaceBeat, viewingHistory, spaceDueIds, spaceInk, showAnalogies, resolvedMode]);
	const selectSpaceNode = (id: string | null) => {
		setSpaceArea([]);
		setCtxNode(null);
		setSelectedAnalogy(null);
		const node = id ? snapshot?.nodes.find((candidate) => candidate.id === id) : undefined;
		setSelected(node && snapshot ? { node, sourceIds: snapshot.nodeSessions[node.id] ?? [] } : null);
	};
	const searchMatches = paperSpace && normalizedQuery ? historyGraph.nodes.filter(({ id }) => visibleIds.has(id)).sort((a, b) =>
		Number(b.name.toLowerCase() === normalizedQuery) - Number(a.name.toLowerCase() === normalizedQuery)
		|| Number(b.name.toLowerCase().startsWith(normalizedQuery)) - Number(a.name.toLowerCase().startsWith(normalizedQuery))
		|| a.name.length - b.name.length) : [];
	const flyToSearchResult = (id: string) => {
		selectSpaceNode(id);
		if (selectedId === id) setSpaceFocus({ id });
		setSearchClosed(true);
	};
	const areaLearning = paperSpace && spaceShape === "mountain" && spaceArea.length && !viewingHistory
		? spaceArea.flatMap((id) => {
			const node = routeNodesById.get(id);
			return node ? [{ id, name: node.name, statement: node.statement }] : [];
		}).sort((a, b) => Number(learnStates.get(b.id)?.stage === "frontier") - Number(learnStates.get(a.id)?.stage === "frontier")
			|| (elevations.get(a.id)?.level ?? 0) - (elevations.get(b.id)?.level ?? 0)) : [];
	const selectedSourceHref = (() => {
		if (!paperSpace || !selected || !selectedDetail || !snapshot) return undefined;
		const anchor = selectedDetail.sourceAnchors?.[0];
		if (anchor) return graphAnchorHref(anchor, selected.node.id);
		const lesson = selectedDetail.node.provenance.find(({ chatId, messageId }) => messageId && Object.hasOwn(snapshot.sessions, chatId));
		if (lesson) return propositionSessionHref(selectedDetail.node, lesson.chatId);
		const file = selected.sourceIds.find((id) => selectedDetail.readableSourceIds?.includes(id));
		if (file && snapshot.fileSources[file]) return `/read?filePath=${encodeURIComponent(snapshot.fileSources[file])}`;
		const session = selected.sourceIds.find((id) => Object.hasOwn(snapshot.sessions, id));
		return session ? propositionSessionHref(selectedDetail.node, session) : undefined;
	})();

	const neighbors = selectedId ? graphNeighbors(historyGraph.chains, selectedId) : null;
	const jumpToNeighbor = (id: string) => {
		const node = routeNodesById.get(id);
		if (!node || !snapshot) return;
		setSelectedAnalogy(null);
		setSelected({ node, sourceIds: snapshot.nodeSessions[id] ?? [] });
		if (perspective && !paperSpace) setPerspective(false);
		if (routeVisual?.nodes.has(id)) {
			setRouteView((current) => current && { ...current, stop: id, list: false });
			setNextChoice(0);
		} else if (routeView?.list) {
			setRouteView({ ...routeView, list: false });
		}
		const mobile = window.matchMedia?.("(max-width: 639px)").matches;
		if (!paperSpace) rendererRef.current?.focusNode(id, mobile ? 0 : Math.min(376, (containerRef.current?.clientWidth ?? 0) * 0.42) + 12, mobile ? 200 : 0);
	};

	const boundsOfMembers = useCallback((members: readonly string[]) => {
		const pos = posRef.current;
		if (!pos) return null;
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const id of members) {
			const pt = pos.get(id);
			if (!pt) continue;
			if (pt.x < minX) minX = pt.x;
			if (pt.x > maxX) maxX = pt.x;
			if (pt.y < minY) minY = pt.y;
			if (pt.y > maxY) maxY = pt.y;
		}
		return minX <= maxX ? { minX, maxX, minY, maxY } : null;
	}, []);

	const focusContinent = useCallback((cont: GraphContinent) => {
		const bounds = boundsOfMembers(cont.members);
		if (bounds) rendererRef.current?.focusBounds(bounds, { pad: 96 });
	}, [boundsOfMembers]);

	const focusPlate = useCallback((plate: GraphPlate) => {
		const bounds = boundsOfMembers(plate.members);
		if (bounds) rendererRef.current?.focusBounds(bounds, { minZoomRatio: 2.0, pad: 80 });
	}, [boundsOfMembers]);

	const focusSourceRegion = useCallback((sourceId: string) => {
		const src = snapshot?.regions?.sources.find((s) => s.id === sourceId);
		const bounds = src ? boundsOfMembers(src.members) : null;
		if (bounds) rendererRef.current?.focusBounds(bounds, { pad: 88 });
	}, [snapshot?.regions?.sources, boundsOfMembers]);

	const focusAnalogyBridge = useCallback((bridge: GraphAnalogyBridge) => {
		setSelected(null);
		setSelectedAnalogy(bridge);
		setShowAnalogies(true);
		const bounds = boundsOfMembers([bridge.from, bridge.to]);
		if (bounds) rendererRef.current?.focusBounds(bounds, { pad: 150 });
	}, [boundsOfMembers]);

	const discoverAnalogiesNow = useCallback(async () => {
		if (discoveringAnalogies) return;
		setDiscoveringAnalogies(true);
		setAnalogyError(undefined);
		try {
			const res = await fetch("/api/graph/analogies", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "discover", locale, save: true }),
			});
			if (!res.ok) throw await sourceResponseError(res);
			setRefreshTick((tick) => tick + 1);
		} catch (err) {
			setAnalogyError(err instanceof Error ? err.message : String(err));
		} finally {
			setDiscoveringAnalogies(false);
		}
	}, [discoveringAnalogies, locale]);

	const renameRegionsNow = useCallback(async () => {
		if (renamingRegions) return;
		setRenamingRegions(true);
		setAnalogyError(undefined);
		try {
			const res = await fetch("/api/graph/analogies", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "rename-regions", locale }),
			});
			if (!res.ok) throw await sourceResponseError(res);
			setRefreshTick((tick) => tick + 1);
		} catch (err) {
			setAnalogyError(err instanceof Error ? err.message : String(err));
		} finally {
			setRenamingRegions(false);
		}
	}, [renamingRegions, locale]);

	const removeAnalogyBridge = useCallback(async (id: string) => {
		try {
			const res = await fetch(`/api/graph/analogies?id=${encodeURIComponent(id)}`, { method: "DELETE" });
			if (!res.ok) throw await sourceResponseError(res);
			setSelectedAnalogy((cur) => (cur?.id === id ? null : cur));
			setRefreshTick((tick) => tick + 1);
		} catch (err) {
			setAnalogyError(err instanceof Error ? err.message : String(err));
		}
	}, []);

	const nodeNameById = useMemo(() => new Map((snapshot?.propositions ?? []).map((n) => [n.id, n.name])), [snapshot?.propositions]);
	const continentById = useMemo(() => new Map((snapshot?.regions?.continents ?? []).map((c) => [c.id, c])), [snapshot?.regions?.continents]);
	const nodeContinentMap = useMemo(() => continentByNodeId(snapshot?.regions), [snapshot?.regions]);
	const selectedNodeAnalogies = useMemo(() => {
		if (!selectedId || !snapshot?.analogies?.length) return [];
		return snapshot.analogies.filter((b) => b.from === selectedId || b.to === selectedId);
	}, [selectedId, snapshot?.analogies]);

	const changeKnown = async (id: string) => {
		if (pendingKnown.has(id)) return;
		const known = !knownIds.has(id);
		setKnownError(false);
		setPendingKnown((waiting) => new Map(waiting).set(id, known));
		try {
			await setGraphNodeKnown(id, known);
			setOverview((current) => {
				if (!current) return current;
				const ids = new Set(current.selfKnownIds);
				if (known) ids.add(id);
				else ids.delete(id);
				return { ...current, selfKnownIds: [...ids] };
			});
			setRefreshTick((tick) => tick + 1);
		} catch {
			setKnownError(true);
		} finally {
			setPendingKnown((waiting) => {
				const update = new Map(waiting);
				update.delete(id);
				return update;
			});
		}
	};
	const planRoute = (id: string, source?: string) => {
		const plan = computeGraphRoute(id, source ? nodesBySource.get(source) ?? [] : historyGraph.nodes, historyGraph.chains, learnStates, knownIds);
		setConclusionSource(undefined);
		setNextChoice(0);
		if (plan.full.length <= 1) {
			setRouteView(undefined);
			setBaseNotice(id);
			jumpToNeighbor(id);
			return;
		}
		setBaseNotice(undefined);
		setPerspective(false);
		setSelected(null);
		setShowSkipped(false);
		setRouteView({ target: id, source, stop: null, list: false });
		rendererRef.current?.fitRoute(new Set(plan.full));
	};
	const changeView = (mode: GraphMode) => {
		setGraphMode(mode);
		if (mode === "tree") setTreeRoot(selectedId);
		setConclusionSource(mode === "sources" ? modeSource : undefined);
		setRefactorPanel(null);
	};
	const refreshRefactor = (focus?: string) => {
		if (focus) returnContext.current = { id: focus, view: null };
		else setSelected(null);
		setRefreshTick((tick) => tick + 1);
	};
	const openConclusionMap = (id: string) => {
		setConclusionSource(id);
		setSelected(null);
	};
	const featuredTarget = conclusionMap?.featured[0] ?? conclusionMap?.isolated[0];
	const featuredWalk = useMemo(() => featuredTarget && conclusionSource ? computeGraphRoute(
		featuredTarget, nodesBySource.get(conclusionSource) ?? [], historyGraph.chains, learnStates, knownIds,
	).full : [], [featuredTarget, conclusionSource, nodesBySource, historyGraph.chains, learnStates, knownIds]);
	const listOpen = !!targetNode && !!routeView?.list;
	const drawerOpen = !showRegions && !listOpen && !!selected && routeNodesById.has(selected.node.id);
	const routeButton = "min-h-11 shrink-0 rounded-md px-2.5 text-xs font-medium hover:bg-accent disabled:opacity-60";
	const routePosition = route && route.stations.length > 0
		? t("graph.route.position", { n: position, total: route.stations.length }) : t("graph.route.complete");
	const nextReason = recommendation?.reason === "route" ? routePosition
		: recommendation?.reason === "review" ? recommendation.covered
			? t("graph.route.covered", { n: recommendation.covered }) : t("graph.route.review")
		: recommendation?.reason === "source" ? t("graph.route.source", { name: recommendation.source ?? "" })
		: t("graph.route.frontier");
	const nextCapsule = recommendation ? <div data-testid="graph-next-step" data-graph-label-obstacle className="lh-no-drag flex min-w-0 items-center rounded-xl border bg-card shadow-sm">
		<button type="button" className="min-h-11 min-w-0 flex-1 rounded-l-xl px-3 py-1.5 text-left hover:bg-accent"
			onClick={() => jumpToNeighbor(recommendation.id)}>
			<span className="block wrap-anywhere text-xs font-semibold text-primary md:truncate" title={routeNodesById.get(recommendation.id)?.name}>
				{t("graph.route.next", { name: routeNodesById.get(recommendation.id)?.name ?? "" })}
			</span>
			<span className="block wrap-anywhere text-xs text-muted-foreground md:truncate" title={nextReason}>{nextReason}</span>
		</button>
		{nextSteps.length > 1 && <button type="button" className={routeButton}
			onClick={() => setNextChoice((choice) => (choice + 1) % nextSteps.length)}>{t("graph.route.another")}</button>}
	</div> : !viewingHistory && <div data-graph-label-obstacle className="rounded-xl border bg-card px-3 py-2 text-xs text-muted-foreground">{t("graph.route.noNext")}</div>;
	const focused = graphMode !== "map" || !!targetNode || !!conclusionSource;
	const mobileGraphActive = !quietOnMobile || focused || !!selectedId;
	const modeControls = {
		mode: graphMode, footprint, onMode: changeView, onFootprint: setFootprint,
		onEdit: viewingHistory ? undefined : () => { setToolsOpen(false); setRefactorPanel("edit"); },
		onAI: viewingHistory ? undefined : () => { setToolsOpen(false); setRefactorPanel("ai"); },
	};
	const pipelineStatus = (run: typeof pipelineRuns[number]) => <div key={run.id} data-testid="graph-index-status"
		className="flex min-w-0 max-w-full items-center gap-2 rounded-full border bg-card/85 px-3 py-1.5 text-xs text-muted-foreground shadow-sm md:shadow-lg md:backdrop-blur">
		<Loader2Icon className="size-3.5 shrink-0 animate-spin" />
		<span className="shrink-0 capitalize">{t(({ queued: "graph.phase.queued", extracting: "graph.phase.extracting", waiting: "graph.phase.waiting", auditing: "graph.phase.auditing", merging: "graph.phase.merging" } as const)[run.phase])}</span>
		<span className="min-w-0 max-w-48 truncate text-foreground" title={run.title}>{run.title}</span>
		<span className="shrink-0 tabular-nums">{t("graph.seconds", { n: Math.max(0, Math.round((Date.now() - run.startedAt) / 1000)) })}</span>
	</div>;
	const mobileStatus = pipelineRuns[0] && pipelineStatus(pipelineRuns[0]);
	const showMobileRegions = !toolsOpen && !targetNode && !conclusionMap && !refactorPanel && graphMode !== "tree";
	const graphNotices = <>
		{sourceDirectoryFailure && <p role="alert" data-testid="graph-source-directory-error" className="max-w-full whitespace-pre-wrap break-words rounded-lg border bg-card px-3 py-2 text-xs text-destructive">{sourceDirectoryFailure}</p>}
		{deleteFailure && <p role="alert" className="rounded-lg border bg-card px-3 py-2 text-xs text-destructive">{deleteFailure}</p>}
		{analogyError && <p role="alert" className="max-w-full whitespace-pre-wrap break-words rounded-lg border bg-card px-3 py-2 text-xs text-destructive">{analogyError}</p>}
		<NotesImportErrors errors={notesImport.errors} />
		<NotesImportNotices notices={notesImport.notices} />
	</>;

	const spaceJourney = (node: { id: string; name: string }, href: string) => graphChatHref(href, node, {
		query, filters, folders: [...folderSelection], terrain, perspective,
		space: paperSpace ? { shape: spaceShape, ink: spaceInk } : undefined,
		camera: rendererRef.current?.getCamera() ?? null,
		route: route && targetNode && routeView && routeVisual?.nodes.has(node.id)
			? { ...routeView, position, total: route.stations.length, next: nextStop && nextStop !== node.id ? nextStop : undefined } : undefined,
	});

	return (
		<div className="lh-graph-layout relative h-full w-full" data-graph-focused={focused} data-mobile-graph-active={mobileGraphActive}>
			<GraphViewModes {...modeControls} />
			{indexStatusSlot && !mobileGraphActive && mobileStatus && createPortal(mobileStatus, indexStatusSlot)}
			{graphMode === "tree" && <GraphPathTree nodes={historyGraph.nodes} levels={levels} visible={visibleIds}
				chains={historyGraph.chains} root={modeRoot} onSelect={(id) => { setTreeRoot(modeRoot); jumpToNeighbor(id); }} />}
			{graphMode === "local" && !selectedId && <p className="pointer-events-none absolute inset-x-4 top-40 z-20 text-center text-sm text-muted-foreground">{t("graph.refactor.pickNode")}</p>}
			<GraphRefactor active={refactorPanel} selected={selectedId?.startsWith("arg_") ? undefined : selectedDetail?.node ?? selected?.node}
				nodes={historyGraph.nodes} revision={liveSnapshot} onClose={() => setRefactorPanel(null)} onUpdated={refreshRefactor} />
			{isEmpty ? (
				// The empty graph keeps the first action clear without zero-valued statistics.
				<div className="lh-graph-stage-slot flex h-full w-full items-center justify-center px-4">
					<div className="flex flex-col items-center gap-3 text-center text-muted-foreground">
						<WaypointsIcon className="size-10 opacity-40" strokeWidth={1.25} />
						<div className="text-lg font-medium text-foreground">{t("graph.knowledge.graph")}</div>
						<div className="max-w-sm text-sm">
							<p>{t("graph.start.a.session.to.begin.learning")}</p>
							<p className="mt-1 text-xs">{t("graph.attach.your.material.with.the.paperclip.or.drag.and.drop")}</p>
						</div>
					</div>
				</div>
			) : (
				<div ref={containerRef} className="lh-graph-stage-slot relative h-full w-full">
					<div className="pointer-events-none absolute inset-0" hidden={perspective}>
						<canvas ref={backdropRef} className="absolute inset-0 h-full w-full" aria-hidden="true" />
						<canvas ref={gpuRef} className="absolute inset-0 h-full w-full transition-opacity duration-150 motion-reduce:transition-none" aria-hidden="true" data-testid="graph-gpu" />
					</div>
					<canvas ref={canvasRef} className="relative block h-full w-full touch-none transition-opacity duration-150 motion-reduce:transition-none" data-testid="graph-stage"
						style={perspective ? { visibility: "hidden", pointerEvents: "none" } : undefined}
						aria-hidden={perspective || undefined} aria-label={t("graph.knowledge.graph")} />
					{!perspective && !showRegions && !viewingHistory && !selectedId && snapshot?.regions && snapshot.regions.continents.length > 0 && (
						<GraphRegionSidebar
							regions={snapshot.regions}
							analogies={snapshot.analogies ?? []}
							regionView={regionView}
							onRegionView={setRegionView}
							regionFilter={regionFilter}
							onRegionFilter={setRegionFilter}
							showAnalogies={showAnalogies}
							onShowAnalogies={setShowAnalogies}
							selectedAnalogyId={selectedAnalogy?.id ?? null}
							onSelectAnalogy={focusAnalogyBridge}
							onFocusContinent={focusContinent}
							onFocusPlate={focusPlate}
							onFocusSource={focusSourceRegion}
							onDiscoverAnalogies={() => void discoverAnalogiesNow()}
							discoveringAnalogies={discoveringAnalogies}
							onRenameRegions={() => void renameRegionsNow()}
							renamingRegions={renamingRegions}
							nodeNameById={nodeNameById}
							onAnalogiesChanged={() => setRefreshTick((tick) => tick + 1)}
						/>
					)}
					{selectedAnalogy && !perspective && !showRegions && (
						<AnalogyBridgeCard
							bridge={selectedAnalogy}
							fromNode={routeNodesById.get(selectedAnalogy.from)}
							toNode={routeNodesById.get(selectedAnalogy.to)}
							fromContinent={
								(selectedAnalogy.fromContinentId ? continentById.get(selectedAnalogy.fromContinentId) : undefined)
								?? nodeContinentMap.get(selectedAnalogy.from)
							}
							toContinent={
								(selectedAnalogy.toContinentId ? continentById.get(selectedAnalogy.toContinentId) : undefined)
								?? nodeContinentMap.get(selectedAnalogy.to)
							}
							onJumpNode={jumpToNeighbor}
							onDelete={!viewingHistory ? (id) => void removeAnalogyBridge(id) : undefined}
							onClose={() => setSelectedAnalogy(null)}
						/>
					)}
					{!perspective && <div className={`lh-graph-regions lh-no-drag pointer-events-none absolute inset-x-4 top-2 bottom-2 flex items-center transition-opacity duration-150 motion-reduce:transition-none md:top-16 md:bottom-48 md:z-[9] ${showMobileRegions ? "" : "max-md:hidden"} ${showRegions ? "opacity-100" : "opacity-0"}`}
						inert={!showRegions} aria-hidden={!showRegions}>
						<div role="region" aria-label={t("terrain.regionOverview")} data-testid="graph-region-overview"
							className="mx-auto grid max-h-full w-full max-w-4xl grid-cols-2 content-start gap-2 overflow-y-auto p-1 sm:grid-cols-3 lg:grid-cols-4">
							{regions.map((region) => {
								const sourceId = region.id.startsWith("source:") ? region.id.slice(7) : undefined;
								const isFile = sourceId !== undefined && snapshot?.fileSources[sourceId] !== undefined;
								const focusRegion = () => {
									setOverviewMode("auto");
									rendererRef.current?.focusRegion(region.bounds);
								};
								return <div key={region.id} className={`${showRegions ? "pointer-events-auto" : ""} min-w-0 rounded-xl border bg-card px-3 py-1.5 text-left shadow-sm sm:py-2.5`}>
								{isFile && <Link href={sourceStudyHref(sourceId)} prefetch={false} title={region.label} className="block truncate rounded-sm text-sm font-medium hover:underline">{region.label}</Link>}
								<button type="button" data-testid="graph-region" aria-label={region.label} onClick={focusRegion}
									className="block w-full rounded-sm text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
								{!isFile && <span title={region.label} className="block truncate text-sm font-medium">{region.label}</span>}
								<span className="mt-1 flex flex-wrap justify-between gap-x-2 text-xs tabular-nums text-muted-foreground">
									<span>{t("terrain.regionPoints", { n: region.count })}</span>
									<span className={region.due ? "text-warning" : undefined}>{t("terrain.regionDue", { n: region.due })}</span>
								</span>
								<span role="meter" aria-label={t("terrain.regionMastery")} aria-valuemin={0} aria-valuemax={100}
									aria-valuenow={Math.round(region.mastery * 100)} className="mt-1 block h-1 overflow-hidden rounded-full bg-muted sm:mt-2">
									<span className="block h-full rounded-full bg-primary" style={{ width: `${region.mastery * 100}%` }} />
								</span>
								</button></div>;
							})}
						</div>
					</div>}
					{!perspective && !showRegions && !isEmpty && (
						<button
							type="button"
							data-testid="graph-2d-reset"
							onClick={() => rendererRef.current?.fit()}
							title="回全图"
							aria-label="回全图"
							className={`lh-no-drag absolute right-3 z-20 inline-flex h-9 items-center gap-1.5 rounded-xl border bg-card/90 px-2.5 text-xs font-medium text-foreground shadow-sm backdrop-blur transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${terrain ? "bottom-4" : "bottom-24 md:bottom-4"}`}
						>
							<Maximize2Icon className="size-3.5 shrink-0" aria-hidden="true" />
							<span>回全图</span>
						</button>
					)}
					{perspective && spaceInput && <div className="absolute inset-0" data-testid="graph-space-container">
						<GraphPaperSpace input={spaceInput} worker={paperWorker} workerError={paperWorkerError}
							onRetry={() => setPaperRetryKey((n) => n + 1)}
							paint={paint} shape={spaceShape} focus={spaceFocus} camera={paperCamera}
							onShape={setSpaceShape} onInk={setSpaceInk} onSelect={selectSpaceNode} onUnavailable={() => setPerspective(false)}
							viewingHistory={viewingHistory} due={spaceDue} withJourney={spaceJourney}
							onArea={(ids) => { setSelected(null); setSpaceArea(ids); }}
							onContext={(id, anchor) => {
								const node = snapshot!.nodes.find((candidate) => candidate.id === id);
								setCtxNode(node ? { id, name: node.name, ...anchor } : null);
							}} />
						{areaLearning.length > 0 && <div className="lh-no-drag absolute left-3 top-28 z-20 space-y-2 rounded-lg border bg-card p-2 text-xs shadow-sm">
							<div className="flex items-center justify-between gap-3">选中 {areaLearning.length} 个知识点
								<button type="button" onClick={() => setSpaceArea([])} aria-label="清除框选" className="px-1">×</button>
							</div>
							<NodeLearningActions selected={areaLearning} fromMap />
						</div>}
					</div>}
					{visibleCount === 0 && <p className="pointer-events-none absolute inset-x-4 top-1/2 text-center text-sm text-muted-foreground">
						{t("terrain.noMatches")}
					</p>}
					{hovered && visibleIds.has(hovered.id) && !selected && <div role="tooltip"
						className="pointer-events-none absolute z-10 max-w-60 rounded-md border bg-card px-3 py-2 text-xs shadow-sm"
						style={{ left: Math.max(8, Math.min(hovered.x + 12, (containerRef.current?.clientWidth ?? 300) - 248)),
							top: Math.max(8, hovered.y - 68) }}>
						<div className="font-medium">{snapshot!.nodes.find((node) => node.id === hovered.id)!.name}</div>
						<div className="mt-1 text-muted-foreground">
							{elevations.get(hovered.id)!.level === 0 ? t("terrain.foundation")
								: t("terrain.layer", { n: elevations.get(hovered.id)!.level })}
							{" · "}{t(`terrain.${nodeMemoryBand(hovered.id)}`)}
						</div>
					</div>}
					{/* The context menu's anchor: a zero-size point at the
					    right-click position (canvas-relative == container-relative,
					    the canvas fills this div). */}
					{ctxNode !== null && (
						<div
							ref={ctxAnchorRef}
							style={{ position: "absolute", left: ctxNode.x, top: ctxNode.y, width: 0, height: 0 }}
						/>
					)}
				</div>
			)}

			{/* The node context menu (node interlude): Delete is its one action
			    (the same MenuShell discipline as the sidebar's session menu —
			    placement, focus, arrow cycling; the dismissal effect above owns
			    the contract). */}
			{ctxNode !== null && !viewingHistory && (
				<MenuShell
					anchorRef={ctxAnchorRef}
					onClose={() => { setCtxNode(null); return "closed"; }}
					testid="node-context-menu"
					preferredSide="down"
					menuClass="flex w-fit flex-col gap-0.5 rounded-xl border bg-card p-2 text-xs shadow-xl"
				>
					<button
						type="button"
						data-testid="ctx-node-delete"
						onClick={() => {
							void deleteNodes([ctxNode.id]);
							setCtxNode(null);
						}}
						className="flex items-center rounded-lg px-2.5 py-1.5 text-left text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground"
					>
						{t("graph.delete")}
					</button>
				</MenuShell>
			)}

			<div className="hidden md:contents"><PluginGraphActions /></div>

			{/* One compact row on mobile. Desktop keeps its floating action band. */}
			<div ref={toolsRootRef} className="lh-graph-top md:contents">
				<div data-testid="graph-mobile-toolbar" className="flex min-w-0 items-center gap-2 pb-2 pl-12 md:hidden">
					{!isEmpty ? <label className="relative min-w-0 flex-1">
						<SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
						<input type="search" aria-label={t("graph.search.nodes")} placeholder={t("graph.search.nodes2")}
							value={query} onChange={(event) => changeQuery(event.target.value)}
							onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing && searchMatches[0]) flyToSearchResult(searchMatches[0].id); }}
							className="h-11 w-full min-w-0 rounded-lg border bg-card pr-2 pl-8 text-base outline-none focus:border-ring" />
					</label> : <span className="flex-1" />}
					<GraphViewSelect mode={graphMode} onMode={changeView} />
					<button ref={toolsButtonRef} type="button" data-testid="graph-mobile-tools-toggle" aria-expanded={toolsOpen}
						aria-controls={toolsId} onClick={() => setToolsOpen((open) => !open)}
						className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg border bg-card px-2 text-sm aria-expanded:bg-accent">
						<SlidersHorizontalIcon className="size-4" aria-hidden="true" />{t("graph.mobileTools")}
					</button>
				</div>
				{mobileStatus && <div className="pb-2 md:hidden">{mobileStatus}</div>}
				<div className="lh-no-drag lh-wco-floating md:pointer-events-none md:absolute md:right-2 md:top-2 md:z-[35] md:flex md:max-w-[calc(100%-5.5rem)] md:flex-col md:items-end md:gap-2">
				{/* z-20 (2026-09-20): the row paints above the cost number below
				    it — without this, the later-in-DOM cost control layered over
				    the settings/coverage dropdowns (owner report), still hoverable
				    and clickable on top of them. The row is a stacking context, so
				    its open dropdowns cover the number; clicks land on the panel. */}
				<div id={toolsId} data-testid="graph-tools-panel" className={`lh-graph-tools pointer-events-auto min-w-0 md:relative md:z-20 md:flex md:w-full md:items-start md:gap-2 ${toolsOpen ? "" : "max-md:hidden"}`}>
					<div className="md:hidden"><GraphViewModes {...modeControls} toolsOnly /></div>
					{/* The actions row (empty-graph chrome wave, owner 2026-09-25):
					    Import Notes always — the empty graph's entry point; search +
					    settings only when nodes exist, fading in on their mount. */}
					{folderFilterSlot && !isEmpty && organization && createPortal(
						<GraphFolderFilterControl organization={organization} listed={listedFolders}
							selected={folderSelection} onChange={setFolderSelection} />,
						folderFilterSlot,
					)}
					<div className="lh-graph-tool-actions">
						{!isEmpty && organization && <div className="md:hidden">
							<GraphFolderFilterControl organization={organization} listed={listedFolders} selected={folderSelection} onChange={setFolderSelection} />
						</div>}
						<GraphChromeRow
							isEmpty={isEmpty}
							query={query}
							onQuery={changeQuery}
							onSearch={(index = 0) => { const target = searchMatches[index] ?? searchMatches[0]; if (target) flyToSearchResult(target.id); }}
							searchChoices={searchClosed ? undefined : searchMatches.map(({ id, name }) => ({ id, name, select: () => flyToSearchResult(id) }))}
							noMatch={snapshot !== null && visibleIds.size === 0 && matchingIds !== undefined}
							importing={importing}
							searchInputRef={searchInputRef}
							onImportFiles={onImportFiles}
							settings={settings}
							changeSettings={changeSettings}
							onOpenChains={() => { setToolsOpen(false); setChainsOpen(true); }}
							terrainControls={!isEmpty && (
								<div className="max-md:order-first max-md:w-full md:flex md:shrink-0 md:items-center md:gap-1.5">
									<GraphTerrainControls terrain={terrain} perspective={perspective}
										memoryWeakness={memoryWeakness} onMemoryWeakness={(value) => { setMemoryWeakness(value); if (value) setTerrain(true); }}
										regions={showRegions} onRegions={() => { setToolsOpen(false); setOverviewMode(showRegions ? "nodes" : "regions"); }}
										onTerrain={(value) => { setToolsOpen(false); if (value) setPerspective(false); setTerrain(value); }}
										onPerspective={(value) => { setToolsOpen(false); if (value) setRouteView(undefined); setPerspective(value); }}
										filters={filters} onFilters={setFilters} sources={sources} languages={languages} count={visibleCount}
										onConclusionMap={viewingHistory ? undefined : (id) => { setToolsOpen(false); openConclusionMap(id); }} />
								</div>
							)}
						/>
						{!viewingHistory && deleteItems.length > 0 && <GraphDeletePicker items={deleteItems} onDelete={(ids) => void deleteNodes(ids)} />}
						<GraphTrashPanel refreshKey={refreshTick} onChanged={announceGraphChange} />
					</div>
					<div className="mt-2 empty:hidden md:hidden"><PluginGraphActions inTools /></div>
					<div className="mt-2 empty:hidden md:hidden">{graphNotices}</div>
				</div>

				<div className="hidden md:contents">
				{graphNotices}
				{/* Top-right tail (owner, 2026-09-20): the pipeline cost number —
				    just a number, hover-highlighted, dropdown breakdown — then
				    the running-pipeline pills under it. Lives BELOW the actions
				    row so narrow windows can never push it over the composer
				    the way the old bottom-left stack did; the whole top-right
				    cluster is one column, right-aligned. */}
				{costs && costs.runs.length > 0 && <div className="pointer-events-auto"><GraphCostControl costs={costs} /></div>}
				{(pipelineError || costsError) && (
					<div role="alert" data-testid="graph-meta-error" className="pointer-events-auto max-w-xs rounded-md border border-destructive/40 bg-card/95 px-2.5 py-1 text-xs text-destructive shadow-xs">
						{pipelineError ?? costsError}
					</div>
				)}
				{pipelineRuns.map(pipelineStatus)}
				</div>
				</div>
			</div>

			{targetNode && route && routeView && <div data-testid="graph-route-bar"
				className="lh-no-drag absolute inset-x-3 top-36 z-[37] sm:top-24 rounded-xl border bg-card px-3 shadow-sm sm:left-auto sm:max-w-xl">
				<div className="flex flex-wrap items-center gap-x-2 sm:flex-nowrap">
					<div className="min-w-0 flex-1 basis-full pt-2 sm:basis-auto sm:py-1.5">
						<h2 className="truncate text-xs font-semibold" title={targetNode.name}>{t("graph.route.routeTitle", { name: targetNode.name })}</h2>
						<p className="text-xs text-muted-foreground">{routePosition}</p>
					</div>
					{!routeView.stop && route.stations.length > 0 && <button type="button" className={`${routeButton} text-primary`}
						onClick={() => jumpToNeighbor(route.stations[0]!)}>{t("graph.route.start")}</button>}
					<GraphWalkButton ids={showSkipped || !route.stations.length ? route.full : route.stations} />
					<button type="button" className={routeButton} onClick={() => setRouteView({ ...routeView, list: !listOpen })}>
						{t(listOpen ? "graph.route.map" : "graph.route.list")}
					</button>
					<button type="button" className={routeButton} onClick={() => { setRouteView(undefined); setNextChoice(0); }}>{t("graph.route.exit")}</button>
				</div>
			</div>}

			{listOpen && route && <section data-testid="graph-route-list" aria-label={t("graph.route.list")}
				className="lh-no-drag absolute inset-x-3 bottom-[15.5rem] top-64 z-[14] overflow-y-auto overscroll-contain rounded-xl border bg-card px-3 shadow-sm sm:bottom-[15.5rem] sm:left-auto sm:top-40 sm:w-[min(36rem,calc(100%-1.5rem))]">
				{knownError && <p role="alert" className="p-2 text-xs text-destructive">{t("graph.learn.lightError")}</p>}
				{route.skippedCount > 0 && <button type="button" className={`${routeButton} w-full text-left text-primary`} aria-expanded={showSkipped}
					onClick={() => setShowSkipped(!showSkipped)}>
					{t(showSkipped ? "graph.route.hideSkipped" : "graph.route.skipped", { n: route.skippedCount })}
				</button>}
				<ol className="divide-y">
					{(showSkipped ? route.full : route.stations).map((id) => {
						const stage = learnStates.get(id)?.stage;
						const known = knownIds.has(id);
						return <li key={id} data-station={id} aria-current={stop === id ? "step" : undefined}
							className="flex min-w-0 items-center gap-2 py-1">
							<span aria-hidden="true" className="w-3 shrink-0 text-xs text-primary">{stop === id ? "▶" : ""}</span>
							<span aria-label={stage ? t(`terrain.learn.${stage}`) : undefined} role="img"
								className={`size-2.5 shrink-0 rounded-full border border-primary ${stage === "lit" ? "bg-primary" : stage === "seen" ? "bg-primary/25" : "bg-card"}`} />
							<span className="min-w-0 flex-1 break-words text-sm font-medium">
								{id === targetNode?.id && <span className="text-primary">★ </span>}{routeNodesById.get(id)?.name}
							</span>
							<button type="button" className={`${routeButton} px-1.5 aria-pressed:bg-accent`} aria-pressed={known} disabled={pendingKnown.has(id)}
								onClick={() => void changeKnown(id)} title={t(known ? "graph.learn.unmark" : "graph.learn.known")}>{t("graph.route.known")}</button>
							<button type="button" className={`${routeButton} px-1.5 text-primary`} onClick={() => jumpToNeighbor(id)}>{t("graph.route.go")}</button>
						</li>;
					})}
				</ol>
			</section>}

			<div className="lh-graph-footer md:contents">
				{(!isEmpty || overview?.hasHistory) && <div className="lh-no-drag pointer-events-none z-30 flex justify-end md:absolute md:inset-x-3 md:bottom-36"
					onPointerEnter={() => setHistoryRequested(true)} onFocusCapture={() => setHistoryRequested(true)} onClickCapture={() => setHistoryRequested(true)}>
					<div className="flex w-full max-w-[38rem] justify-end [&>*]:pointer-events-auto">
						<GraphTimeline start={start} end={present} value={at} history={timeline}
							onChange={(value) => { setHistoricalTime(value >= present ? null : value); setHighlightedEvent(null); setSpaceBeat(null); }}
							onSelectEvent={(event) => {
								if (paperSpace) replaySpaceBeat(event.at, [event], 1050);
								else { setHistoricalTime(Math.min(event.at, present)); setHighlightedEvent(event); }
							}}
							onPlaybackBeat={paperSpace ? replaySpaceBeat : undefined} />
					</div>
				</div>}
				{!isEmpty && !viewingHistory && <div className={`z-[16] md:absolute md:bottom-48 md:w-[min(22rem,calc(100%-1.5rem))] ${drawerOpen
					? "md:right-[calc(min(23.5rem,42%)+1.5rem)] max-md:hidden" : "md:right-3"}`}>{nextCapsule}</div>}
			</div>

			{conclusionMap && conclusionSource && <section data-testid="graph-conclusion-map"
				className="lh-no-drag absolute inset-x-3 bottom-24 top-36 z-40 sm:top-24 flex flex-col overflow-hidden rounded-xl border bg-card shadow-lg sm:bottom-8 sm:left-auto sm:w-[min(36rem,calc(100%-1.5rem))]">
				<header className="flex items-start justify-between gap-3 border-b px-4 py-2">
					<div className="min-w-0 pt-1">
						<h2 className="text-sm font-semibold">{t("graph.route.conclusions")}</h2>
						<p className="break-words text-xs text-muted-foreground">{sources.find(({ id }) => id === conclusionSource)?.label}</p>
					</div>
					<button type="button" className={routeButton} aria-label={t("graph.learn.close")} onClick={() => { setConclusionSource(undefined); setGraphMode("map"); }}>×</button>
				</header>
				<div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4">
					<div className="flex flex-wrap items-center gap-2">
						<select aria-label={t("graph.refactor.view.sources")} value={conclusionSource} onChange={(event) => setConclusionSource(event.target.value)}
							className="min-w-0 max-w-full flex-1 truncate rounded-md border bg-background px-2 py-2 text-xs">
							{sources.filter(({ id }) => snapshot?.fileSources[id] !== undefined).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
							{snapshot?.fileSources[conclusionSource] === undefined && <option value={conclusionSource}>{sources.find(({ id }) => id === conclusionSource)?.label}</option>}
						</select>
						<GraphWalkButton ids={featuredWalk} />
					</div>
					{snapshot?.fileSources[conclusionSource] !== undefined && <GraphDiagnostic key={conclusionSource}
						candidates={diagnosticCandidates} litIds={diagnosticLit} remaining={diagnosticRemaining}
						overviewAt={overview?.at ?? 0} onUpdated={(event) => {
							setRefreshTick((tick) => tick + 1);
							if (event.correct) rendererRef.current?.pulseNode(event.nodeId);
						}} />}
					{conclusionMap.isolated.length > 0 && <details className="rounded-lg border text-sm">
						<summary className="min-h-11 cursor-pointer content-center px-3 text-muted-foreground">{t("graph.route.independent", { n: conclusionMap.isolated.length })}</summary>
						<ul className="divide-y">{conclusionMap.isolated.map((id) => <li key={id}><button type="button" className="min-h-11 w-full px-3 text-left hover:bg-accent"
							onClick={() => { setConclusionSource(undefined); jumpToNeighbor(id); }}>{routeNodesById.get(id)?.name}</button></li>)}</ul>
					</details>}
					{([["featured", conclusionMap.featured.flatMap((id) => conclusionMap.conclusions.find((entry) => entry.id === id) ?? [])],
						["allConclusions", conclusionMap.conclusions]] as const).map(([key, entries]) => <section key={key}>
						<h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">{t(`graph.route.${key}`)} · {entries.length}</h3>
						<ul className="divide-y rounded-lg border">
							{entries.map(({ id, count, lit }) => <li key={id}>
								<button type="button" className="flex min-h-11 w-full flex-wrap items-center justify-between gap-x-2 px-3 py-2 text-left hover:bg-accent"
									onClick={() => planRoute(id, conclusionSource)} data-conclusion={id}>
									<span className="min-w-0 break-words text-sm font-medium">{routeNodesById.get(id)?.name}</span>
									<span className="shrink-0 text-xs tabular-nums text-muted-foreground">{t("graph.route.conclusionCounts", { n: count, lit })}</span>
								</button>
							</li>)}
						</ul>
					</section>)}

				</div>
			</section>}

			{selected && drawerOpen && !isEmpty && (
				<div ref={drawerHostRef}>
					<GraphLearningDrawer key={selected.node.id} node={selectedDetail?.node ?? selected.node}
						fromMap={paperSpace} sourceHref={selectedSourceHref}
						confusions={selectedDetail?.confusions} pins={overview?.nodePins?.[selected.node.id]}
						source={selectedDetail?.sourceAnchors?.map((anchor) =>
							<section className="min-w-0 space-y-1 rounded-lg border bg-background p-2" key={anchor.sourceId} data-testid="graph-source-anchor">
								<h3 className="break-words text-xs font-medium">{anchor.heading ?? t("read.original")}</h3>
								<blockquote className="line-clamp-4 break-words text-xs leading-relaxed text-muted-foreground">{anchor.excerpt}</blockquote>
								<Link className={routeButton + " inline-flex items-center text-primary"}
									href={graphAnchorHref(anchor, selected.node.id)}>
									{t("graph.week2.openAnchor")}
								</Link>
							</section>)}
						canLearn={!viewingHistory && !!liveSnapshot?.propositions.some(({ id }) => id === selectedId)}
						routeOpen={!!targetNode}
						known={knownIds.has(selected.node.id)} knownBusy={pendingKnown.has(selected.node.id)}
						onKnown={() => void changeKnown(selected.node.id)}
						routeAction={!viewingHistory && !selected.node.id.startsWith("arg_") && <div className="flex items-center gap-1">
							<button type="button" className={`${routeButton} text-primary`} onClick={() => planRoute(selected.node.id)}>{t("graph.route.plan")}</button>
							<button type="button" className={routeButton} onClick={() => setRefactorPanel("edit")}>{t("graph.refactor.editSelected")}</button>
							{baseNotice === selected.node.id && <span role="status" className="text-xs text-muted-foreground">{t("graph.route.foundation")}</span>}
							{knownError && <span role="alert" className="text-xs text-destructive">{t("graph.learn.lightError")}</span>}
						</div>}
						footer={!viewingHistory && <div className="shrink-0 space-y-1 px-2 pb-2">
							{routeView?.stop === selected.node.id && nextStop && nextStop !== selected.node.id && <button type="button"
								className={`${routeButton} block w-full truncate border text-left text-primary`} onClick={() => jumpToNeighbor(nextStop)}>
								{t("graph.route.nextNamed", { name: routeNodesById.get(nextStop)?.name ?? "" })}
							</button>}
							<div className="md:hidden">{nextCapsule}</div>
						</div>}
						due={learnStates.get(selected.node.id)?.dueRing ?? false} stage={learnStates.get(selected.node.id)?.stage}
						previousLessonId={selectedDetail?.previousLessonId}
						premises={(neighbors?.premises ?? []).flatMap((id) => {
							const node = historyGraph.nodes.find((entry) => entry.id === id);
							return node ? [node] : [];
						})}
						onNeighbor={jumpToNeighbor}
						onClose={() => setSelected(null)}
						onUpdated={(correct) => {
							setRefreshTick((tick) => tick + 1);
							if (correct) rendererRef.current?.pulseNode(selected.node.id);
						}}
						withJourney={(href) => spaceJourney(selected.node, href)}>
					{selectedDetail?.node.statement && selectedDetail.node.statement.trim() !== selected.node.name.trim() &&
						<ToolContentResponse mode="static"
							className={`${NODE_CARD_TYPE} text-muted-foreground [--lh-prose-size:var(--text-xs)] [--lh-prose-leading:1.625]`}>
							{selectedDetail.node.statement}
						</ToolContentResponse>}
					{detail?.id === selected.node.id && detail.error && <p role="alert" className="text-xs text-destructive">{t("main.loadFailed", { reason: detail.error })}</p>}
					{paperSpace && !!selectedDetail?.node.aliases.length && <p className="text-xs text-muted-foreground">
						别名 · {selectedDetail.node.aliases.join("、")}
					</p>}
					<div className="mt-1 text-xs text-muted-foreground">
						{elevations.get(selected.node.id)!.level === 0 ? t("terrain.foundation")
							: t("terrain.layer", { n: elevations.get(selected.node.id)!.level })}
						{" · "}{t(`terrain.${nodeMemoryBand(selected.node.id)}`)}
						{memories.get(selected.node.id)?.retrievability !== undefined && <span className="ml-2">
							{t("terrain.remembered", { n: Math.round(memories.get(selected.node.id)!.retrievability! * 100) })}
						</span>}
					</div>
					{paperSpace && historyGraph.chains.filter(({ conclusion, premises }) => conclusion === selectedId && premises.length > 1).map(({ id, premises }) =>
						<section key={id} aria-label="共同前提" data-testid="graph-joint-premises" className="space-y-1 rounded-lg border px-2 py-1.5">
							<h3 className="text-xs font-medium text-muted-foreground">{premises.length} 个共同前提</h3>
							<ul>{premises.map((premise) => <li key={premise}><button type="button" onClick={() => jumpToNeighbor(premise)}
								className="block w-full rounded-md px-1 py-1 text-left text-xs hover:bg-accent">{routeNodesById.get(premise)?.name}</button></li>)}</ul>
						</section>)}
					{selectedNodeAnalogies.length > 0 && (
						<section aria-label={t("terrain.analogies")} className="space-y-1.5" data-testid="node-analogy-bridges">
							<h3 className="text-xs font-medium text-amber-600 dark:text-amber-400">{t("terrain.analogies")}</h3>
							{selectedNodeAnalogies.map((bridge) => {
								const otherId = bridge.from === selected.node.id ? bridge.to : bridge.from;
								const otherCont = nodeContinentMap.get(otherId);
								return (
									<div key={bridge.id} className="space-y-1 rounded-lg border border-dashed border-amber-500/45 bg-amber-500/5 p-2 text-xs">
										<div className="flex items-center justify-between gap-2">
											<span className="font-medium text-foreground">⟡ {bridge.title}</span>
											<button
												type="button"
												onClick={() => focusAnalogyBridge(bridge)}
												className="shrink-0 text-[11px] text-primary hover:underline"
											>
												{nodeNameById.get(otherId) ?? otherId}
											</button>
										</div>
										{otherCont && <div className="text-[10px] text-muted-foreground">{otherCont.label}</div>}
										<p className="text-[11px] leading-relaxed text-muted-foreground">{bridge.mapping}</p>
									</div>
								);
							})}
						</section>
					)}
					{neighbors && ([
						["graph.learn.premises", neighbors.premises],
						["graph.learn.conclusions", neighbors.conclusions],
					] as const).map(([label, ids]) => <section key={label} aria-label={t(label)}>
						<h3 className="text-xs font-medium text-muted-foreground">{t(label)}</h3>
						{ids.length === 0 && <p className="py-1 text-xs text-muted-foreground">{t("graph.learn.none")}</p>}
						{ids.map((id) => {
							const node = historyGraph.nodes.find((entry) => entry.id === id);
							const state = learnStates.get(id);
							if (!node) return null;
							return <button type="button" key={id} onClick={() => jumpToNeighbor(id)}
								data-neighbor-id={id} className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent">
								<span aria-hidden="true" className={`size-2 shrink-0 rounded-full border border-primary ${state?.stage === "lit" ? "bg-primary" : ""}`}
									style={{ opacity: state?.brightness }} />
								{node.name}
							</button>;
						})}
					</section>)}
					{selectedDetail && <section aria-label={t("graph.learn.events")}>
						<h3 className="text-xs font-medium text-muted-foreground">{t("graph.learn.events")}</h3>
						{!selectedDetail.reviewEvents.some((event) => event.at <= at) && <p className="py-1 text-xs text-muted-foreground">{t("graph.learn.none")}</p>}
						<ul className="divide-y">
							{selectedDetail.reviewEvents.filter((event) => event.at <= at).sort((a, b) => b.at - a.at).slice(0, 8).map((event) => {
								const label = <>{new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: "medium", timeZone: "Asia/Shanghai" }).format(event.at)}
									{" · "}{t((event.correct ?? event.grade >= 3) ? "graph.learn.correct" : "graph.learn.incorrect")}</>;
								return <li key={event.concludeCallId} className="text-sm">
									{event.source === "graph-quiz" ? <div className="py-2">{label}{" · "}{t("graph.learn.quiz")}</div>
										: <Link className="block min-h-11 content-center rounded-md px-2 hover:bg-accent" href={`/chat/${encodeURIComponent(event.chatId)}`}>{label}</Link>}
								</li>;
							})}
						</ul>
					</section>}
					{selectedDetail && (selected.sourceIds.length > 0 ? (
						<div className="mt-3 flex flex-col gap-1">
							<div className="text-xs text-muted-foreground">{t("terrain.source")}</div>
							{selected.sourceIds.map((sourceId) => {
								// Imported files open through the source action.
								if (snapshot?.fileSources?.[sourceId] !== undefined) {
									return (
										<div key={sourceId} className="flex flex-wrap items-center gap-1.5">
											<FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
											<Link href={sourceStudyHref(sourceId)} className="min-w-[6rem] flex-1 break-all px-1 py-1.5 text-sm hover:underline">
												{fileSourceNames?.[sourceId] ?? filePathLabel(snapshot.fileSources[sourceId]!)}
											</Link>
											{selectedDetail.readableSourceIds?.includes(sourceId) && <Link
												href={`/read?filePath=${encodeURIComponent(snapshot.fileSources[sourceId]!)}`}
												className="inline-flex min-h-11 items-center rounded-md border px-2 text-xs hover:bg-accent">{t("graph.learn.original")}</Link>}
											{!viewingHistory && <>
												<SourceLearningAction source={{ id: sourceId, name: fileSourceNames?.[sourceId] ?? filePathLabel(snapshot.fileSources[sourceId]!) }} />
												<button type="button" className={routeButton} onClick={() => openConclusionMap(sourceId)}>{t("graph.route.showConclusions")}</button>
											</>}
										</div>
									);
								}
								// A real session: deep-linkable provenance.
								return (
									<div key={sourceId} className="flex items-center gap-1.5">
										<Link
											href={propositionSessionHref(selectedDetail.node, sourceId)}
											scroll={false}
											className="min-h-11 min-w-0 flex-1 content-center break-words rounded-md px-2 py-1.5 text-sm text-foreground transition-colors hover:bg-accent"
										>
											{displayTitle(snapshot?.sessions[sourceId] ?? sourceId)}
										</Link>
									</div>
								);
							})}
						</div>
					) : (
						<div className="mt-3 text-xs text-muted-foreground">{t("graph.no.sessions.recorded")}</div>
					))}
					{selectedDetail && <NodeEpistemicQuickBar
						node={selectedDetail.node}
						epistemic={selectedDetail.epistemic}
						onUpdated={() => setRefreshTick((tick) => tick + 1)}
					/>}
					</GraphLearningDrawer>
				</div>
			)}
			{/* The chain table overlay (chains-overlay plan, 2026-09-29):
			    ABSOLUTE INSIDE the graph area (the session-overlay idiom —
			    never a body portal) so the app chrome stays sharp and
			    reachable; the overlay itself is read-only toward the graph
			    and owns its selection.
			    LAST CHILD OF THE ROOT, DELIBERATELY (owner, 2026-09-29
			    night): app-region subtraction resolves by DOM order, not
			    z-index — mounted earlier, the chrome's lh-no-drag column
			    punched dead zones through the overlay's TopBar drag band
			    (over the counts, around the search field). A full-bleed
			    surface covering a drag band must paint AFTER everything it covers. */}
			<ChainTableOverlay
				open={chainsOpen}
				nodes={chainTable?.propositions ?? []}
				chains={chainTable?.chains ?? []}
				sessions={snapshot?.sessions ?? {}}
				fileSources={snapshot?.fileSources ?? {}}
				onClose={() => {
					setChainsOpen(false);
					onChainSelectClose?.();
				}}
				selectMode={chainSelectOpen}
				onBeginSelection={onBeginSelection}
				learningActions
				sourceLearning
				controlledSelection={practiceSelection}
				onSelectionChange={(ids) => {
					// Resolve ids → nodes against the live snapshot; the
					// caller holds the pick set (count + seed).
					const props = chainTable?.propositions ?? [];
					const picked: { id: string; name: string; statement: string }[] = [];
					for (const id of ids) {
						const n = props.find((node) => node.id === id);
						if (n) picked.push({ id: n.id, name: n.name, statement: n.statement });
					}
					onPracticeSelectionChange?.(picked);
				}}
			/>		</div>
	);
}
