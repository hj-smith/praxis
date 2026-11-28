"use client";

import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import {
	ChevronLeftIcon,
	ChevronRightIcon,
	LoaderCircleIcon,
	TriangleAlertIcon,
	XIcon,
	LanguagesIcon,
} from "lucide-react";
import { filePathLabel } from "@/src/core";
import { MessageResponse } from "@/components/ai-elements/message";
import { FilePathChip } from "@/components/file-path-chip";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";

export interface SourcePreviewFigure {
	index: number;
	bbox: {
		x: number;
		y: number;
		width: number;
		height: number;
	};
	dataUrl: string;
}

export interface SourcePreviewData {
	ok: true;
	title: string;
	filePath: string;
	ext: string;
	page: number;
	totalPages: number;
	unverified: true;
	kind: "pdf" | "office" | "text";
	pageImageDataUrl?: string;
	figures?: SourcePreviewFigure[];
	textMarkdown?: string;
}

export interface SourcePreviewDrawerProps {
	open: boolean;
	sourceId?: string;
	filePath?: string;
	initialPage?: number;
	title?: string;
	onClose: () => void;
}

function drawerCopy(locale: string) {
	const zh = locale.startsWith("zh");
	return {
		fallbackTitle: zh ? "资料原页预览" : "Source page preview",
		bilingual: zh ? "双语对照阅读" : "Read bilingually",
		unverifiedBadge: zh ? "外部资料·待核验" : "Unverified source",
		close: zh ? "关闭原页预览" : "Close source preview",
		prevPage: zh ? "上一页" : "Previous page",
		nextPage: zh ? "下一页" : "Next page",
		pageStatus: (page: number, total: number) =>
			zh ? `第 ${page} / ${total} 页` : `Page ${page} of ${total}`,
		loading: zh ? "正在加载原页内容…" : "Loading source page…",
		loadFailed: zh
			? "无法加载该原页预览，请核对资料权限后重试。"
			: "Could not load this source page. Verify library access and try again.",
		forbidden: zh
			? "该路径未在资料库或已导入来源中注册，已拒绝访问。"
			: "Access denied: this file is not registered in your library or imported sources.",
		retry: zh ? "重试" : "Retry",
		renderedPageHeading: zh ? "原页画面" : "Rendered page",
		pageImageAlt: (docTitle: string, page: number) =>
			zh ? `${docTitle} 第 ${page} 页画面` : `${docTitle}, page ${page}`,
		figuresHeading: (count: number) =>
			zh ? `提取插图（${count}）` : `Extracted figures (${count})`,
		figureCaption: (idx: number, w: number, h: number) =>
			zh ? `插图 ${idx} · ${w}×${h} px` : `Figure ${idx} · ${w}×${h} px`,
		figureAlt: (docTitle: string, page: number, idx: number) =>
			zh
				? `${docTitle} 第 ${page} 页插图 ${idx}`
				: `${docTitle}, page ${page}, figure ${idx}`,
		textHeading: zh ? "本页内容" : "Page text",
		emptyPage: zh
			? "该页暂无可显示的文字或图像。"
			: "No readable text or image on this page.",
	};
}

