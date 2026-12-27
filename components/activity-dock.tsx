"use client";

import { useI18n, useT, englishT, type Locale, type T } from "@/lib/i18n";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIcon, BotIcon, CheckCircle2Icon, ChevronDownIcon, ChevronRightIcon, FileTextIcon, Loader2Icon, PenToolIcon, PlayIcon, RefreshCwIcon, SearchIcon, SquareIcon, WaypointsIcon, XCircleIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { CallUsage, JobKind, JobRecord } from "@/src/core";
import { isModelsRefusal, isProviderKeyRefusal, subscriptionLabel, subscriptionLabels } from "@/src/core";
import { formatTokens, planCostLabel } from "@/components/usage-format";
import { useServerEvent, useServerResync } from "@/components/server-events";

/**
 * THE BACKGROUND-AGENTS SECTION (owner, sidebar round — the successor of
 * the retired bottom-right floating dock): the bottom strip of the LEFT
 * SIDEBAR, one blob per running BACKGROUND process — session sub-agents
 * (research/demo/visual) and global extraction runs. Teaching turns are
 * deliberately NOT here: the section exists to give background processes
 * the observability the learner can't otherwise see; an in-flight teaching
 * turn is fully visible where it happens (user decision, 2026-09).
 *
 * Data: ONE feed of GET /api/activity (jobs across ALL chats, title-joined,
 * oldest-first + extraction runs), fetched when truth moves (events
 * channel, S5) and folded client-side with core/prices.ts.
 * Cost is INFERRED server-side through Pi; the context line is the LAST model call's
 * input+output against the model's limit (JobUsage.lastStep — pending
 * contract) — never a cumulative sum, which would be the wrong number.
 * Absent data renders "—", never zero (the doctrine).
 *
 * Quiet/ambient by design: no entry animations, stable keys, updates land
 * in place — refreshes never flicker. ALWAYS present (owner, sidebar round):
 * empty means EMPTY — the header sits alone, nothing hides; it populates and
 * GROWS when processes run (max-h + internal scroll so a pile never crowds
 * the session list). The sidebar's closed state means the learner opted
 * out — no ambient signal while closed (user decision: invisibility until
 * a clearer observability story wants building). Per blob: kind icon,
 * elapsed, cost, activity line, an explicit END button (POST
 * /api/activity/abort — the wave-4 backend is live): 404/409 mean the
 * process is already gone (refresh, no error); real failures degrade to
 * an inline "Abort failed", never a dead control. Detail (context, model,
 * steps, session link) EXPANDS INLINE — the section scrolls, so a
 * floating popover would clip at its bounds.
 */

// ─── Wire shapes (client-safe mirrors of server/observability.ts) ────────────

/** JobUsage extended by the pending lastStep contract (the context line). */
interface FeedUsage extends NonNullable<JobRecord["usage"]> {
	lastStep?: CallUsage;
}

export interface FeedJob extends JobRecord {
	/** Read-time server estimate; absent on older transport payloads. */
	costUsd?: number | null;
	title: string;
	usage?: FeedUsage;
	/** Server-joined live catalog limit (owner amendment 2026-09-23) —
	 *  null when the model is missing from pi's catalog (no context line). */
	contextLimit: number | null;
}

export interface FeedExtraction {
	/** Unique row id (source id, or "src#i" for chunk jobs). */
	id: string;
	chatId: string;
	openHref: string | null;
	part?: { i: number; n: number };
	title: string;
	phase: "queued" | "extracting" | "waiting" | "auditing" | "merging";
	startedAt: number;
}

export interface FeedPluginWorker {
	id: string;
	taskId: string;
	pluginId: string;
	definitionId: string;
	status: "queued" | "running";
	title: string;
	createdAt: string;
	updatedAt: string;
	activity?: string;
	model: { provider: string; id: string };
	usage?: FeedUsage;
	costUsd: number | null;
	contextLimit: number | null;
}

export interface FeedFailure {
	id: string;
	title: string;
	error: string;
	at: string;
	openHref: string | null;
}

