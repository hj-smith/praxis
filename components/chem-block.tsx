"use client";

import { useState } from "react";
import { MaximizeIcon } from "lucide-react";
import { useIsCodeFenceIncomplete } from "streamdown";
import { parseChemFence, type ChemSpecies, type ParsedChemBlock } from "@/src/core";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { CopyCorner } from "@/components/md-blocks";
import { useSessionMermaid } from "@/components/session-overlay";
import { Hint } from "@/components/ui/hint";
import { useI18n } from "@/lib/i18n";

export function chemSpeciesImageUrl(species: ChemSpecies): string {
	const base = `/api/chem?smiles=${encodeURIComponent(species.smiles)}`;
	return species.label ? `${base}&label=${encodeURIComponent(species.label)}` : base;
}

function escapeXmlAttr(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

async function fetchChemDataUri(species: ChemSpecies): Promise<string | null> {
	try {
		const res = await fetch(chemSpeciesImageUrl(species));
		if (!res.ok) return null;
		const contentType = (res.headers.get("Content-Type") ?? "image/png").split(";")[0]!.trim();
		const buf = new Uint8Array(await res.arrayBuffer());
		if (buf.byteLength === 0) return null;
		return `data:${contentType};base64,${bytesToBase64(buf)}`;
	} catch {
		return null;
	}
}

/**
 * Composes a standalone vector sheet for the session fullscreen pan/zoom overlay
 * (`SessionMermaidContext.openFigure`), embedding fetched molecule renders as data URIs.
 */
async function buildFullscreenChemSvg(parsed: ParsedChemBlock): Promise<string> {
	const isReaction = parsed.kind === "reaction" && parsed.products.length > 0;
	const leftData = await Promise.all(parsed.reactants.map(fetchChemDataUri));
	const rightData = isReaction ? await Promise.all(parsed.products.map(fetchChemDataUri)) : [];

	const cardW = 240;
	const opW = 48;
	const arrowW = 128;
	const padX = 32;
	const topY = parsed.title ? 56 : 24;
	const imgH = 168;
	const totalH = topY + imgH + 72 + (parsed.note ? 36 : 0);

	const leftWidth =
		parsed.reactants.length * cardW + Math.max(0, parsed.reactants.length - 1) * opW;
	const rightWidth = isReaction
		? parsed.products.length * cardW + Math.max(0, parsed.products.length - 1) * opW
		: 0;
	const totalW = Math.max(
		360,
		padX * 2 + leftWidth + (isReaction ? arrowW + rightWidth : 0),
	);

	const parts: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`,
		`<rect width="${totalW}" height="${totalH}" fill="#ffffff"/>`,
		`<g font-family="Barlow, 'Noto Sans SC', ui-sans-serif, system-ui, sans-serif" fill="#1f2a1f">`,
	];

	if (parsed.title) {
		parts.push(
			`<text x="${totalW / 2}" y="34" text-anchor="middle" font-size="16" font-weight="600">${escapeXmlAttr(parsed.title)}</text>`,
		);
	}

	let cursorX = (totalW - (leftWidth + (isReaction ? arrowW + rightWidth : 0))) / 2;

	const appendSpeciesRow = (items: ChemSpecies[], dataUris: Array<string | null>) => {
		items.forEach((sp, idx) => {
			if (idx > 0) {
				parts.push(
					`<text x="${cursorX + opW / 2}" y="${topY + imgH / 2 + 6}" text-anchor="middle" font-size="22" font-weight="500" fill="#53614f">+</text>`,
				);
				cursorX += opW;
			}
			const uri = dataUris[idx];
			if (uri) {
				parts.push(
					`<image href="${uri}" x="${cursorX + 12}" y="${topY}" width="${cardW - 24}" height="${imgH}" preserveAspectRatio="xMidYMid meet"/>`,
				);
			} else {
				parts.push(
					`<text x="${cursorX + cardW / 2}" y="${topY + imgH / 2}" text-anchor="middle" font-size="16" font-weight="600">${escapeXmlAttr(sp.smiles)}</text>`,
				);
			}
			if (sp.label) {
				parts.push(
					`<text x="${cursorX + cardW / 2}" y="${topY + imgH + 24}" text-anchor="middle" font-size="13.5" font-weight="600" fill="#1f2a1f">${escapeXmlAttr(sp.label)}</text>`,
				);
			}
			parts.push(
				`<text x="${cursorX + cardW / 2}" y="${topY + imgH + (sp.label ? 44 : 26)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="12" fill="#53614f">${escapeXmlAttr(sp.smiles.slice(0, 34))}</text>`,
			);
			cursorX += cardW;
		});
	};

	appendSpeciesRow(parsed.reactants, leftData);

	if (isReaction) {
		const midY = topY + imgH / 2;
		const x1 = cursorX + 16;
		const x2 = cursorX + arrowW - 16;
		if (parsed.conditions) {
			parts.push(
				`<text x="${cursorX + arrowW / 2}" y="${midY - 12}" text-anchor="middle" font-size="12.5" font-weight="500" fill="#53614f">${escapeXmlAttr(parsed.conditions)}</text>`,
			);
		}
		parts.push(
			`<line x1="${x1}" y1="${midY}" x2="${x2}" y2="${midY}" stroke="#1f2a1f" stroke-width="2" stroke-linecap="round"/>`,
			`<path d="M${x2 - 9} ${midY - 5}L${x2} ${midY}L${x2 - 9} ${midY + 5}" fill="none" stroke="#1f2a1f" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
		);
		cursorX += arrowW;
		appendSpeciesRow(parsed.products, rightData);
	}

	if (parsed.note) {
		parts.push(
			`<text x="${totalW / 2}" y="${totalH - 14}" text-anchor="middle" font-size="12.5" fill="#53614f">${escapeXmlAttr(parsed.note)}</text>`,
		);
	}

	parts.push(`</g></svg>`);
	return parts.join("");
}

function ChemSpeciesItem({
	species,
	zh,
	onExpandSpecies,
}: {
	species: ChemSpecies;
	zh: boolean;
	onExpandSpecies?: (species: ChemSpecies) => void;
}) {
	const [imageError, setImageError] = useState<{ url: string; detail?: string } | null>(null);
	const imgUrl = chemSpeciesImageUrl(species);
	const failedImage = imageError?.url === imgUrl ? imageError : null;
	const altText = species.label ? `${species.label} (${species.smiles})` : species.smiles;

	const handleImageError = async () => {
		if (failedImage) return;
		setImageError({ url: imgUrl });
		let detail = zh ? "化学结构图加载失败" : "Could not load the chemical structure image";
		try {
			const response = await fetch(imgUrl);
			if (!response.ok) {
				const body = await response.text();
				detail = body || `HTTP ${response.status}`;
				try {
					const payload = JSON.parse(body) as { error?: unknown } | null;
					if (typeof payload?.error === "string") detail = payload.error;
				} catch { /* Preserve a plain-text error body. */ }
			}
		} catch (error) {
			detail = error instanceof Error ? error.message : String(error);
		}
		setImageError(current => current?.url === imgUrl ? { url: imgUrl, detail } : current);
	};

	return (
		<div
			data-testid="chem-species"
			className="flex min-w-32 max-w-64 flex-col items-center gap-1.5 px-1"
		>
			{failedImage ? null : onExpandSpecies ? (
				<button
					type="button"
					onClick={(e) => {
						blurAfterPointerClick(e);
						onExpandSpecies(species);
					}}
					aria-label={
						zh
							? `全屏查看结构：${species.label ?? species.smiles}`
							: `Inspect structure full-screen: ${species.label ?? species.smiles}`
					}
					className="rounded-md p-1 transition-colors hover:bg-accent/50"
				>
					{/* eslint-disable-next-line @next/next/no-img-element */}
					<img
						src={imgUrl}
						alt={altText}
						loading="lazy"
						onError={handleImageError}
						className="mx-auto block h-auto max-h-40 w-auto max-w-full object-contain mix-blend-multiply contrast-105 dark:mix-blend-screen dark:invert dark:hue-rotate-180 dark:contrast-110"
					/>
				</button>
			) : (
				/* eslint-disable-next-line @next/next/no-img-element */
				<img
					src={imgUrl}
					alt={altText}
					loading="lazy"
					onError={handleImageError}
					className="mx-auto block h-auto max-h-40 w-auto max-w-full object-contain mix-blend-multiply contrast-105 dark:mix-blend-screen dark:invert dark:hue-rotate-180 dark:contrast-110"
				/>
			)}

			{species.label && (
				<span
					data-testid="chem-species-label"
					className="text-center text-xs font-medium text-foreground"
				>
					{species.label}
				</span>
			)}

			<div className="flex max-w-full items-center justify-center gap-1">
				<code
					data-testid="chem-species-smiles"
					title={species.smiles}
					className="max-w-44 truncate font-mono text-xs text-muted-foreground opacity-75 transition-opacity group-hover/md:opacity-100"
				>
					{species.smiles}
				</code>
				<CopyCorner
					getText={() => species.smiles}
					label={
						zh
							? `复制 SMILES：${species.label ?? species.smiles}`
							: `Copy SMILES: ${species.label ?? species.smiles}`
					}
				/>
			</div>
			{failedImage?.detail && (
				<p role="alert" data-testid="chem-species-error" className="max-w-full break-words whitespace-pre-wrap text-xs text-destructive">
					{failedImage.detail}
				</p>
			)}
		</div>
	);
}

export function ChemBlock({
	source,
	incomplete,
}: {
	source: string;
	incomplete?: boolean;
}) {
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const overlay = useSessionMermaid();
	const fenceIncomplete = useIsCodeFenceIncomplete();
	const isIncomplete = incomplete ?? fenceIncomplete;

	if (isIncomplete) {
		return (
			<div
				data-testid="md-chem"
				data-chem-streaming="true"
				aria-busy="true"
				className="my-3 flex items-center gap-2.5 rounded-lg border border-border bg-card px-4 py-5 text-xs text-muted-foreground"
			>
				<span className="inline-block size-3.5 shrink-0 animate-spin rounded-full border border-current border-b-2" />
				<span>{zh ? "正在解析化学结构…" : "Rendering chemical structure…"}</span>
			</div>
		);
	}

	const parsed = parseChemFence(source);
	const hasSpecies = parsed.reactants.length > 0 || parsed.products.length > 0;
	const isReaction = parsed.kind === "reaction" && parsed.products.length > 0;

	if (!hasSpecies) {
		return (
			<figure
				data-testid="md-chem"
				className="group/md relative my-3 rounded-lg border border-border bg-card px-4 py-3 text-xs text-muted-foreground"
			>
				{zh ? "未提供可解析的化学结构。" : "No chemical structure provided."}
			</figure>
		);
	}

	const openInOverlay = (targetBlock: ParsedChemBlock) => {
		if (!overlay) return;
		const isDark =
			typeof document !== "undefined" &&
			document.documentElement.classList.contains("dark");
		void buildFullscreenChemSvg(targetBlock).then((svgDoc) => {
			if (typeof overlay.openFigure === "function") {
				overlay.openFigure(svgDoc, isDark);
			} else {
				overlay.openMermaid(svgDoc);
			}
		});
	};

	const handleExpandSingleSpecies = overlay
		? (sp: ChemSpecies) =>
				openInOverlay({
					kind: "molecule",
					title: sp.label,
					reactants: [sp],
					products: [],
				})
		: undefined;

	return (
		<figure
			data-testid="md-chem"
			data-chem-kind={isReaction ? "reaction" : "molecule"}
			className="group/md relative my-3 rounded-lg border border-border bg-card px-4 py-3.5"
		>
			<div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-0.5">
				<CopyCorner
					getText={() => source.trim()}
					label={zh ? "复制化学式源码" : "Copy chemical block source"}
				/>
				{overlay && (
					<Hint label={zh ? "全屏查看" : "Open full-screen"} side="bottom">
						<button
							type="button"
							aria-label={zh ? "全屏放大化学结构" : "Expand chemical structure"}
							data-testid="md-chem-expand"
							className="flex size-6 items-center justify-center rounded-md text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/md:opacity-100"
							onClick={(e) => {
								blurAfterPointerClick(e);
								openInOverlay(parsed);
							}}
						>
							<MaximizeIcon className="size-3.5" />
						</button>
					</Hint>
				)}
			</div>

			{parsed.title && (
				<div
					data-testid="chem-title"
					className="mb-2.5 pr-14 text-sm font-semibold text-foreground"
				>
					{parsed.title}
				</div>
			)}

			<div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-4 py-1.5">
				{parsed.reactants.map((sp, idx) => (
					<div key={`r-${idx}-${sp.smiles}`} className="flex items-center gap-x-3">
						{idx > 0 && (
							<span
								aria-hidden="true"
								className="select-none text-base font-medium text-muted-foreground"
							>
								+
							</span>
						)}
						<ChemSpeciesItem
							species={sp}
							zh={zh}
							onExpandSpecies={handleExpandSingleSpecies}
						/>
					</div>
				))}

				{isReaction && (
					<div
						data-testid="chem-reaction-arrow"
						className="flex min-w-20 flex-col items-center justify-center px-1.5 text-foreground"
					>
						{parsed.conditions && (
							<span
								data-testid="chem-conditions"
								className="mb-1 max-w-44 text-center text-xs font-medium text-muted-foreground"
							>
								{parsed.conditions}
							</span>
						)}
						<svg
							viewBox="0 0 80 16"
							className="h-4 w-20 shrink-0 text-foreground"
							fill="none"
							role="img"
							aria-label={zh ? "反应生成" : "Reaction yields"}
						>
							<line
								x1="3"
								y1="8"
								x2="73"
								y2="8"
								stroke="currentColor"
								strokeWidth="1.75"
								strokeLinecap="round"
							/>
							<path
								d="M66 3.5L75 8L66 12.5"
								stroke="currentColor"
								strokeWidth="1.75"
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</svg>
					</div>
				)}

				{isReaction &&
					parsed.products.map((sp, idx) => (
						<div key={`p-${idx}-${sp.smiles}`} className="flex items-center gap-x-3">
							{idx > 0 && (
								<span
									aria-hidden="true"
									className="select-none text-base font-medium text-muted-foreground"
								>
									+
								</span>
							)}
							<ChemSpeciesItem
								species={sp}
								zh={zh}
								onExpandSpecies={handleExpandSingleSpecies}
							/>
						</div>
					))}
			</div>

			{!isReaction && parsed.conditions && (
				<div
					data-testid="chem-conditions"
					className="mt-2 text-center text-xs text-muted-foreground"
				>
					{parsed.conditions}
				</div>
			)}

			{parsed.note && (
				<figcaption
					data-testid="chem-note"
					className="mt-2.5 border-t border-border pt-2 text-xs leading-relaxed text-muted-foreground"
				>
					{parsed.note}
				</figcaption>
			)}
		</figure>
	);
}
