"use client";

import { MaximizeIcon } from "lucide-react";
import { useIsCodeFenceIncomplete } from "streamdown";
import { sanitizeInlineSvg } from "@/src/core";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { CopyCorner } from "@/components/md-blocks";
import { IsolatedSvg, useSessionMermaid } from "@/components/session-overlay";
import { Hint } from "@/components/ui/hint";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type SvgCanvasMode = "adaptive" | "dark-canvas" | "light-canvas";

/**
 * Classifies an inline schematic SVG so dark mode preserves high contrast
 * whether the diagram uses `currentColor`, a dark background, or light/white textbook ink.
 */
function classifySvgCanvas(cleanSvg: string): SvgCanvasMode {
	const firstRect = /<rect\b[^>]*>/i.exec(cleanSvg)?.[0] ?? "";
	if (/\bfill\s*=\s*["'](?:#[012][0-9a-f]{5}|#[012][0-9a-f]{2}|black|rgb\(\s*[0-4]?\d\s*,)/i.test(firstRect)) {
		return "dark-canvas";
	}
	const usesCurrentColor = /\bcurrentColor\b/i.test(cleanSvg);
	const hasHardcodedLightOrDark =
		/\b(?:stroke|fill)\s*=\s*["'](?:#(?:000|111|222|333|0f172a|111827|1e293b|1f2937|1f2a1f|334155|fff|ffffff|f8fafc|f9fafb)|black|white)\b/i.test(
			cleanSvg,
		);
	if (usesCurrentColor && !hasHardcodedLightOrDark) {
		return "adaptive";
	}
	return "light-canvas";
}

export function SvgDiagramBlock({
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
				data-testid="md-svg"
				data-svg-streaming="true"
				aria-busy="true"
				className="my-3 flex items-center gap-2.5 rounded-lg border border-border bg-card px-4 py-5 text-xs text-muted-foreground"
			>
				<span className="inline-block size-3.5 shrink-0 animate-spin rounded-full border border-current border-b-2" />
				<span>{zh ? "正在绘制示意图…" : "Drawing diagram…"}</span>
			</div>
		);
	}

	const cleanSvg = sanitizeInlineSvg(source);
	if (!cleanSvg) {
		return (
			<figure
				data-testid="md-svg"
				data-svg-invalid="true"
				className="group/md relative my-3 rounded-lg border border-border bg-card px-4 py-3 text-xs text-muted-foreground"
			>
				<CopyCorner
					className="absolute top-2 right-2 z-10"
					getText={() => source.trim()}
					label={zh ? "复制 SVG 源码" : "Copy SVG source"}
				/>
				{zh ? "示意图标记不完整，暂无法渲染。" : "Diagram markup could not be rendered."}
			</figure>
		);
	}

	const canvasMode = classifySvgCanvas(cleanSvg);

	return (
		<figure
			data-testid="md-svg"
			data-svg-mode={canvasMode}
			className="group/md relative my-3 rounded-lg border border-border bg-card p-4"
		>
			<div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-0.5">
				<CopyCorner
					getText={() => cleanSvg}
					label={zh ? "复制示意图源码" : "Copy diagram source"}
				/>
				{overlay && (
					<Hint label={zh ? "全屏打开" : "Open full-screen"} side="bottom">
						<button
							type="button"
							aria-label={zh ? "全屏放大示意图" : "Expand diagram"}
							data-testid="md-svg-expand"
							className="flex size-6 items-center justify-center rounded-md text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/md:opacity-100 [@media(hover:none)]:opacity-100"
							onClick={(e) => {
								blurAfterPointerClick(e);
								const isDark =
									typeof document !== "undefined" &&
									document.documentElement.classList.contains("dark") &&
									canvasMode === "light-canvas";
								if (typeof overlay.openFigure === "function") {
									overlay.openFigure(cleanSvg, isDark, true);
								} else {
									overlay.openMermaid(cleanSvg);
								}
							}}
						>
							<MaximizeIcon className="size-3.5" />
						</button>
					</Hint>
				)}
			</div>

			<div
				className={cn(
					"mx-auto flex w-full justify-center overflow-x-auto",
					canvasMode === "adaptive" && "text-foreground",
					canvasMode === "dark-canvas" && "rounded-md",
					canvasMode === "light-canvas" &&
						"bg-white text-black mix-blend-multiply dark:mix-blend-screen dark:invert dark:hue-rotate-180 dark:contrast-105",
				)}
			>
				<IsolatedSvg source={cleanSvg} />
			</div>
		</figure>
	);
}
