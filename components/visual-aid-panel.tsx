"use client";

import { FeedbackEntry } from "@/components/feedback";
import { useEffect, useState } from "react";
import { ImageIcon, Loader2Icon, RotateCcwIcon, SearchIcon, ShapesIcon, XIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { IllustrateItemsGallery } from "@/components/artifacts/illustrate-card";
import { sourceResponseError } from "@/components/source-directory";
import { cn } from "@/lib/utils";
import type { IllustrateItem } from "@/src/core";

export type VisualAidKind = "diagram" | "image" | "search";

interface CachedVisualAidPayload {
	kind: VisualAidKind;
	markdown?: string;
	items?: IllustrateItem[];
	fallbackUsed?: boolean;
	searchError?: string;
}

interface AidRequest {
	text: string;
	locale: "zh-CN" | "en";
	isUnansweredQuestion: boolean;
}

/* Module state, shared by every mounted control of one question: the
 * button group and the panel read the same slots. The server keeps the
 * finished figures (keyed by the question text), so a reload or a second
 * device gets them instantly; sessionStorage only spares a round trip. */
const STORAGE_PREFIX = "lh:visual-aid:v4:";
const memoryAidCache = new Map<string, CachedVisualAidPayload>();
const loadingSlots = new Set<string>();
const loadingStartedAt = new Map<string, number>();
const failedSlots = new Map<string, string>();
const inflight = new Map<string, Promise<void>>();
const shownKind = new Map<string, VisualAidKind | null>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
	for (const fn of listeners) fn();
}

function slotKey(subjectId: string, kind: VisualAidKind): string {
	return `${subjectId}::${kind}`;
}

function readCachedAid(subjectId: string, kind: VisualAidKind): CachedVisualAidPayload | undefined {
	const key = slotKey(subjectId, kind);
	const inMemory = memoryAidCache.get(key);
	if (inMemory) return inMemory;
	try {
		const raw = window.sessionStorage.getItem(`${STORAGE_PREFIX}${key}`);
		if (raw) {
			const parsed = JSON.parse(raw) as CachedVisualAidPayload;
			memoryAidCache.set(key, parsed);
			return parsed;
		}
	} catch {
		/* storage unavailable: the server cache still answers */
	}
	return undefined;
}

function writeCachedAid(subjectId: string, kind: VisualAidKind, payload: CachedVisualAidPayload): void {
	const key = slotKey(subjectId, kind);
	memoryAidCache.set(key, payload);
	if (payload.fallbackUsed) return;
	try {
		window.sessionStorage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(payload));
	} catch {
		/* storage full or blocked */
	}
}

/** Start (or join) the background job for one figure. */
function loadAid(subjectId: string, kind: VisualAidKind, request: AidRequest, retry = false): Promise<void> {
	const key = slotKey(subjectId, kind);
	if (retry) memoryAidCache.delete(key);
	if (readCachedAid(subjectId, kind)) return Promise.resolve();
	const running = inflight.get(key);
	if (running) return running;
	loadingSlots.add(key);
	loadingStartedAt.set(key, Date.now());
	failedSlots.delete(key);
	notifyListeners();
	const job = (async () => {
		try {
			const res = await fetch("/api/illustrate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "visual-aid", kind, ...request }),
			});
			if (!res.ok) throw await sourceResponseError(res);
			const data = (await res.json()) as {
				ok?: boolean;
				error?: string;
				markdown?: string;
				items?: IllustrateItem[];
				fallbackUsed?: boolean;
				searchError?: string;
			};
			if (data.ok === false) throw new Error(data.error ?? `HTTP ${res.status}`);
			if (kind === "search" && !data.items?.length) throw new Error("No prepared illustration");
			writeCachedAid(subjectId, kind, {
				kind,
				...(typeof data.markdown === "string" ? { markdown: data.markdown } : {}),
				...(Array.isArray(data.items) ? { items: data.items } : {}),
				...(data.fallbackUsed && { fallbackUsed: true }),
				...(data.searchError && { searchError: data.searchError }),
			});
			if (kind === "search" || kind === "image") {
				for (const item of data.items ?? []) {
					if (typeof window.Image === "function") {
						const image = new window.Image();
						image.src = item.imageUrl;
					}
				}
			}
		} catch (error) {
			failedSlots.set(key, error instanceof Error ? error.message : String(error));
		} finally {
			loadingSlots.delete(key);
			loadingStartedAt.delete(key);
			inflight.delete(key);
			notifyListeners();
		}
	})();
	inflight.set(key, job);
	return job;
}

