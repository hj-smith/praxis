"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	AlertCircleIcon,
	BookMarkedIcon,
	CheckCircle2Icon,
	ClockIcon,
	CompassIcon,
	HelpCircleIcon,
	LayersIcon,
	SparklesIcon,
	XIcon,
} from "lucide-react";
import type { LessonMemoryView, MisconceptionStatus } from "@/src/core";
import { useInteractionLayer } from "@/components/interaction-layers";
import { useT } from "@/lib/i18n/provider";

function formatShortTime(iso: string): string {
	if (!iso) return "";
	const ms = Date.parse(iso);
	if (Number.isNaN(ms)) return iso;
	try {
		return new Intl.DateTimeFormat("zh-CN", {
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		}).format(new Date(ms));
	} catch {
		return iso.slice(0, 16).replace("T", " ");
	}
}

function statusBadgeClass(status: MisconceptionStatus): string {
	if (status === "open") {
		return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
	}
	if (status === "recheck") {
		return "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300";
	}
	return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
}

export function LessonMemoryDialog({
	chatId,
	initialMemory,
	onClose,
}: {
	chatId: string;
	initialMemory?: LessonMemoryView | null;
	onClose: () => void;
}) {
	const t = useT();
	const rootRef = useRef<HTMLDivElement>(null);
	const [memory, setMemory] = useState<LessonMemoryView | null>(initialMemory ?? null);
	const [loading, setLoading] = useState(!initialMemory);
	const [error, setError] = useState<string | null>(null);

	useInteractionLayer({
		kind: "modal",
		enabled: true,
		rootRef,
		onClose: () => {
			onClose();
			return "closed";
		},
	});

	useEffect(() => {
		let live = true;
		setError(null);
		if (!initialMemory) setLoading(true);
		fetch(`/api/chats/${encodeURIComponent(chatId)}?view=memory`)
			.then(async (res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return (await res.json()) as { memory: LessonMemoryView };
			})
			.then((data) => {
				if (live) {
					setMemory(data.memory);
					setLoading(false);
				}
			})
			.catch((err) => {
				if (live) {
					setError(err instanceof Error ? err.message : String(err));
					setLoading(false);
				}
			});
		return () => {
			live = false;
		};
	}, [chatId, initialMemory]);

	const hasAnyContent = Boolean(
		memory && (
			memory.station
			|| memory.misconceptions.length > 0
			|| memory.pendingChecks.length > 0
			|| memory.openPromises.length > 0
			|| memory.sharedAnchors.length > 0
			|| memory.stationSummaries.length > 0
		),
	);

	const openMisconceptionCount = memory?.misconceptions.filter((m) => m.status !== "resolved").length ?? 0;
	const openPromiseCount = memory?.openPromises.filter((p) => p.status === "open").length ?? 0;

	const nodeTitleMap = new Map(
		(memory?.station?.nodes ?? []).map((n) => [n.id, n.title]),
	);

	const body = (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/25 p-4 backdrop-blur-xs"
			onMouseDown={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div
				ref={rootRef}
				role="dialog"
				aria-modal="true"
				aria-label={t("main.lessonMemory")}
				data-testid="lesson-memory-dialog"
				className="flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl"
			>
				{/* Header */}
				<div className="flex items-start justify-between gap-3 border-b border-border/80 px-5 py-4">
					<div className="min-w-0">
						<div className="flex items-center gap-2">
							<BookMarkedIcon className="size-4 shrink-0 text-primary" aria-hidden />
							<h2 className="font-title text-lg font-semibold tracking-tight text-foreground">
								{t("main.lessonMemory")}
							</h2>
							{memory?.updatedAt && (
								<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
									{formatShortTime(memory.updatedAt)}
								</span>
							)}
						</div>
						<p className="mt-0.5 text-xs text-muted-foreground">
							{t("main.lessonMemorySubtitle")}
						</p>
					</div>
					<button
						type="button"
						onClick={onClose}
						aria-label={t("main.close")}
						data-testid="lesson-memory-close"
						className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<XIcon className="size-4" />
					</button>
				</div>

				{/* Content */}
				<div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
					{loading && (
						<p className="py-10 text-center text-sm text-muted-foreground">
							{t("main.lessonMemoryLoading")}
						</p>
					)}
					{error && (
						<div className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
							{t("main.loadFailed", { reason: error })}
						</div>
					)}
					{!loading && !error && !hasAnyContent && (
						<div className="rounded-xl border border-dashed border-border px-5 py-10 text-center text-sm leading-relaxed text-muted-foreground">
							{t("main.lessonMemoryEmpty")}
						</div>
					)}

					{!loading && memory && hasAnyContent && (
						<>
							{/* Summary metrics strip */}
							<div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
								<div className="rounded-xl border border-border/70 bg-background/60 px-3 py-2.5">
									<div className="text-[11px] text-muted-foreground">{t("main.lessonMemoryStation")}</div>
									<div className="mt-0.5 text-sm font-semibold text-foreground">
										{memory.station?.current
											? `第 ${memory.station.current.index}/${memory.station.totalCount} 站`
											: memory.station
												? `${memory.station.visitedCount}/${memory.station.totalCount} 站`
												: "—"}
									</div>
								</div>
								<div className="rounded-xl border border-border/70 bg-background/60 px-3 py-2.5">
									<div className="text-[11px] text-muted-foreground">{t("main.lessonMemoryMisconceptions")}</div>
									<div className="mt-0.5 text-sm font-semibold text-foreground">
										{memory.misconceptions.length}
										{openMisconceptionCount > 0 && (
											<span className="ml-1 text-xs font-normal text-amber-600 dark:text-amber-400">
												({openMisconceptionCount} {t("main.lessonMemoryStatusOpen")})
											</span>
										)}
									</div>
								</div>
								<div className="rounded-xl border border-border/70 bg-background/60 px-3 py-2.5">
									<div className="text-[11px] text-muted-foreground">{t("main.lessonMemoryPromises")}</div>
									<div className="mt-0.5 text-sm font-semibold text-foreground">
										{openPromiseCount} / {memory.openPromises.length}
									</div>
								</div>
								<div className="rounded-xl border border-border/70 bg-background/60 px-3 py-2.5">
									<div className="text-[11px] text-muted-foreground">{t("main.lessonMemoryStations")}</div>
									<div className="mt-0.5 text-sm font-semibold text-foreground">
										{memory.stationSummaries.length}
									</div>
								</div>
							</div>

							{/* L1: Current station & plan nodes */}
							{memory.station && (
								<section className="space-y-2">
									<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
										<CompassIcon className="size-3.5 text-primary" aria-hidden />
										{t("main.lessonMemoryStation")}
									</h3>
									<div className="rounded-xl border border-border/70 bg-background/50 p-3">
										{memory.station.current && (
											<div className="mb-2.5 flex items-center justify-between gap-2">
												<span className="text-sm font-medium text-foreground">
													{memory.station.current.title}
												</span>
												<span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
													第 {memory.station.current.index}/{memory.station.totalCount} 站
												</span>
											</div>
										)}
										<div className="flex flex-wrap gap-1.5">
											{memory.station.nodes.map((node, idx) => (
												<span
													key={node.id}
													className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
														node.status === "current"
															? "border-primary/40 bg-primary/12 font-medium text-primary"
															: node.status === "visited"
																? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
																: "border-border/70 bg-muted/40 text-muted-foreground"
													}`}
												>
													<span>{idx + 1}.</span>
													<span className="max-w-[14rem] truncate">{node.title}</span>
												</span>
											))}
										</div>
									</div>
								</section>
							)}

							{/* L1: Misconception ledger */}
							{memory.misconceptions.length > 0 && (
								<section className="space-y-2" data-testid="lesson-memory-misconceptions">
									<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
										<AlertCircleIcon className="size-3.5 text-amber-500" aria-hidden />
										{t("main.lessonMemoryMisconceptions")}
									</h3>
									<div className="space-y-2">
										{memory.misconceptions.map((item) => (
											<div
												key={item.id}
												className="rounded-xl border border-border/70 bg-background/60 p-3 text-xs"
											>
												<div className="flex flex-wrap items-center gap-1.5">
													<span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusBadgeClass(item.status)}`}>
														{item.status === "open"
															? t("main.lessonMemoryStatusOpen")
															: item.status === "recheck"
																? t("main.lessonMemoryStatusRecheck")
																: t("main.lessonMemoryStatusResolved")}
													</span>
													{item.nodeId && (
														<span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
															{nodeTitleMap.get(item.nodeId) ?? item.nodeId}
														</span>
													)}
													{item.appearedAt && (
														<span className="ml-auto text-[10px] text-muted-foreground">
															{formatShortTime(item.appearedAt)}
														</span>
													)}
												</div>
												<p className="mt-1.5 text-sm font-medium leading-snug text-foreground">
													{item.summary}
												</p>
												{item.learnerQuote && (
													<blockquote className="mt-1.5 border-l-2 border-border pl-2.5 text-xs leading-relaxed text-muted-foreground">
														<span className="font-medium text-foreground/80">{t("main.lessonMemoryQuote")}：</span>
														{item.learnerQuote}
													</blockquote>
												)}
												{item.resolutionNote && (
													<p className="mt-1.5 text-xs text-emerald-700 dark:text-emerald-300">
														{item.resolutionNote}
													</p>
												)}
											</div>
										))}
									</div>
								</section>
							)}

							{/* L1: Pending & skipped checks */}
							{memory.pendingChecks.length > 0 && (
								<section className="space-y-2">
									<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
										<HelpCircleIcon className="size-3.5 text-primary" aria-hidden />
										{t("main.lessonMemoryPending")}
									</h3>
									<div className="space-y-1.5">
										{memory.pendingChecks.map((check) => (
											<div
												key={check.toolCallId}
												className="flex items-start gap-2 rounded-xl border border-border/70 bg-background/50 px-3 py-2 text-xs"
											>
												<span className={`mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
													check.status === "open"
														? "bg-primary/10 text-primary"
														: "bg-muted text-muted-foreground"
												}`}>
													{check.status === "open"
														? t("main.lessonMemoryCheckOpen")
														: t("main.lessonMemoryCheckDismissed")}
												</span>
												<span className="leading-relaxed text-foreground">{check.question}</span>
											</div>
										))}
									</div>
								</section>
							)}

							{/* L1: Open promises */}
							{memory.openPromises.length > 0 && (
								<section className="space-y-2">
									<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
										<ClockIcon className="size-3.5 text-primary" aria-hidden />
										{t("main.lessonMemoryPromises")}
									</h3>
									<div className="space-y-1.5">
										{memory.openPromises.map((promise) => (
											<div
												key={promise.id}
												className="flex items-start gap-2 rounded-xl border border-border/70 bg-background/50 px-3 py-2 text-xs"
											>
												{promise.status === "fulfilled" ? (
													<CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-emerald-500" aria-hidden />
												) : (
													<ClockIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" aria-hidden />
												)}
												<div className="min-w-0 flex-1">
													<span className={promise.status === "fulfilled" ? "text-muted-foreground line-through" : "text-foreground"}>
														{promise.text}
													</span>
													{promise.targetNodeId && (
														<span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
															→ {nodeTitleMap.get(promise.targetNodeId) ?? promise.targetNodeId}
														</span>
													)}
												</div>
												<span className="shrink-0 text-[10px] text-muted-foreground">
													{promise.status === "fulfilled"
														? t("main.lessonMemoryPromiseFulfilled")
														: t("main.lessonMemoryPromiseOpen")}
												</span>
											</div>
										))}
									</div>
								</section>
							)}

							{/* L1: Shared anchors / analogies */}
							{memory.sharedAnchors.length > 0 && (
								<section className="space-y-2">
									<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
										<SparklesIcon className="size-3.5 text-primary" aria-hidden />
										{t("main.lessonMemoryAnchors")}
									</h3>
									<div className="grid gap-2 sm:grid-cols-2">
										{memory.sharedAnchors.map((anchor) => (
											<div
												key={anchor.id}
												className="rounded-xl border border-border/70 bg-background/50 p-3 text-xs"
											>
												<div className="font-medium text-foreground">{anchor.label}</div>
												<p className="mt-1 leading-relaxed text-muted-foreground">{anchor.detail}</p>
											</div>
										))}
									</div>
								</section>
							)}

							{/* L2: Frozen station summaries */}
							{memory.stationSummaries.length > 0 && (
								<section className="space-y-2" data-testid="lesson-memory-stations">
									<h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
										<LayersIcon className="size-3.5 text-primary" aria-hidden />
										{t("main.lessonMemoryStations")}
									</h3>
									<div className="space-y-2.5">
										{memory.stationSummaries.map((station) => (
											<div
												key={station.nodeId}
												className="rounded-xl border border-border/70 bg-background/60 p-3.5 text-xs"
											>
												<div className="flex items-center justify-between gap-2">
													<span className="text-sm font-medium text-foreground">{station.title}</span>
													<span className="text-[10px] text-muted-foreground">
														{formatShortTime(station.frozenAt)}
													</span>
												</div>
												<div className="mt-2 space-y-1.5 leading-relaxed">
													<p className="text-foreground/90">
														<span className="font-medium text-muted-foreground">{t("main.lessonMemoryCovered")}：</span>
														{station.covered}
													</p>
													{station.stuckPoint && (
														<p className="text-amber-700 dark:text-amber-300">
															<span className="font-medium">{t("main.lessonMemoryStuck")}：</span>
															{station.stuckPoint}
														</p>
													)}
													{station.breakthrough && (
														<p className="text-emerald-700 dark:text-emerald-300">
															<span className="font-medium">{t("main.lessonMemoryBreakthrough")}：</span>
															{station.breakthrough}
														</p>
													)}
												</div>
											</div>
										))}
									</div>
								</section>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	);

	return typeof document === "undefined" ? null : createPortal(body, document.body);
}