export interface RecentActivityItem {
	id: string;
	title: string;
	label: string;
	status: "completed" | "failed";
	at: string;
	error?: string;
	openHref?: string | null;
}

export interface ActivityFeed {
	jobs: FeedJob[];
	/** Optional for older payloads and consumers; current server always sends it. */
	pluginWorkers?: FeedPluginWorker[];
	extractions: FeedExtraction[];
	/** Optional recent failures returned when requesting `/api/activity?include=failures`. */
	failures?: FeedFailure[];
}

const EMPTY_FEED: ActivityFeed = { jobs: [], pluginWorkers: [], extractions: [] };

export async function readBackgroundJson<T>(url: string, signal: AbortSignal): Promise<T> {
	const response = await fetch(url, { signal });
	if (!response.ok) {
		const text = await response.text();
		throw Object.assign(new Error(text || `HTTP ${response.status}`), { status: response.status });
	}
	return await response.json() as T;
}

export function syncErrorText(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	if (text.startsWith("{")) {
		try {
			const body = JSON.parse(text) as { error?: unknown };
			if (typeof body.error === "string") return body.error;
		} catch { return text; } // A plain response body can start with a brace.
	}
	return text;
}

const ZH_ACTIVITY_ERROR_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bthe researcher produced no text\b/i, "检索助手未返回有效内容，可重试"],
	[/\bresearch question unavailable\b/i, "检索问题缺失，无法继续执行"],
	[/\bdemo build failed\b/i, "交互演示生成失败，可重试"],
	[/\bvisual build failed\b/i, "图示绘制失败，可重试"],
	[/\bunknown kind\b/i, "未知后台任务类型"],
	[/\b(?:timed?\s*out|timeout|AbortError|aborted)\b/i, "任务执行超时或已中止，请稍后重试"],
	[/\b(?:models_not_configured|provider_key_missing|missing:\s*(?:strong|cheap|vision))\b/i, "模型服务或密钥尚未配置，请先在设置中检查模型配置"],
	[/\b(?:rate limit|too many requests|quota|429)\b/i, "模型请求频率或额度受限，请稍后重试"],
	[/\b(?:fetch failed|network|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up)\b/i, "网络连接异常，未能连通模型服务，请稍后重试"],
];

/** Map common internal English background-job errors to plain Chinese in zh-CN UI. */
export function localizeActivityError(raw: string, locale: Locale = "zh-CN"): string {
	const trimmed = raw.trim();
	if (!trimmed || locale !== "zh-CN") return trimmed;
	for (const [pattern, zhMessage] of ZH_ACTIVITY_ERROR_PATTERNS) {
		if (pattern.test(trimmed)) return zhMessage;
	}
	const prefixed = /^(Research failed|PDF failed|FAILED)\s*:\s*(.+)$/i.exec(trimmed);
	if (prefixed) {
		const [, prefix, detail] = prefixed;
		for (const [pattern, zhMessage] of ZH_ACTIVITY_ERROR_PATTERNS) {
			if (pattern.test(detail!)) return zhMessage;
		}
		const zhPrefix = /^research/i.test(prefix!)
			? "资料检索失败："
			: /^pdf/i.test(prefix!)
				? "PDF 阅读失败："
				: "执行失败：";
		return `${zhPrefix}${detail!.trim()}`;
	}
	return trimmed;
}

function waitForRetry(signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, 1000);
		signal.addEventListener("abort", finish, { once: true });
	});
}

/** A transient failure counts only after the original request and its retry both fail. */
export async function refreshBackgroundView<T>(
	read: () => Promise<T>,
	signal: AbortSignal,
	failedRounds: { current: number },
	setError: (error: string | undefined) => void,
): Promise<T | undefined> {
	for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
		try {
			const data = await read();
			if (signal.aborted) return;
			failedRounds.current = 0;
			setError(undefined);
			return data;
		} catch (error) {
			if (signal.aborted) return;
			const status = error instanceof Error && "status" in error ? error.status : undefined;
			const transient = typeof status === "number" ? status >= 500 && status < 600 : error instanceof TypeError;
			if (!transient) {
				setError(syncErrorText(error));
				return;
			}
			if (attempt === 1) {
				if (++failedRounds.current >= 3) setError(syncErrorText(error));
				return;
			}
			await waitForRetry(signal);
		}
	}
}

