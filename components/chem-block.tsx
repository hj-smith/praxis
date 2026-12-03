"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { MaximizeIcon, XIcon } from "lucide-react";
import { useIsCodeFenceIncomplete } from "streamdown";
import { parseChemFence, resolveCommonChemSmiles, type ChemSpecies, type ParsedChemBlock } from "@/src/core";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { HostDialog } from "@/components/host-dialog";
import { CopyCorner } from "@/components/md-blocks";
import { MermaidOverlay, useSessionMermaid } from "@/components/session-overlay";
import { Hint } from "@/components/ui/hint";
import { useI18n } from "@/lib/i18n";

const MIN_SCALE = 14 / 34; // 14 CSS px per nominal 34 px PubChem bond.
const MAX_SCALE = 0.85;
const GAP = 12;
const ARROW_WIDTH = 128;
const PLUS_WIDTH = 22;
const MIN_SPECIES_WIDTH = 108;
const LABEL_WIDTH = 144;

type Entry = { species: ChemSpecies } | { operator: "+" | "→" };
type ReportWidth = (url: string, width: number) => void;
type ExpandSpecies = (species: ChemSpecies) => void;

export function chemSpeciesImageUrl(species: ChemSpecies): string {
	const params = new URLSearchParams({ smiles: species.smiles, view: "compact" });
	if (species.label) params.set("label", species.label);
	return "/api/chem?" + params;
}

function parseCaption(species: ChemSpecies): ChemSpecies {
	if (species.label) return species;
	// Branched SMILES can precede a caption pasted with either style of parentheses.
	const match = /^(\S+?)(?:\s+\((.+)\)|\s+\[(.+)\]|\s*（(.+)）)$/.exec(species.smiles);
	const label = (match?.[2] ?? match?.[3] ?? match?.[4])?.trim();
	return match && label ? { ...species, smiles: resolveCommonChemSmiles(match[1]!).smiles, label } : species;
}

function entriesFor(parsed: ParsedChemBlock): Entry[] {
	const group = (species: ChemSpecies[]) => species.flatMap<Entry>((sp, i) =>
		i === 0 ? [{ species: sp }] : [{ operator: "+" }, { species: sp }],
	);
	return [
		...group(parsed.reactants),
		...(parsed.kind === "reaction" && parsed.products.length > 0
			? [{ operator: "→" } as const, ...group(parsed.products)]
			: []),
	];
}

function formatFormula(formula: string): string {
	return formula.replace(/([A-Za-z)])(\d+)/g, (_, element: string, digits: string) =>
		element + digits.replace(/\d/g, digit => "₀₁₂₃₄₅₆₇₈₉"[Number(digit)]!),
	);
}

function shortNotation(smiles: string): string {
	return smiles.length > 20 ? smiles.slice(0, 19) + "…" : smiles;
}

async function fetchDrawing(species: ChemSpecies, signal: AbortSignal) {
	try {
		const response = await fetch(chemSpeciesImageUrl(species), { signal });
		if (!response.ok) return null;
		const blob = await response.blob();
		const uri = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result));
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(blob);
		});
		const image = new Image();
		image.src = uri;
		await image.decode();
		return { uri, width: image.naturalWidth, height: image.naturalHeight };
	} catch {
		return null;
	}
}

