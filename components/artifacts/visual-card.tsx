"use client";
import { useT } from "@/lib/i18n";

import { useContext, useState } from "react";
import { ChatActionsContext } from "@/components/chat";
import { DownloadIcon, MaximizeIcon } from "lucide-react";
import { InvertDiscIcon } from "@/components/artifacts/invert-disc";
import { Toggle } from "@/components/settings/controls";
import { useSessionMermaid } from "@/components/session-overlay";
import { downloadFile } from "@/components/artifacts/download";
import { DispatchCard } from "@/components/artifacts/dispatch-card";
import { SvgImage } from "@/components/artifacts/svg-image";
import { embedLearnerImage, type ArtifactPartProps, type VisualResult } from "@/src/core";
import { useImageSnapshot } from "./use-image-snapshot";

/**
 * Visual artifact card (W6 → ack protocol): the tool part's output is the
 * dispatch ack, so the tool-call box is the DispatchCard (live status via
 * the chat view's jobs feed). The SVG itself renders from the steer message
 * (sub-agent result delivery) via VisualOutputCard.
 *
 * Both display modes use an SVG image document: generated markup and its
 * styles never join the app's DOM. Downloads still contain the original SVG.
 */

/** The svg root's DECLARED width in px, when there is one — the natural
 *  size the card displays at instead of stretching to full width (owner,
 *  2026-10-07). %, em, "auto", or a missing attribute → null (the caller
 *  falls back to full-width). Pure. */
export function svgNaturalWidth(svg: string): number | null {
	const m = /<svg\b[^>]*?\bwidth\s*=\s*["']([^"']+)["'][^>]*>/i.exec(svg);
	if (!m) return null;
	const value = m[1]!.trim();
	const px = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value);
	if (!px) return null;
	const n = Number.parseFloat(px[1]!);
	return Number.isFinite(n) && n > 0 ? n : null;
}

export function VisualCard({ part }: ArtifactPartProps) {
	if (part.state !== "output-available") return null;
	return <DispatchCard toolCallId={part.toolCallId} kind="visual" />;
}

/** Apply a persisted toggle only after the server confirms the save. */
export function useArtifactInversion(initialInverted: boolean, messageId?: string) {
	const { chatId } = useContext(ChatActionsContext) ?? {};
	const [inverted, setInverted] = useState(initialInverted);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string>();

	async function toggleInverted(next: boolean) {
		if (!chatId || !messageId) { setInverted(next); return; }
		setSaving(true);
		try {
			const response = await fetch(`/api/chats/${chatId}/artifact-ui`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { messageId, inverted: next } }),
			});
			if (!response.ok) {
				const text = await response.text();
				const body = response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null;
				throw new Error(body?.error ?? (text || `HTTP ${response.status}`));
			}
			setInverted(next);
			setSaveError(undefined);
		} catch (error) {
			setSaveError(error instanceof Error ? error.message : String(error));
		} finally {
			setSaving(false);
		}
	}

	return { inverted, saving, saveError, toggleInverted };
}

