"use client";

import React, { useState } from "react";
import Link from "next/link";
import { BookOpenIcon } from "lucide-react";
import { messageAnchorId, type RecallResult } from "@/src/core";
import { FilePathChip } from "@/components/file-path-chip";
import { SourcePreviewDrawer } from "@/components/source-preview-drawer";
import { useI18n, useT, type T } from "@/lib/i18n";

export function recallSourceLabel(result: RecallResult, t: T): string {
	const { location } = result;
	if (location && "filePath" in location) {
		return [
			`"${location.filePath}"`,
			...(location.page === undefined ? [] : [t("recall.page", { n: location.page })]),
			...(location.heading ? [location.heading] : []),
		].join(" · ");
	}
	if (location && "chatId" in location) {
		return `${t("recall.teaching")} · ${result.title} · ${t("recall.message", { id: location.messageId })}`;
	}
	return t(result.kind === "proposition" ? "recall.proposition" : "recall.material");
}

export function RecallSource({ result }: { result: RecallResult }) {
	const t = useT();
	const { locale } = useI18n();
	const [previewOpen, setPreviewOpen] = useState(false);
	const { location } = result;
	const zh = locale.startsWith("zh");
	const viewPageLabel = zh ? "查看原页" : "View page";
	const sourceIdParam =
		result.kind === "source" && result.id.startsWith("src_")
			? result.id.split(":")[0]
			: undefined;
	return (
		<div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
			<span>{t("recall.source")}:</span>
			{location && "filePath" in location ? (
				<>
					<FilePathChip path={location.filePath} className="text-xs" />
					{location.page !== undefined && <span>{t("recall.page", { n: location.page })}</span>}
					{location.heading && <span className="break-words">{location.heading}</span>}
					{result.kind === "source" && (
						<span className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-xs text-amber-800 dark:text-amber-200">
							{t("recall.unverifiedSource")}
						</span>
					)}
					<button
						type="button"
						data-testid="recall-view-page"
						onClick={() => setPreviewOpen(true)}
						className="lh-button min-h-11 gap-1 px-2.5 py-1 text-xs"
					>
						<BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0" />
						<span>{viewPageLabel}</span>
					</button>
					<SourcePreviewDrawer
						open={previewOpen}
						sourceId={sourceIdParam}
						filePath={location.filePath}
						initialPage={location.page ?? 1}
						title={result.title}
						onClose={() => setPreviewOpen(false)}
					/>
				</>
			) : location && "chatId" in location ? (
				<Link
					href={`/chat/${encodeURIComponent(location.chatId)}#${encodeURIComponent(messageAnchorId(location.messageId))}`}
					title={recallSourceLabel(result, t)}
					className="rounded underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
				>
					{t("recall.teaching")} · {result.title}
				</Link>
			) : (
				<span>{recallSourceLabel(result, t)}</span>
			)}
		</div>
	);
}

export function RecallReasons({ result, compact = false }: { result: RecallResult; compact?: boolean }) {
	const t = useT();
	const reasons = compact ? result.reasons.slice(0, 1) : result.reasons;
	return (
		<ul className="mt-1 space-y-1 text-xs leading-relaxed text-muted-foreground">
			{reasons.map((reason, index) => (
				<li key={`${reason.code}-${index}`} title={reason.detail}>
					{compact && reason.code === "match"
						? t("recall.suggestionReason", { goal: reason.detail })
						: t(`recall.reason.${reason.code}`)}
					{!compact && <span className="block whitespace-pre-wrap break-words">{reason.detail}</span>}
				</li>
			))}
		</ul>
	);
}