async function buildFullscreenChemSvg(parsed: ParsedChemBlock, signal: AbortSignal): Promise<string> {
	const entries = entriesFor(parsed);
	const drawings = await Promise.all(entries.map(entry =>
		"species" in entry ? fetchDrawing(entry.species, signal) : null,
	));
	const widths = entries.map((entry, i) => "species" in entry
		? Math.max(drawings[i]?.width ?? 0, MIN_SPECIES_WIDTH)
		: entry.operator === "→" ? ARROW_WIDTH : PLUS_WIDTH);
	const padding = 24;
	const width = widths.reduce((sum, cell) => sum + cell, 0) + GAP * (entries.length - 1) + 2 * padding;
	const height = Math.max(120, ...drawings.map(drawing => drawing?.height ?? 0)) + 2 * padding;
	const cy = height / 2;
	let x = padding;
	const parts = entries.map((entry, i) => {
		const cell = widths[i]!;
		const cx = x + cell / 2;
		x += cell + GAP;
		if ("operator" in entry && entry.operator === "→") {
			return `<path d="M${cx - 47} ${cy}h94m-9 -5 9 5-9 5" fill="none" stroke="#1f2a1f" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
		}
		const drawing = drawings[i];
		if (!drawing) return `<text x="${cx}" y="${cy + 7}" text-anchor="middle">${"operator" in entry ? "+" : "?"}</text>`;
		return `<image href="${drawing.uri}" x="${cx - drawing.width / 2}" y="${cy - drawing.height / 2}" width="${drawing.width}" height="${drawing.height}"/>`;
	});
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="white"/><g font-family="system-ui,sans-serif" font-size="22" fill="#1f2a1f">${parts.join("")}</g></svg>`;
}

function ChemInspector({ parsed, zh, onClose }: { parsed: ParsedChemBlock; zh: boolean; onClose: () => void }) {
	const [svg, setSvg] = useState<string | null>(null);
	const title = parsed.title ?? (zh ? "化学结构" : "Chemical structure");
	const inverted = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
	useEffect(() => {
		const controller = new AbortController();
		void buildFullscreenChemSvg(parsed, controller.signal).then(result => {
			if (!controller.signal.aborted) setSvg(result);
		});
		return () => controller.abort();
	}, [parsed]);

	return (
		<HostDialog open onClose={onClose} aria-label={title}
			frame={<section className="flex h-dvh flex-col bg-background text-foreground" data-testid="chem-inspector" />}>
			<header className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
				<div className="min-w-0">
					<h2 className="break-words text-base font-semibold">{title}</h2>
					{parsed.conditions && <p className="break-words text-sm text-muted-foreground">{parsed.conditions}</p>}
				</div>
				{!svg && <button type="button" className="lh-icon-button shrink-0" onClick={onClose} aria-label={zh ? "关闭" : "Close"}>
					<XIcon className="size-4" />
				</button>}
			</header>
			<div className="relative min-h-0 flex-1">
				{svg
					? <MermaidOverlay svg={svg} inverted={inverted} onClose={onClose} />
					: <p role="status" className="p-4 text-sm text-muted-foreground">{zh ? "正在加载化学结构…" : "Loading chemical structure…"}</p>}
			</div>
			<div className="max-h-[40dvh] overflow-y-auto border-t border-border px-4 py-2">
				{[...parsed.reactants, ...parsed.products].map((species, index) => (
					<div key={index} className="flex min-h-11 items-center justify-between gap-3 py-1">
						<div className="min-w-0">
							{species.label && species.label !== title && <p className="break-words text-sm">{species.label}</p>}
							<code data-testid="chem-species-smiles" className="block [overflow-wrap:anywhere] font-mono text-sm text-muted-foreground">{species.smiles}</code>
						</div>
						<CopyCorner className="shrink-0 [&_button]:size-11 [&_button]:opacity-100"
							label={zh ? `复制 SMILES：${species.label ?? species.smiles}` : `Copy SMILES: ${species.label ?? species.smiles}`}
							getText={() => species.smiles}
						/>
					</div>
				))}
				{parsed.note && <p className="pb-2 text-sm text-muted-foreground">{parsed.note}</p>}
			</div>
		</HostDialog>
	);
}

function ChemSpeciesItem({ species, zh, column, displayWidth, onSize, onExpand }: {
	species: ChemSpecies;
	zh: boolean;
	column?: number;
	displayWidth?: number;
	onSize?: ReportWidth;
	onExpand?: ExpandSpecies;
}) {
	const imgUrl = chemSpeciesImageUrl(species);
	const { smiles, label, formulaHint } = species;
	const [imageError, setImageError] = useState<{ url: string; detail?: string }>();
	const [formula, setFormula] = useState<{ smiles: string; value: string | null }>();
	const failed = imageError?.url === imgUrl ? imageError : null;
	const fetchedFormula = formula?.smiles === smiles ? formula.value : undefined;

	useEffect(() => {
		if (label || formulaHint) return;
		const controller = new AbortController();
		const findFormula = async () => {
			let value: string | null = null;
			try {
				const response = await fetch("/api/chem?" + new URLSearchParams({ smiles, view: "formula" }), { signal: controller.signal });
				if (response.ok) {
					const payload = await response.json() as { formula?: string };
					value = payload.formula || null;
				}
			} catch { /* The SMILES fallback covers unknown and offline compounds. */ }
			if (!controller.signal.aborted) setFormula({ smiles, value });
		};
		void findFormula();
		return () => controller.abort();
	}, [formulaHint, label, smiles]);

	const handleImageError = async () => {
		if (failed) return;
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

	const reportWidth = useCallback((node: HTMLImageElement | null) => {
		if (node?.naturalWidth) onSize?.(imgUrl, node.naturalWidth);
	}, [imgUrl, onSize]);
	const chemicalFormula = formulaHint || fetchedFormula;
	const name = label || (chemicalFormula ? formatFormula(chemicalFormula) : fetchedFormula === null ? shortNotation(smiles) : "");
	const pictureLabel = name || (zh ? "分子结构" : "Molecular structure");
	const image = failed ? null : (
		/* eslint-disable-next-line @next/next/no-img-element */
		<img src={imgUrl} alt={pictureLabel} onLoad={event => reportWidth(event.currentTarget)}
			ref={reportWidth} loading="lazy" onError={handleImageError}
			className={`block h-auto max-w-full object-contain dark:invert dark:hue-rotate-180 ${column === undefined ? "max-h-48 w-auto" : ""}`}
			style={displayWidth === undefined ? undefined : { width: displayWidth }}
		/>
	);

	return (
		<div data-testid="chem-species" style={{ gridColumn: column }} className={column === undefined
			? "grid max-w-64 justify-items-center gap-1"
			: "row-span-2 row-start-1 grid grid-rows-subgrid justify-items-center snap-start"}>
			<div className="row-start-1 flex min-w-0 max-w-full items-center justify-center self-center">
				{onExpand && image ? (
					<button type="button" className="grid min-h-11 min-w-11 max-w-full place-items-center rounded-md hover:bg-accent/50"
						onClick={event => { blurAfterPointerClick(event); onExpand(species); }}
						aria-label={zh ? `全屏查看结构：${pictureLabel}` : `Inspect structure full-screen: ${pictureLabel}`}>
						{image}
					</button>
				) : image}
			</div>
			<div className="row-start-2 min-w-0 max-w-full space-y-1 px-0.5 pt-1 text-center text-[0.8125rem] leading-snug [overflow-wrap:anywhere]">
				{name && <p data-testid="chem-species-label" className="text-balance text-foreground">{name}</p>}
				{failed?.detail && <p role="alert" data-testid="chem-species-error" className="whitespace-pre-wrap text-destructive">
					{failed.detail}
				</p>}
			</div>
		</div>
	);
}

function ReactionArrow({ conditions, zh, column }: { conditions?: string; zh: boolean; column: number }) {
	return (
		<div data-testid="chem-reaction-arrow" style={{ gridColumn: column }}
			className="row-start-1 grid min-w-0 grid-rows-[1fr_auto_1fr] items-center self-center text-foreground">
			{conditions && <span data-testid="chem-conditions"
				className="row-start-1 self-end pb-0.5 text-center text-xs leading-tight text-muted-foreground [overflow-wrap:anywhere]">{conditions}</span>}
			<svg viewBox="0 0 80 16" className="row-start-2 w-full" fill="none" role="img" aria-label={zh ? "反应生成" : "Reaction yields"}>
				<path d="M3 8h72m-9-4.5 9 4.5-9 4.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
			</svg>
		</div>
	);
}

function ChemReaction({ parsed, zh, onExpand }: { parsed: ParsedChemBlock; zh: boolean; onExpand?: ExpandSpecies }) {
	const viewport = useRef<HTMLDivElement>(null);
	const [available, setAvailable] = useState(0);
	const [imageWidths, setImageWidths] = useState<Record<string, number>>({});
	const recordWidth: ReportWidth = useCallback((url, width) => {
		setImageWidths(current => current[url] === width ? current : { ...current, [url]: width });
	}, []);

	useEffect(() => {
		const element = viewport.current;
		if (!element || typeof ResizeObserver === "undefined") return;
		setAvailable(element.clientWidth);
		const observer = new ResizeObserver(([entry]) => setAvailable(entry!.contentRect.width));
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const entries = entriesFor(parsed);
	const widths = entries.map(entry => "species" in entry
		? Math.max(MIN_SPECIES_WIDTH, (imageWidths[chemSpeciesImageUrl(entry.species)] ?? 0) + 8)
		: entry.operator === "→" ? ARROW_WIDTH : PLUS_WIDTH);
	// A named species keeps a readable label column (about 10 CJK characters per
	// line) instead of squeezing its name into the width of a small drawing.
	const floors = entries.map(entry => "species" in entry && entry.species.label
		? Math.min(LABEL_WIDTH, entry.species.label.length * 13 + 8, available > 0 ? available * 0.4 : LABEL_WIDTH)
		: 0);
	const naturalWidth = widths.reduce((sum, width) => sum + width, 0) + (entries.length - 1) * GAP;
	const clampScale = (value: number) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, value));
	let scale = clampScale(available > 0 ? available / naturalWidth : MIN_SCALE);
	for (let pass = 0; pass < 3 && available > 0; pass++) {
		const fixed = widths.reduce((sum, width, i) => sum + (floors[i]! > width * scale ? floors[i]! : 0), 0);
		const scalable = widths.reduce((sum, width, i) => sum + (floors[i]! > width * scale ? 0 : width), 0) + (entries.length - 1) * GAP;
		scale = clampScale((available - fixed) / scalable);
	}
	const columns = widths.map((width, i) => Math.max(width * scale, floors[i]!));
	const scrollable = available > 0 && widths.reduce((sum, width, i) => sum + Math.max(width * MIN_SCALE, floors[i]!), 0) + (entries.length - 1) * GAP * MIN_SCALE > available;

	return (
		<div ref={viewport} data-testid="chem-reaction-scroll" className="min-w-0 snap-x snap-proximity overflow-x-auto pb-1"
			tabIndex={scrollable ? 0 : undefined} role={scrollable ? "region" : undefined}
			aria-label={scrollable ? (zh ? "横向滚动查看完整反应式" : "Scroll to view the complete reaction") : undefined}>
			<div data-testid="chem-reaction-row" className="mx-auto grid w-max grid-rows-[auto_auto]"
				style={{ gridTemplateColumns: columns.map(width => `${width}px`).join(" "), columnGap: GAP * scale }}>
				{entries.map((entry, i) => {
					if ("species" in entry) {
						const natural = imageWidths[chemSpeciesImageUrl(entry.species)];
						return <ChemSpeciesItem key={`${i}-${entry.species.smiles}`} species={entry.species} zh={zh} column={i + 1}
							displayWidth={natural === undefined ? undefined : natural * scale} onSize={recordWidth} onExpand={onExpand} />;
					}
					if (entry.operator === "→") return <ReactionArrow key={i} conditions={parsed.conditions} zh={zh} column={i + 1} />;
					return <span key={i} aria-hidden="true" style={{ gridColumn: i + 1 }}
						className="row-start-1 self-center text-center text-sm text-muted-foreground">+</span>;
				})}
			</div>
		</div>
	);
}

export function ChemBlock({ source, incomplete }: { source: string; incomplete?: boolean }) {
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const overlay = useSessionMermaid();
	const fenceIncomplete = useIsCodeFenceIncomplete();
	const [inspection, setInspection] = useState<ParsedChemBlock | null>(null);

	if (incomplete ?? fenceIncomplete) {
		return (
			<div data-testid="md-chem" data-chem-streaming="true" aria-busy="true"
				className="my-3 flex items-center gap-2.5 rounded-lg border border-border bg-card px-4 py-5 text-xs text-muted-foreground">
				<span className="inline-block size-3.5 shrink-0 animate-spin rounded-full border border-current border-b-2" />
				<span>{zh ? "正在解析化学结构…" : "Rendering chemical structure…"}</span>
			</div>
		);
	}

	const fence = parseChemFence(source);
	const parsed = { ...fence, reactants: fence.reactants.map(parseCaption), products: fence.products.map(parseCaption) };
	const isReaction = parsed.kind === "reaction" && parsed.products.length > 0;
	if (parsed.reactants.length === 0 && parsed.products.length === 0) {
		return (
			<figure data-testid="md-chem" className="my-3 rounded-lg border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
				{zh ? "未提供可解析的化学结构。" : "No chemical structure provided."}
			</figure>
		);
	}
	const expand = overlay ? (species: ChemSpecies) => setInspection({
		kind: "molecule", title: species.label, reactants: [species], products: [],
	}) : undefined;

	return (
		<figure data-testid="md-chem" data-chem-kind={isReaction ? "reaction" : "molecule"}
			className="group/md relative my-3 min-w-0 rounded-lg border border-border bg-card px-3 py-3 sm:px-4">
			<div className="mb-1.5 flex min-h-6 items-center justify-between gap-2">
				{parsed.title && <div data-testid="chem-title" className="min-w-0 break-words text-sm font-semibold text-foreground">{parsed.title}</div>}
				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					<CopyCorner getText={() => source.trim()} label={zh ? "复制化学式源码" : "Copy chemical block source"} />
					{overlay && <Hint label={zh ? "全屏查看" : "Open full-screen"} side="bottom">
						<button type="button" aria-label={zh ? "全屏放大化学结构" : "Expand chemical structure"} data-testid="md-chem-expand"
							className="flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/md:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
							onClick={event => { blurAfterPointerClick(event); setInspection(parsed); }}>
							<MaximizeIcon className="size-3.5" />
						</button>
					</Hint>}
				</div>
			</div>
			{isReaction
				? <ChemReaction parsed={parsed} zh={zh} onExpand={expand} />
				: <div className="flex flex-wrap items-center justify-center gap-3">
					{parsed.reactants.map((species, i) => <ChemSpeciesItem key={`${i}-${species.smiles}`} species={species} zh={zh} onExpand={expand} />)}
				</div>}
			{!isReaction && parsed.conditions && <div data-testid="chem-conditions" className="mt-2 text-center text-xs text-muted-foreground">{parsed.conditions}</div>}
			{parsed.note && <figcaption data-testid="chem-note" className="mt-2.5 border-t border-border pt-2 text-xs leading-relaxed text-muted-foreground">{parsed.note}</figcaption>}
			{inspection && <ChemInspector parsed={inspection} zh={zh} onClose={() => setInspection(null)} />}
		</figure>
	);
}