export function SourcePreviewDrawer({
	open,
	sourceId,
	filePath,
	initialPage = 1,
	title,
	onClose,
}: SourcePreviewDrawerProps) {
	const { locale } = useI18n();
	const copy = drawerCopy(locale);
	const titleId = useId();
	const closeBtnRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const dragStartedInsideRef = useRef(false);
	const requestSeqRef = useRef(0);

	const normalizedInitialPage = Math.max(1, Math.floor(Number.isFinite(initialPage) ? initialPage : 1));
	const [currentPage, setCurrentPage] = useState<number>(normalizedInitialPage);
	const [preview, setPreview] = useState<SourcePreviewData | null>(null);
	const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
	const [errorCode, setErrorCode] = useState<"forbidden" | "general" | null>(null);

	useEffect(() => {
		if (open) {
			setCurrentPage(normalizedInitialPage);
			setPreview(null);
			setErrorCode(null);
		}
	}, [open, sourceId, filePath, normalizedInitialPage]);

	const loadPage = useCallback(
		async (targetPage: number, signal?: AbortSignal) => {
			if (!sourceId && !filePath) {
				setStatus("error");
				setErrorCode("general");
				return;
			}
			const seq = ++requestSeqRef.current;
			setStatus("loading");
			setErrorCode(null);

			const params = new URLSearchParams();
			if (sourceId) params.set("sourceId", sourceId);
			if (filePath) params.set("filePath", filePath);
			params.set("page", String(Math.max(1, targetPage)));

			try {
				const response = await fetch(`/api/library/preview?${params.toString()}`, {
					cache: "no-store",
					...(signal ? { signal } : {}),
				});
				if (seq !== requestSeqRef.current) return;
				if (!response.ok) {
					setErrorCode(response.status === 403 ? "forbidden" : "general");
					setStatus("error");
					return;
				}
				const data = (await response.json()) as SourcePreviewData;
				if (seq !== requestSeqRef.current) return;
				setPreview(data);
				if (typeof data.page === "number" && data.page !== targetPage) {
					setCurrentPage(data.page);
				}
				setStatus("ready");
			} catch (err) {
				if ((err as { name?: string })?.name === "AbortError") return;
				if (seq !== requestSeqRef.current) return;
				setErrorCode("general");
				setStatus("error");
			}
		},
		[sourceId, filePath],
	);

	useEffect(() => {
		if (!open) return;
		const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
		void loadPage(currentPage, controller?.signal);
		return () => {
			controller?.abort();
		};
	}, [open, currentPage, loadPage]);

	useEffect(() => {
		if (!open || typeof document === "undefined") return;
		const previousActive = document.activeElement as HTMLElement | null;
		closeBtnRef.current?.focus?.();

		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				onClose();
			}
		};
		document.addEventListener("keydown", handleKeyDown);
		return () => {
			document.removeEventListener("keydown", handleKeyDown);
			previousActive?.focus?.();
		};
	}, [open, onClose]);

	if (!open) return null;

	const displayTitle =
		title?.trim() ||
		preview?.title ||
		(filePath ? filePathLabel(filePath) : copy.fallbackTitle);
	const displayPath = preview?.filePath ?? filePath;
	const totalPages = preview?.totalPages ?? Math.max(1, currentPage);
	const hasPageImage = Boolean(preview?.pageImageDataUrl);
	const figures = preview?.figures ?? [];
	const hasFigures = figures.length > 0;
	const hasMarkdown = Boolean(preview?.textMarkdown && preview.textMarkdown.trim().length > 0);

	return (
		<div
			data-testid="source-preview-backdrop"
			onPointerDown={(event) => {
				dragStartedInsideRef.current = event.target !== event.currentTarget;
			}}
			onClick={(event) => {
				if (event.target === event.currentTarget && !dragStartedInsideRef.current) {
					onClose();
				}
				dragStartedInsideRef.current = false;
			}}
			className="lh-no-drag fixed inset-0 z-[80] flex justify-end bg-black/40"
		>
			<div
				ref={panelRef}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				data-testid="source-preview-drawer"
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						onClose();
					}
				}}
				className="flex h-dvh w-full max-w-2xl flex-col border-l border-border bg-background text-foreground shadow-lg"
			>
				<header className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5">
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2">
							<h2 id={titleId} className="min-w-0 break-words text-base font-semibold leading-snug">
								{displayTitle}
							</h2>
							<span
								data-testid="source-preview-unverified"
								className="inline-flex shrink-0 items-center rounded-sm border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning"
							>
								{copy.unverifiedBadge}
							</span>
						</div>
						{displayPath && (
							<div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2">
								<FilePathChip path={displayPath} className="text-xs" />
								<Link href={`/read?filePath=${encodeURIComponent(displayPath)}&page=${currentPage}`} data-testid="source-preview-bilingual"
									className="inline-flex items-center gap-1 text-xs text-primary underline underline-offset-4">
									<LanguagesIcon aria-hidden="true" className="size-3.5" />{copy.bilingual}
								</Link>
							</div>
						)}
					</div>
					<button
						ref={closeBtnRef}
						type="button"
						data-testid="source-preview-close"
						onClick={onClose}
						aria-label={copy.close}
						className="lh-icon-button min-h-11 min-w-11"
					>
						<XIcon aria-hidden="true" className="size-4" />
					</button>
				</header>

				<div className="flex items-center justify-between gap-3 border-b border-border bg-card px-5 py-2">
					<button
						type="button"
						data-testid="source-preview-prev"
						disabled={status === "loading" || currentPage <= 1}
						onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
						className="lh-button min-h-11 px-3 text-xs"
					>
						<ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
						<span>{copy.prevPage}</span>
					</button>
					<span
						data-testid="source-preview-page-indicator"
						className="text-xs font-medium tabular-nums text-muted-foreground"
					>
						{copy.pageStatus(preview?.page ?? currentPage, totalPages)}
					</span>
					<button
						type="button"
						data-testid="source-preview-next"
						disabled={status === "loading" || (preview !== null && currentPage >= preview.totalPages)}
						onClick={() =>
							setCurrentPage((page) =>
								preview ? Math.min(preview.totalPages, page + 1) : page + 1,
							)
						}
						className="lh-button min-h-11 px-3 text-xs"
					>
						<span>{copy.nextPage}</span>
						<ChevronRightIcon aria-hidden="true" className="size-4 shrink-0" />
					</button>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
					{status === "loading" && !preview && (
						<div role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
							<LoaderCircleIcon aria-hidden="true" className="size-4 shrink-0 animate-spin" />
							<span>{copy.loading}</span>
						</div>
					)}

					{status === "error" && (
						<div role="alert" className="py-6">
							<div className="flex items-start gap-2.5 text-sm text-destructive">
								<TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
								<p className="leading-relaxed">
									{errorCode === "forbidden" ? copy.forbidden : copy.loadFailed}
								</p>
							</div>
							{errorCode !== "forbidden" && (
								<button
									type="button"
									onClick={() => void loadPage(currentPage)}
									className="lh-button mt-3 min-h-11 px-3.5 text-xs"
								>
									{copy.retry}
								</button>
							)}
						</div>
					)}

					{preview && status !== "error" && (
						<div className="space-y-5">
							{hasPageImage && (
								<section aria-label={copy.renderedPageHeading}>
									<h3 className="text-sm font-semibold text-foreground">
										{copy.renderedPageHeading}
									</h3>
									{/* eslint-disable-next-line @next/next/no-img-element */}
									<img
										src={preview.pageImageDataUrl}
										alt={copy.pageImageAlt(preview.title, preview.page)}
										data-testid="source-preview-page-image"
										className="mt-2.5 block h-auto w-full rounded-md border border-border bg-white"
									/>
								</section>
							)}

							{hasFigures && (
								<section
									aria-label={copy.figuresHeading(figures.length)}
									data-testid="source-preview-figures"
									className={hasPageImage ? "border-t border-border pt-4" : ""}
								>
									<h3 className="text-sm font-semibold text-foreground">
										{copy.figuresHeading(figures.length)}
									</h3>
									<div className="mt-2.5 grid grid-cols-1 gap-4 sm:grid-cols-2">
										{figures.map((fig) => (
											<figure key={fig.index} className="min-w-0">
												{/* eslint-disable-next-line @next/next/no-img-element */}
												<img
													src={fig.dataUrl}
													alt={copy.figureAlt(preview.title, preview.page, fig.index + 1)}
													data-testid={`source-preview-figure-${fig.index}`}
													className="block h-auto max-h-64 w-full rounded-md border border-border bg-white object-contain"
												/>
												<figcaption className="mt-1.5 text-xs tabular-nums text-muted-foreground">
													{copy.figureCaption(fig.index + 1, fig.bbox.width, fig.bbox.height)}
												</figcaption>
											</figure>
										))}
									</div>
								</section>
							)}

							{hasMarkdown && (
								<section
									aria-label={copy.textHeading}
									data-testid="source-preview-markdown"
									className={hasPageImage || hasFigures ? "border-t border-border pt-4" : ""}
								>
									<h3 className="text-sm font-semibold text-foreground">
										{copy.textHeading}
									</h3>
									<div className="mt-2.5 min-w-0 overflow-x-auto text-sm leading-relaxed">
										<MessageResponse mode="static">{preview.textMarkdown}</MessageResponse>
									</div>
								</section>
							)}

							{!hasPageImage && !hasFigures && !hasMarkdown && (
								<p className="py-6 text-sm text-muted-foreground">{copy.emptyPage}</p>
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