// ─── The activity feed (composition root: the root layout) ───────────────────

const ActivityContext = createContext<{
	feed: ActivityFeed;
	recent: RecentActivityItem[];
	refresh: () => void;
	feedError?: string;
}>({
	feed: EMPTY_FEED,
	recent: [],
	refresh: () => {},
});

/**
 * THE ACTIVITY FEED, PUSH-DRIVEN (architecture S5, 2026-10-02): the
 * adaptive poll is RETIRED — the dock refetches exactly when truth moves.
 * Every cause is announced on the events channel: extraction phase
 * transitions (activity-changed), job writes
 * (jobs-changed — the running-jobs blobs), and channel resync (reconnect /
 * dev-restart catch-up) — plus the one client-local cause that predates
 * the channel: visibility, a tab becoming visible refetches at once.
 * Announced fetches ride a 250ms trailing debounce (extraction phase
 * bursts); resync and visibility are immediate. A failed
 * fetch keeps the last feed (the dock never flickers to empty on a blip).
 */
export function ActivityProvider({ children }: { children: React.ReactNode }) {
	const [feed, setFeed] = useState<ActivityFeed>(EMPTY_FEED);
	const [recent, setRecent] = useState<RecentActivityItem[]>([]);
	const [feedError, setFeedError] = useState<string>();
	const [nonce, setNonce] = useState(0);
	const refresh = useCallback(() => setNonce((n) => n + 1), []);
	const refreshRef = useRef(refresh);
	refreshRef.current = refresh;
	const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const previousBlobsRef = useRef<ActivityBlob[]>([]);

	const failedRounds = useRef(0);
	useEffect(() => {
		const request = new AbortController();
		void (async () => {
			const data = await refreshBackgroundView(
				() => readBackgroundJson<Partial<ActivityFeed>>("/api/activity", request.signal),
				request.signal, failedRounds, setFeedError,
			);
			if (!data || request.signal.aborted) return;
			const nextFeed: ActivityFeed = {
				jobs: data.jobs ?? [],
				pluginWorkers: data.pluginWorkers ?? [],
				extractions: data.extractions ?? [],
			};
			const nextBlobs = toBlobs(nextFeed);
			const nextIds = new Set(nextBlobs.map((b) => b.id));
			const finished = previousBlobsRef.current.filter((prev) => !nextIds.has(prev.id));
			previousBlobsRef.current = nextBlobs;
			if (finished.length > 0) {
				const at = new Date().toISOString();
				setRecent((current) => [
					...finished.map((item): RecentActivityItem => ({
						id: `${item.id}:${at}`,
						title: item.title,
						label: item.process === "extraction" ? "extraction" : (item.jobKind ?? "subagent"),
						status: "completed",
						at,
						openHref: item.openHref,
					})),
					...current,
				].slice(0, 15));
			}
			setFeed(nextFeed);
		})();
		return () => request.abort();
	}, [nonce]);

	// Announcements → one trailing fetch per burst (the S4 debounce law).
	const scheduleAnnouncedFetch = () => {
		if (debounceRef.current) clearTimeout(debounceRef.current);
		debounceRef.current = setTimeout(() => {
			debounceRef.current = undefined;
			refreshRef.current();
		}, 250);
	};
	useServerEvent("activity-changed", scheduleAnnouncedFetch);
	useServerEvent("jobs-changed", scheduleAnnouncedFetch);
	// Reconnect catch-up: events missed while the channel was down.
	useServerResync(() => refreshRef.current());

	// The visibility nudge: returning to the tab refetches immediately —
	// anything missed while hidden lands at once.
	useEffect(() => {
		const onVisibility = () => {
			if (document.visibilityState === "visible") setNonce((n) => n + 1);
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);

	// The debounce timer never outlives the provider.
	useEffect(
		() => () => {
			if (debounceRef.current) clearTimeout(debounceRef.current);
		},
		[],
	);

	return <ActivityContext.Provider value={{ feed, recent, refresh, feedError }}>{children}</ActivityContext.Provider>;
}

/** The activity feed seam for the rest of the shell: the dock's data +
 *  its refresh nudge. The remaining nudgers are client-visible causes
 *  (the extract/import buttons — extraction-coverage, graph-view); every
 *  server-side cause announces itself on the events channel now. */
export function useActivity(): { feed: ActivityFeed; refresh: () => void } {
	return useContext(ActivityContext);
}

// ─── Pure presentation helpers (exported for tests) ──────────────────────────

/** One dock blob: the unified view of a job or an extraction run. */
export interface ActivityBlob {
	/** job.id, or the extraction job's row id (source id, or "src#i" for
	 *  chunk jobs — unique per row, per-chunk jobs owner 2026-09-28). */
	id: string;
	process: "job" | "plugin-worker" | "extraction";
	/** Sub-agent kind for jobs (extraction blobs have none). */
	jobKind?: JobKind;
	/** Extraction phase; jobs carry none. */
	phase?: FeedExtraction["phase"];
	/** Parallel chunk index/total for multi-part document extractions. */
	part?: { i: number; n: number };
	title: string;
	chatId?: string;
	openHref?: string | null;
	/** ms epoch — blobs order oldest-first and elapsed counts from it. */
	startedAt: number;
	/** Inferred USD cost (jobCost) — null renders "—". */
	cost: number | null;
	/** Last model call's footprint vs the model's limit — null renders "—". */
	context: { used: number; limit: number } | null;
	/** Latest human-readable activity line (""). */
	activity: string;
	/** Sub-agent model id, when usage is reported. */
	model?: string;
	/** Model calls made so far, when usage is reported. */
	steps?: number;
}

/** Merge the feed into one oldest-first blob list (the stable blob order). */
export function toBlobs(feed: ActivityFeed, t: T = englishT): ActivityBlob[] {
	const blobs: ActivityBlob[] = feed.jobs.map((job) => {
		const usage = job.usage;
		let context: ActivityBlob["context"] = null;
		const lastStep = usage?.lastStep;
		// Context-meter amendment (owner 2026-09-23): the limit comes off
		// the FEED (server-joined from pi's live catalog) — no client-side
		// table. Null limit = no context line (usage-only render is the
		// blob shape's call — here the line simply hides).
		const limit = job.contextLimit;
		if (usage && lastStep && limit !== null && lastStep.inputTokens !== undefined) {
			// Same metric as the session meter (four normalized buckets — the
			// context-meter audit, owner 2026-09-23): all four directions.
			// Provider "input" EXCLUDES cacheRead/cacheWrite, so input+output
			// alone reads wildly low on cache-heavy jobs.
			context = {
				used:
					lastStep.inputTokens +
					(lastStep.outputTokens ?? 0) +
					(lastStep.cacheReadTokens ?? 0) +
					(lastStep.cacheWriteTokens ?? 0),
				limit,
			};
		}
		return {
			id: job.id,
			process: "job",
			jobKind: job.kind,
			title: job.kind === "plugin" ? job.plugin?.label || job.plugin?.toolName || "Plugin worker" : job.title,
			chatId: job.chatId,
			openHref: `/chat/${encodeURIComponent(job.chatId)}`,
			startedAt: Date.parse(job.createdAt) || 0,
			cost: job.costUsd ?? null,
			context,
			// BYOK (owner, 2026-09-22): a refusal is info, not failure —
			// the honest line the runner left ("failed") reads as setup
			// needed, matching the dispatch card's quiet tone. The
			// provider-key refusal twin (zero-keys wave, Platform's
			// 66dbea9): a pinned model whose key is gone reads as the key
			// being needed, same quiet tone.
			activity: isModelsRefusal(job.error)
				? t("main.needsSetup")
				: isProviderKeyRefusal(job.error)
					? t("main.needsKey")
					: (job.activity ?? ""),
			model: usage?.model,
			steps: usage?.steps,
		};
	});
	for (const task of feed.pluginWorkers ?? []) {
		const last = task.usage?.lastStep;
		blobs.push({
			id: task.id, process: "plugin-worker", jobKind: "plugin", title: task.title,
			startedAt: Date.parse(task.createdAt) || 0,
			cost: task.costUsd ?? null,
			context: task.contextLimit !== null && last?.inputTokens !== undefined
				? { used: last.inputTokens + (last.outputTokens ?? 0) + (last.cacheReadTokens ?? 0) + (last.cacheWriteTokens ?? 0), limit: task.contextLimit }
				: null,
			activity: task.activity ?? task.status,
			model: task.usage?.model ?? `${task.model.provider}:${task.model.id}`,
			steps: task.usage?.steps,
		});
	}
	for (const run of feed.extractions) {
		blobs.push({
			id: run.id,
			process: "extraction",
			phase: run.phase,
			part: run.part,
			title: run.title,
			chatId: run.chatId,
			openHref: run.openHref,
			startedAt: run.startedAt,
			cost: null, // extraction runs don't ride the money channel (v1)
			context: null,
			activity: "",
		});
	}
	blobs.sort((a, b) => a.startedAt - b.startedAt);
	return blobs;
}

/** Elapsed as a compact ticking string: 45s / 3m 04s / 1h 12m. */
export function formatElapsed(ms: number, t: T = englishT): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return t("main.elapsedSeconds", { n: s });
	const m = Math.floor(s / 60);
	if (m < 60) return t("main.elapsedMinutes", { n: m, seconds: String(s % 60).padStart(2, "0") });
	return t("main.elapsedHours", { n: Math.floor(m / 60), minutes: String(m % 60).padStart(2, "0") });
}

// ─── The section (the sidebar's bottom strip) ─────────────────────────────────

/** A 1s heartbeat while the section is populated — elapsed lines tick. */
function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [active]);
	return now;
}