/** The figure itself — exported: the steer card renders the delivered artifact. */
export function VisualOutputCard({
	output,
	messageId,
	initialInverted = false,
}: {
	output: unknown;
	messageId?: string;
	initialInverted?: boolean;
}) {
	const t = useT();
	const result = output as VisualResult | undefined;
	const snapshot = useImageSnapshot(result?.image?.snapshotId);
	const svg = result?.image && snapshot.image ? embedLearnerImage(result.svg, snapshot.image) : result?.svg ?? "";
	const overlay = useSessionMermaid();
	const { inverted, saving, saveError, toggleInverted } = useArtifactInversion(initialInverted, messageId);
	const natural = result && typeof result.svg === "string" ? svgNaturalWidth(result.svg) : null;
	if (!result || typeof result.svg !== "string") {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				{t("graph.figure.completed.but.the.result.could.not.be.displayed")}
			</div>
		);
	}
	const failed = result.svg.length === 0;
	// An annotated learner image (issue #363) is a photo: inverting it
	// shows a negative, so it never inverts and shows no switch.
	const invertible = result.image === undefined;
	const shownInverted = invertible && inverted;
	if (failed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="visual-card-failed">
				<div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					{t("graph.figure")}
					<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">{t("graph.failed")}</span>
				</div>
				<p className="mt-2 text-sm text-muted-foreground">{result.notes ?? t("graph.the.figure.could.not.be.drawn")}</p>
			</div>
		);
	}
	if (result.image && !snapshot.image) return <div className="my-4 text-sm text-muted-foreground" role="status">{snapshot.failed ? t("graph.image.snapshot.could.not.be.loaded") : t("graph.loading.image")}</div>;
	return (
		/* NO CARD CHROME (owner round, 2026-10-07): the figure is document
		   material — no border, no padding box. Image first, then the CAPTION
		   ROW below: "Figure" left, the controls right, both edges following
		   the IMAGE's own width (the wrapper carries the natural-sizing law,
		   so the row hugs a centered narrow figure, not the column). */
		<div
			className={
				!invertible || natural !== null
					? "my-4 mx-auto w-fit max-w-full"
					: "my-4 w-full"
			}
			data-testid="visual-card"
		>
			{/* Ordinary figures keep their natural-width/full-width sizing law.
			   Learner-image annotations use intrinsic auto sizing with a 60vh cap;
			   width and height shrink together, with no cropping or enlargement.
			   The invert filter rides the bg-white holder, so the backing flips
			   white→black together with the strokes; transparent areas ARE the
			   backing. */}
			<div
				className={
					!invertible || natural !== null
						? "w-fit max-w-full overflow-hidden rounded-lg bg-white"
						: "w-full overflow-hidden rounded-lg bg-white"
				}
				style={{ filter: shownInverted ? "invert(1) hue-rotate(180deg)" : undefined }}
				data-testid="visual-svg"
			>
				<SvgImage
					svg={svg}
					width={natural ?? undefined}
					className={
						!invertible
							? "block h-auto w-auto max-h-[60vh] max-w-full"
							: natural !== null ? "block h-auto max-w-full" : "block h-auto w-full"
					}
				/>
			</div>
			<div className={
				!invertible
					? "mt-2 flex w-0 min-w-full flex-wrap items-center justify-between gap-2"
					: "mt-2 flex items-center justify-between gap-2"
			}>
				<div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t("graph.figure")}</div>
				<div className={!invertible ? "ml-auto flex items-center gap-1.5" : "flex items-center gap-1.5"}>
					{/* The invert affordance (owner round, 2026-10-07): the disc IS
					    the half-filled contrast circle; the tooltip names it. */}
					{invertible && (
						<Toggle
							checked={inverted}
							disabled={saving}
							onChange={toggleInverted}
							label={t("graph.invert.figure.brightness")}
							title={t("graph.invert.colors")}
							discIcon={<InvertDiscIcon className="size-3" />}
						/>
					)}
					<button
						type="button"
						aria-label={t("graph.download.figure.as.svg")}
						title={t("graph.download.as.svg")}
						onClick={() => downloadFile("figure.svg", svg, "image/svg+xml")}
						data-testid="visual-download"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<DownloadIcon className="size-3.5" />
					</button>
					{overlay && (
						<button
							type="button"
							aria-label={t("graph.open.figure.fullscreen")}
							title={t("graph.open.fullscreen")}
							onClick={() => overlay.openFigure(svg, shownInverted)}
							data-testid="visual-open"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<MaximizeIcon className="size-3.5" />
						</button>
					)}
				</div>
			</div>
			{saveError && <p role="alert" className="mt-1 break-words text-xs text-error">{t("graph.invert.saveFailed", { reason: saveError })}</p>}
		</div>
	);
}
