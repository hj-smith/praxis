"use client";

import { FeedbackEntry } from "@/components/feedback";
import { useEffect, useState } from "react";
import { ExternalLinkIcon, Maximize2Icon, XIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import { cn } from "@/lib/utils";
import type { ArtifactPartProps, IllustrateItem, IllustrateToolDetails } from "@/src/core";

const copy = {
	en: {
		empty: "No matching figures were found for this query.",
		zoomImage: "Zoom illustration",
		closeLightbox: "Close enlarged illustration",
		lightboxLabel: "Enlarged illustration preview",
		openCommons: "Open source page on Wikimedia Commons",
	},
	"zh-CN": {
		empty: "未找到匹配的科学参考配图。",
		zoomImage: "放大查看配图",
		closeLightbox: "关闭放大预览",
		lightboxLabel: "配图放大预览",
		openCommons: "打开 Wikimedia Commons 来源页面",
	},
} as const;

function isIllustrateItem(value: unknown): value is IllustrateItem {
	if (!value || typeof value !== "object") return false;
	const v = value as Partial<IllustrateItem>;
	return (
		typeof v.id === "string" &&
		typeof v.imageUrl === "string" &&
		typeof v.caption === "string" &&
		(v.mode === "generate" || v.mode === "search") &&
		typeof v.sourceLabel === "string"
	);
}

function extractIllustrateItems(output: unknown): IllustrateItem[] | null {
	if (!output) return null;
	if (Array.isArray(output)) {
		return output.filter(isIllustrateItem);
	}
	if (typeof output === "object") {
		const direct = output as Partial<IllustrateToolDetails> & {
			details?: Partial<IllustrateToolDetails>;
		};
		if (Array.isArray(direct.items)) {
			return direct.items.filter(isIllustrateItem);
		}
		if (direct.details && Array.isArray(direct.details.items)) {
			return direct.details.items.filter(isIllustrateItem);
		}
	}
	return null;
}

export function IllustrateItemsGallery({
	items,
	compact = false,
}: {
	items: IllustrateItem[];
	compact?: boolean;
}) {
	const { locale } = useI18n();
	const labels = copy[locale];
	const [zoomItem, setZoomItem] = useState<IllustrateItem | null>(null);

	useEffect(() => {
		if (!zoomItem) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setZoomItem(null);
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [zoomItem]);

	if (items.length === 0) {
		return (
			<div
				data-testid="illustrate-empty"
				className="rounded-md border border-border bg-card px-3.5 py-2.5 text-sm text-muted-foreground"
			>
				{labels.empty}
			</div>
		);
	}

	const multi = items.length > 1;

	return (
		<>
			<div
				data-testid="illustrate-gallery"
				className={cn(
					multi ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : "flex flex-col gap-3",
				)}
			>
				{items.map((item) => (
					<figure
						key={item.id}
						data-testid="illustrate-figure"
						data-illustrate-mode={item.mode}
						className="min-w-0"
					>
						<div className="group relative overflow-hidden rounded-md border border-border bg-card">
							<button
								type="button"
								data-testid={`illustrate-zoom-trigger-${item.id}`}
								aria-label={`${labels.zoomImage}: ${item.caption}`}
								onClick={(event) => {
									event.stopPropagation();
									setZoomItem(item);
								}}
								className="block w-full cursor-zoom-in bg-background text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								{/* eslint-disable-next-line @next/next/no-img-element */}
								<img
									src={item.imageUrl}
									alt={item.caption}
									loading="lazy"
									className={cn(
										"mx-auto block h-auto w-auto max-w-full object-contain",
										compact ? "max-h-64" : multi ? "max-h-72" : "max-h-[28rem]",
									)}
								/>
							</button>
							<button
								type="button"
								data-testid="illustrate-zoom-btn"
								aria-label={labels.zoomImage}
								title={labels.zoomImage}
								onClick={(event) => {
									event.stopPropagation();
									setZoomItem(item);
								}}
								className="absolute top-2 right-2 flex size-8 items-center justify-center rounded-md border border-border bg-background/95 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								<Maximize2Icon className="size-3.5" />
							</button>
						</div>

						<figcaption className="mt-2 flex flex-wrap items-baseline justify-between gap-2">
							<span
								data-testid="illustrate-caption"
								className="min-w-0 flex-1 text-sm leading-snug text-foreground"
							>
								{item.caption}
							</span>
							{item.attributionUrl ? (
								<a
									href={item.attributionUrl}
									target="_blank"
									rel="noopener noreferrer"
									data-testid="illustrate-source-link"
									aria-label={`${item.sourceLabel} — ${labels.openCommons}`}
									onClick={(event) => event.stopPropagation()}
									className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								>
									<span>{item.sourceLabel}</span>
									<ExternalLinkIcon className="size-3" />
								</a>
							) : (
								<span
									data-testid="illustrate-source-badge"
									className="inline-flex shrink-0 items-center rounded border border-border bg-background px-2 py-0.5 text-xs font-medium text-muted-foreground"
								>
									{item.sourceLabel}
								</span>
							)}
						</figcaption>
					</figure>
				))}
			</div>

			{zoomItem && (
				<div
					role="dialog"
					aria-modal="true"
					aria-label={labels.lightboxLabel}
					data-testid="illustrate-lightbox"
					onClick={(event) => {
						event.stopPropagation();
						setZoomItem(null);
					}}
					className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/75 p-4"
				>
					<div
						onClick={(event) => event.stopPropagation()}
						className="flex max-h-[92dvh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-border bg-background"
					>
						<div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
							<span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
								{zoomItem.caption}
							</span>
							<div className="flex shrink-0 items-center gap-2">
								{zoomItem.attributionUrl ? (
									<a
										href={zoomItem.attributionUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex items-center gap-1 rounded border border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
									>
										<span>{zoomItem.sourceLabel}</span>
										<ExternalLinkIcon className="size-3.5" />
									</a>
								) : (
									<span className="inline-flex items-center rounded border border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground">
										{zoomItem.sourceLabel}
									</span>
								)}
								<button
									type="button"
									data-testid="illustrate-lightbox-close"
									aria-label={labels.closeLightbox}
									onClick={(event) => {
										event.stopPropagation();
										setZoomItem(null);
									}}
									className="flex size-9 items-center justify-center rounded-md border border-border bg-card text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								>
									<XIcon className="size-4" />
								</button>
							</div>
						</div>
						<div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-card p-4">
							{/* eslint-disable-next-line @next/next/no-img-element */}
							<img
								src={zoomItem.imageUrl}
								alt={zoomItem.caption}
								className="block max-h-[78dvh] max-w-full object-contain"
							/>
						</div>
					</div>
				</div>
			)}
		</>
	);
}

export function IllustrateArtifactCard({ part }: ArtifactPartProps) {
	if (part.state !== "output-available") {
		return <><ToolCallCard part={part} />{part.state === "output-error" && <FeedbackEntry error={(part as { errorText?: string }).errorText || "课堂配图失败"} />}</>;
	}
	const items = extractIllustrateItems(part.output);
	if (items?.length === 0 && (part.input as { mode?: string } | undefined)?.mode === "planned") return null;
	if (!items) {
		return <ToolCallCard part={part} />;
	}
	return (
		<div className="my-4 w-full max-w-3xl" data-testid="illustrate-artifact-card">
			<IllustrateItemsGallery items={items} />
		</div>
	);
}

export { IllustrateArtifactCard as IllustrateCard };