const KIND_ICON: Record<JobKind, typeof SearchIcon> = {
	research: SearchIcon,
	demo: PlayIcon,
	visual: PenToolIcon,
	pdf: FileTextIcon, // sources v0 — type-forced entry (JobKind grew "pdf")
	plugin: BotIcon,
};

type AbortState = { pending: true } | { pending: false; error: string };

export function ActivitySection({
	feed: feedProp,
	recent: recentProp,
	defaultOpen = false,
}: {
	feed?: ActivityFeed;
	recent?: RecentActivityItem[];
	defaultOpen?: boolean;
}) {
	const { t, locale } = useI18n();
	const ctx = useContext(ActivityContext);
	const feed = feedProp ?? ctx.feed;
	const refresh = ctx.refresh;
	const blobs = useMemo(() => toBlobs(feed, t), [feed, t]);
	const [drawerOpen, setDrawerOpen] = useState(defaultOpen);
	const [failures, setFailures] = useState<FeedFailure[]>(() => feedProp?.failures ?? []);
	const [loadingHistory, setLoadingHistory] = useState(false);
	const [openBlob, setOpenBlob] = useState<string | null>(null); // detail, inline-expanded
	const [abortStates, setAbortStates] = useState<Record<string, AbortState>>({});
	const now = useNow(blobs.length > 0);

	useEffect(() => {
		if (feedProp?.failures) setFailures(feedProp.failures);
	}, [feedProp?.failures]);

	const loadHistory = useCallback(async (signal?: AbortSignal) => {
		if (feedProp) return;
		setLoadingHistory(true);
		try {
			const data = await readBackgroundJson<Partial<ActivityFeed>>("/api/activity?include=failures", signal ?? new AbortController().signal);
			if (!signal?.aborted && Array.isArray(data.failures)) setFailures(data.failures);
		} catch {
			// Best-effort history fetch; running state stays authoritative.
		} finally {
			if (!signal?.aborted) setLoadingHistory(false);
		}
	}, [feedProp]);

	useEffect(() => {
		if (!drawerOpen || feedProp) return;
		const controller = new AbortController();
		void loadHistory(controller.signal);
		return () => controller.abort();
	}, [drawerOpen, feedProp, loadHistory]);

	const recentItems = useMemo<RecentActivityItem[]>(() => {
		const completed = recentProp ?? ctx.recent;
		const failed: RecentActivityItem[] = failures.map((item) => ({
			id: `fail:${item.id}`,
			title: item.title,
			label: t("main.activityFailed"),
			status: "failed",
			at: item.at,
			error: item.error,
			openHref: item.openHref,
		}));
		return [...completed, ...failed].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 15);
	}, [recentProp, ctx.recent, failures, t]);

	const totalCost = useMemo(() => {
		const priced = blobs.map((b) => b.cost).filter((c): c is number => c !== null);
		return priced.length === 0 ? null : priced.reduce((a, c) => a + c, 0);
	}, [blobs]);

	const abort = useCallback(async (blob: ActivityBlob) => {
		setAbortStates((states) => ({ ...states, [blob.id]: { pending: true } }));
		try {
			const res = await fetch("/api/activity/abort", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					kind: blob.process,
					// Extractions abort by SOURCE id (chatId) — chunk rows share one
					// source and die together.
					id: blob.process === "extraction" ? blob.chatId : blob.id,
				}),
			});
			if (!res.ok) {
				const text = await res.text();
				const body = res.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null;
				throw new Error(body?.error ?? body?.reason ?? (text || String(res.status)));
			}
			refresh();
			setAbortStates((states) => {
				const { [blob.id]: _drop, ...rest } = states;
				return rest;
			});
		} catch (error) {
			setAbortStates((states) => ({ ...states, [blob.id]: { pending: false, error: error instanceof Error ? error.message : String(error) } }));
		}
	}, [refresh]);

	return (
		<section data-testid="activity-section" className="border-t border-border px-3 pb-3 pt-2">
			<button
				type="button"
				data-testid="activity-drawer-toggle"
				aria-pressed={drawerOpen}
				aria-controls="activity-drawer-panel"
				onClick={() => setDrawerOpen((open) => !open)}
				className="mb-1 flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				{blobs.length > 0 ? (
					<Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
				) : (
					<ActivityIcon className="size-3 shrink-0" />
				)}
				<span className="truncate font-medium tracking-wide">{t("main.backgroundAgents")}</span>
				{blobs.length > 0 ? (
					<span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-primary" data-testid="activity-running-badge">
						{blobs.length}
					</span>
				) : (
					<span className="text-[11px] text-muted-foreground/70">{t("main.activityIdle")}</span>
				)}
				<span className="ml-auto flex shrink-0 items-center gap-1.5">
					{blobs.length > 0 && (
						<span className="tabular-nums" data-testid="activity-total-cost" title={t("main.runningCost")}>
							{planCostLabel(totalCost, subscriptionLabels(blobs.map((blob) => blob.model)))}
						</span>
					)}
					{drawerOpen ? <ChevronDownIcon className="size-3 opacity-70" /> : <ChevronRightIcon className="size-3 opacity-70" />}
				</span>
			</button>
			{!feedProp && ctx.feedError && <p role="alert" className="mb-1 break-words text-xs text-destructive">{t("main.activitySyncFailed", { reason: ctx.feedError })}</p>}
			{blobs.length > 0 && (
				<div className="flex max-h-[40dvh] flex-col gap-1 overflow-y-auto">
					{blobs.map((blob) => (
						<ActivityBlobRow
							key={blob.id}
							blob={blob}
							now={now}
							detailOpen={openBlob === blob.id}
							onToggleDetail={() => setOpenBlob((id) => (id === blob.id ? null : blob.id))}
							abortState={abortStates[blob.id]}
							onAbort={() => void abort(blob)}
						/>
					))}
				</div>
			)}
			{drawerOpen && (
				<div
					id="activity-drawer-panel"
					data-testid="activity-drawer"
					className="mt-1.5 max-h-[40dvh] space-y-2 overflow-y-auto rounded-lg border border-border bg-card p-2.5 text-xs shadow-sm"
				>
					<div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
						<span>
							{blobs.length > 0
								? t("main.activityRunningCount", { n: blobs.length })
								: t("main.activityRecent")}
						</span>
						<button
							type="button"
							onClick={() => {
								refresh();
								void loadHistory();
							}}
							disabled={loadingHistory}
							className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] hover:bg-accent hover:text-foreground disabled:opacity-50"
						>
							<RefreshCwIcon className={cn("size-3", loadingHistory && "animate-spin")} />
							{t("main.activityRefresh")}
						</button>
					</div>
					{blobs.length === 0 && recentItems.length === 0 ? (
						<p data-testid="activity-drawer-empty" className="py-2 text-center text-muted-foreground">
							{t("main.activityEmpty")}
						</p>
					) : (
						<>
							{recentItems.length > 0 && (
								<div className="space-y-1">
									<div className="text-[11px] font-medium text-muted-foreground">{t("main.activityRecent")}</div>
									<ul className="space-y-1">
										{recentItems.map((item) => (
											<li key={item.id} className="rounded-md bg-muted/40 px-2 py-1.5">
												<div className="flex items-center gap-1.5">
													{item.status === "failed" ? (
														<XCircleIcon className="size-3.5 shrink-0 text-destructive" />
													) : (
														<CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
													)}
													<span className="min-w-0 flex-1 truncate font-medium text-card-foreground" title={item.title}>
														{item.title}
													</span>
													<span className="shrink-0 text-[10px] text-muted-foreground">
														{item.status === "failed" ? t("main.activityFailed") : t("main.activityCompleted")}
													</span>
												</div>
												{item.error && (
													<p className="mt-0.5 break-words text-[11px] text-destructive/90">{localizeActivityError(item.error, locale)}</p>
												)}
												{item.openHref && (
													<a href={item.openHref} className="mt-0.5 inline-block text-[11px] text-primary hover:underline">
														{t("main.openSession")}
													</a>
												)}
											</li>
										))}
									</ul>
								</div>
							)}
						</>
					)}
				</div>
			)}
		</section>
	);
}