export function clearVisualAidCacheForTests(): void {
	memoryAidCache.clear();
	loadingSlots.clear();
	loadingStartedAt.clear();
	failedSlots.clear();
	inflight.clear();
	shownKind.clear();
	try {
		for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
			const k = window.sessionStorage.key(i);
			if (k?.startsWith(STORAGE_PREFIX)) window.sessionStorage.removeItem(k);
		}
	} catch {
		/* ignore */
	}
	notifyListeners();
}

function useVisualAidUpdates(): void {
	const [, setTick] = useState(0);
	useEffect(() => {
		const onUpdate = () => setTick((n) => n + 1);
		listeners.add(onUpdate);
		return () => {
			listeners.delete(onUpdate);
		};
	}, []);
}

const requests = new Map<string, AidRequest>();

const copy = {
	en: {
		groupLabel: "Visual aids",
		diagram: "Schematic",
		image: "AI Figure",
		search: "Search Figure",
		loadingDiagram: "Drawing the schematic (~30s) — you can keep answering.",
		loadingImage: "Generating the AI figure (~30s) — you can keep answering.",
		loadingSearch: "Searching scientific figures…",
		drawingShort: "Drawing (~30s)",
		searchingShort: "Searching…",
		elapsedSuffix: (sec: number) => ` (${sec}s elapsed)`,
		ready: "ready",
		hide: "Hide visual",
		failed: "This one did not come out well.",
		retry: "Try again",
	},
	"zh-CN": {
		groupLabel: "可视化辅助",
		diagram: "原理示意图",
		image: "AI 生成配图",
		search: "搜科学配图",
		loadingDiagram: "正在画示意图，约半分钟，可以先继续答题。",
		loadingImage: "正在画，约半分钟，可以先继续答题。",
		loadingSearch: "正在检索科学配图…",
		drawingShort: "正在画，约半分钟",
		searchingShort: "检索中…",
		elapsedSuffix: (sec: number) => `（已用 ${sec} 秒）`,
		ready: "已就绪",
		hide: "收起图示",
		failed: "这次没画好。",
		retry: "重试",
	},
} as const;

export interface VisualAidControlsProps {
	subjectId: string;
	text: string;
	isUnansweredQuestion?: boolean;
	/** Start the figures in the background as soon as the question shows. */
	prefetch?: boolean;
	/**
	 * When true (default for standalone usage), renders the resulting panel right
	 * below the button group. QuestionDock and PracticeDock pass false and mount
	 * `<VisualAidPanel subjectId={...} />` directly beneath the question/problem text.
	 */
	renderInlinePanel?: boolean;
	className?: string;
}

export function VisualAidControls({
	subjectId,
	text,
	isUnansweredQuestion = false,
	prefetch = true,
	renderInlinePanel = true,
	className,
}: VisualAidControlsProps) {
	const { locale } = useI18n();
	const labels = copy[locale];
	useVisualAidUpdates();
	const request: AidRequest = { text, locale, isUnansweredQuestion };
	requests.set(subjectId, request);

	useEffect(() => {
		if (!prefetch || !text.trim()) return;
		const aidRequest = { text, locale, isUnansweredQuestion };
		for (const kind of ["search", "diagram", "image"] as const) void loadAid(subjectId, kind, aidRequest);
	}, [prefetch, subjectId, text, locale, isUnansweredQuestion]);

	const actions: ReadonlyArray<{ kind: VisualAidKind; label: string; Icon: typeof ShapesIcon }> = [
		{ kind: "diagram", label: labels.diagram, Icon: ShapesIcon },
		{ kind: "image", label: labels.image, Icon: ImageIcon },
		{ kind: "search", label: labels.search, Icon: SearchIcon },
	];
	const active = shownKind.get(subjectId) ?? null;

	return (
		<div className={cn("inline-flex flex-col", className)} data-visual-aid-controls="">
			<div role="group" aria-label={labels.groupLabel} data-testid="visual-aid-controls" className="inline-flex flex-wrap items-center gap-1">
				{actions.map(({ kind, label, Icon }) => {
					const key = slotKey(subjectId, kind);
					const isActive = active === kind;
					const isLoading = loadingSlots.has(key);
					const isReady = !isLoading && Boolean(readCachedAid(subjectId, kind));
					const loadingShort = kind === "search" ? labels.searchingShort : labels.drawingShort;
					return (
						<button
							key={kind}
							type="button"
							data-testid={`visual-aid-btn-${kind}`}
							data-ready={isReady ? "" : undefined}
							aria-pressed={isActive}
							title={isLoading ? `${label} · ${loadingShort}` : undefined}
							aria-label={isReady ? `${label} · ${labels.ready}` : isLoading ? `${label} · ${loadingShort}` : label}
							onClick={(event) => {
								event.stopPropagation();
								shownKind.set(subjectId, isActive ? null : kind);
								if (!isActive && !isReady && !failedSlots.has(key)) void loadAid(subjectId, kind, request);
								notifyListeners();
							}}
							onKeyDown={(event) => {
								if (event.key === " " || event.key === "Enter") event.stopPropagation();
							}}
							className={cn(
								"relative inline-flex min-h-7 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
								isActive
									? "border-primary bg-accent text-foreground"
									: "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
							)}
						>
							{isLoading ? <Loader2Icon className="size-3.5 animate-spin" /> : <Icon className="size-3.5" />}
							<span>{label}</span>
							{isLoading && isActive && <span className="text-[11px] text-muted-foreground">· {loadingShort}</span>}
							{isReady && !isActive && <span aria-hidden className="size-1.5 rounded-full bg-primary" />}
						</button>
					);
				})}
			</div>
			{renderInlinePanel && <VisualAidPanel subjectId={subjectId} className="mt-2" />}
		</div>
	);
}

