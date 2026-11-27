import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { CONFIDENCE_STOPS } from "@/src/core";

/**
 * Shared confidence paint for the live slider and the answered record.
 * Fill length communicates confidence; every stop uses the same neutral ink.
 * The rail spans the thumb-center range, inset half a 16px disc per side.
 * Ticks stay under the fill so they only appear on its unfilled side.
 */

/** Keep the six-stop export for existing slider and numeric-label consumers. */
export const CONFIDENCE_COLORS: readonly string[] = CONFIDENCE_STOPS.map(() => "var(--foreground)");

/** The rail's theme-aware paint for a stop value (0–100). */
export function confidenceRailStyle(value: number): CSSProperties {
	const color = CONFIDENCE_COLORS[CONFIDENCE_STOPS.indexOf(value)] ?? CONFIDENCE_COLORS[2]!;
	return {
		backgroundColor: "var(--background)",
		backgroundImage: [
			`linear-gradient(90deg, ${color} 0%, ${color} ${value}%, transparent ${value}%, transparent 100%)`,
			...[30, 50, 70, 90].map(
				() => "linear-gradient(90deg, var(--muted-foreground), var(--muted-foreground))",
			),
		].join(", "),
		backgroundSize: ["100% 100%", "1px 100%", "1px 100%", "1px 100%", "1px 100%"].join(", "),
		backgroundPosition: ["0 0", ...[30, 50, 70, 90].map((p) => `${p}% 0`)].join(", "),
		backgroundRepeat: "no-repeat",
	};
}

/** The static record uses the same paint, without an interactive thumb. */
export function ConfidenceRail({ value, className }: { value: number; className?: string }) {
	return (
		<div
			aria-hidden
			data-testid="confidence-rail"
			className={cn("h-1.5 w-full rounded-full border border-input", className)}
			style={confidenceRailStyle(value)}
		/>
	);
}