/** One blob: icon + elapsed + cost on the face; click → detail popover. */
function ActivityBlobRow({
	blob,
	now,
	detailOpen,
	onToggleDetail,
	abortState,
	onAbort,
}: {
	blob: ActivityBlob;
	now: number;
	detailOpen: boolean;
	onToggleDetail: () => void;
	abortState: AbortState | undefined;
	onAbort: () => void;
}) {
	const { t, locale } = useI18n();
	const phaseLabels = {
		queued: t("main.phaseQueued"), extracting: t("main.phaseExtracting"), waiting: t("main.phaseWaiting"),
		auditing: t("main.phaseAuditing"), merging: t("main.phaseMerging"), running: t("main.phaseRunning"),
	} satisfies Record<FeedExtraction["phase"] | "running", string>;
	const Icon = blob.process === "extraction" ? WaypointsIcon : (blob.jobKind && KIND_ICON[blob.jobKind]) || BotIcon;
	const label =
		blob.process === "extraction"
			? (blob.part
				? t("main.extractionPart", { i: blob.part.i, n: blob.part.n, phase: phaseLabels[blob.phase ?? "running"] })
				: t("main.extraction", { phase: phaseLabels[blob.phase ?? "running"] }))
			: blob.jobKind === "research"
				? t("main.researcher")
				: blob.jobKind === "demo"
					? t("main.demoBuilder")
					: blob.jobKind === "visual"
						? t("main.figureMaker")
						: blob.jobKind === "pdf"
							? t("main.pdfReader")
							: blob.jobKind === "plugin"
								? "Plugin worker"
								: t("main.subagent");
	return (
		<div
			data-testid={`activity-blob-${blob.process}`}
			data-activity-id={blob.id}
			className="rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-accent"
		>
			<div className="relative">
				<button
					type="button"
					onClick={onToggleDetail}
					aria-expanded={detailOpen}
					className="flex w-full items-center gap-2 pr-7 text-left"
				>
					<Icon className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1">
						<span className="block truncate font-medium text-card-foreground" title={blob.title}>
							{blob.title}
						</span>
						{blob.activity ? (
							<span className="block truncate text-muted-foreground" title={blob.activity}>
								{blob.activity}
							</span>
						) : (
							<span className="block truncate text-muted-foreground/80">{label}</span>
						)}
					</span>
					<span className="flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
						<span data-testid="activity-blob-cost">{planCostLabel(blob.cost, subscriptionLabel(blob.model))}</span>
						<span data-testid="activity-blob-elapsed">{formatElapsed(now - blob.startedAt, t)}</span>
					</span>
				</button>
				{/* Keep the stop button on the face even when the details are open. */}
				<button
					type="button"
					data-testid="activity-abort"
					onClick={onAbort}
					disabled={abortState?.pending}
					title={t("main.endProcess")}
					aria-label={t("main.endNamedProcess", { label, title: blob.title })}
					className="absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
				>
					<SquareIcon className="size-3" />
				</button>
			</div>
			{abortState?.pending === false && (
				<div role="alert" className="mt-1 break-words text-destructive">
					{t("main.abortFailed", { reason: abortState.error })}
				</div>
			)}

			{detailOpen && (
				<div
					data-testid="activity-blob-detail"
					className="mt-1 flex flex-col gap-1 rounded-lg bg-accent/40 p-2 text-muted-foreground"
				>
					<div className="mb-1.5 flex items-center gap-2">
						<Icon className="size-3.5 text-muted-foreground" />
						<span className="font-medium">{label}</span>
						<span className="ml-auto tabular-nums text-muted-foreground">
							{formatElapsed(now - blob.startedAt, t)}
						</span>
					</div>
					<div className="flex flex-col gap-1 text-muted-foreground">
						{blob.process === "extraction" && blob.part && (
							<div className="break-words text-card-foreground/90">
								{t("main.extractionPartNote", { i: blob.part.i, n: blob.part.n })}
							</div>
						)}
						{blob.activity && <div className="break-words">{blob.activity}</div>}
						<div className="flex justify-between gap-2">
							<span>{t("main.cost")}</span>
							<span className="tabular-nums text-card-foreground">
								{planCostLabel(blob.cost, subscriptionLabel(blob.model))}
							</span>
						</div>
						<div className="flex justify-between gap-2">
							<span>{t("main.context")}</span>
							<span className="tabular-nums text-card-foreground" data-testid="activity-blob-context">
								{blob.context === null
									? "—"
									: `${formatTokens(blob.context.used)} / ${formatTokens(blob.context.limit)}`}
							</span>
						</div>
						{blob.model && (
							<div className="flex justify-between gap-2">
								<span>{t("main.model")}</span>
								<span className="truncate text-card-foreground">{blob.model}</span>
							</div>
						)}
						{blob.steps !== undefined && (
							<div className="flex justify-between gap-2">
								<span>{t("main.stepsTitle")}</span>
								<span className="tabular-nums text-card-foreground">{blob.steps}</span>
							</div>
						)}
						{blob.openHref && (
							<a href={blob.openHref} className="text-primary hover:underline">
								{blob.openHref.startsWith("/read?") ? `${t("read.title")} →` : t("main.openSession")}
							</a>
						)}
					</div>
					{abortState?.pending && <div className="mt-2 text-muted-foreground/80">{t("main.stopping")}</div>}
				</div>
			)}
		</div>
	);
}