export function VisualAidPanel({ subjectId, className }: { subjectId: string; className?: string }) {
	const { locale } = useI18n();
	const labels = copy[locale];
	useVisualAidUpdates();
	const kind = shownKind.get(subjectId) ?? null;
	const key = kind ? slotKey(subjectId, kind) : "";
	const isLoading = Boolean(kind && loadingSlots.has(key));
	const [elapsedSec, setElapsedSec] = useState(0);
	useEffect(() => {
		if (!isLoading) {
			setElapsedSec(0);
			return;
		}
		const update = () => {
			const started = loadingStartedAt.get(key);
			setElapsedSec(started ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0);
		};
		update();
		const timer = setInterval(update, 1000);
		return () => clearInterval(timer);
	}, [isLoading, key]);
	if (!kind) return null;
	const cached = readCachedAid(subjectId, kind);
	const title = kind === "diagram" ? labels.diagram : kind === "image" ? labels.image : labels.search;
	const baseLoadingMessage = kind === "diagram" ? labels.loadingDiagram : kind === "image" ? labels.loadingImage : labels.loadingSearch;
	const loadingMessage = elapsedSec > 0 && kind !== "search"
		? `${baseLoadingMessage}${labels.elapsedSuffix(elapsedSec)}`
		: baseLoadingMessage;
	const request = requests.get(subjectId);

	return (
		<section
			data-testid="visual-aid-panel"
			data-visual-aid-kind={kind}
			onClick={(event) => event.stopPropagation()}
			className={cn("mb-3 overflow-hidden rounded-lg border border-border bg-background", className)}
		>
			<div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
				<span className="text-xs font-medium text-muted-foreground">{title}</span>
				<button
					type="button"
					data-testid="visual-aid-close"
					aria-label={labels.hide}
					onClick={(event) => {
						event.stopPropagation();
						shownKind.set(subjectId, null);
						notifyListeners();
					}}
					onKeyDown={(event) => {
						if (event.key === " " || event.key === "Enter") event.stopPropagation();
					}}
					className="inline-flex min-h-7 items-center gap-1 rounded px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					<span>{labels.hide}</span>
					<XIcon className="size-3.5" />
				</button>
			</div>

			<div className="p-3">
				{loadingSlots.has(key) ? (
					<div role="status" data-testid="visual-aid-loading" className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
						<Loader2Icon className="size-4 shrink-0 animate-spin" />
						<span>{loadingMessage}</span>
					</div>
				) : cached?.markdown ? (
					<div data-testid="visual-aid-diagram-content" className="text-sm">
						<ToolContentResponse>{cached.markdown}</ToolContentResponse>
					</div>
				) : cached?.items?.length ? (
					<>
						<IllustrateItemsGallery items={cached.items} compact />
						{cached.searchError && <div className="mt-2 whitespace-pre-wrap break-words text-xs text-muted-foreground">{cached.searchError} <FeedbackEntry error={cached.searchError} /></div>}
						{cached.fallbackUsed && request && <button type="button" onClick={() => void loadAid(subjectId, kind, request, true)}
							className="mt-2 inline-flex min-h-7 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs hover:bg-accent">
							<RotateCcwIcon className="size-3.5" />{labels.retry}
						</button>}
					</>
				) : (
					<div role="alert" data-testid="visual-aid-error" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
						<span className="min-w-0 whitespace-pre-wrap break-words">{failedSlots.get(key) ?? labels.failed}</span>
						<FeedbackEntry error={failedSlots.get(key) ?? labels.failed} />
						{request && (
							<button
								type="button"
								onClick={() => void loadAid(subjectId, kind, request)}
								className="inline-flex min-h-7 items-center gap-1 rounded-md border border-border px-2 py-0.5 font-medium text-foreground hover:bg-accent"
							>
								<RotateCcwIcon className="size-3.5" />
								{labels.retry}
							</button>
						)}
					</div>
				)}
			</div>
		</section>
	);
}
