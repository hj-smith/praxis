export const GRAPH_STAGE = { fog: 1, frontier: 2, seen: 3, lit: 4 } as const;

export function graphStarRadiusFactor(elevation: number, stage: number) {
	return (1 + elevation * 0.45) * (stage === GRAPH_STAGE.fog ? 0.77 : 1);
}

export function graphStarFlags(due: boolean, mastered: boolean, struggling: boolean, highlighted: boolean) {
	return Number(due) + 2 * Number(mastered) + 4 * Number(struggling) + 8 * Number(highlighted);
}

export const GRAPH_STAR_INK = {
	seenDiskOpacity: 0.52,
	frontierGlow: 0.4,
	glowOpacity: 0.14,
	glowWidth: 3.0,
	dueRadius: 1.38,
	masteredRadius: 1.19,
} as const;
