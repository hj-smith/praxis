"use client";

import { useId } from "react";
import { cn } from "@/lib/utils";
import { useSpeechLabels } from "./labels";
import type { PitchPoint, SpeechPitch } from "./types";

export interface PitchChartProps extends SpeechPitch {
	className?: string;
}

const width = 480;
const height = 180;
const left = 48;
const right = 12;
const top = 16;
const bottom = 34;

function voiced(point: PitchPoint): point is readonly [number, number] {
	return Number.isFinite(point[0]) && point[1] !== null && Number.isFinite(point[1]) && point[1] > 0;
}

/** Each clip uses relative time; both clips share the same Hz scale. */
function pathFor(points: readonly PitchPoint[], low: number, high: number): string {
	const times = points.map(([time]) => time).filter(Number.isFinite);
	const start = times.length ? Math.min(...times) : 0;
	const duration = (times.length ? Math.max(...times) : 0) - start || 1;
	let connected = false;
	return points.map((point) => {
		if (!voiced(point)) { connected = false; return ""; }
		const x = left + (point[0] - start) / duration * (width - left - right);
		const y = top + (high - point[1]) / (high - low) * (height - top - bottom);
		const command = connected ? "L" : "M";
		connected = true;
		return `${command}${x.toFixed(2)},${y.toFixed(2)}`;
	}).join(" ");
}

export function PitchChart({ learner, reference, className }: PitchChartProps) {
	const speechLabels = useSpeechLabels();
	const titleId = useId();
	const descriptionId = useId();
	const frequencies = [...learner, ...reference].filter(voiced).map((point) => point[1]);
	if (frequencies.length === 0) return <p className={cn("text-xs text-muted-foreground", className)}>{speechLabels.pitchEmpty}</p>;
	const min = Math.min(...frequencies);
	const max = Math.max(...frequencies);
	const padding = Math.max(10, (max - min) * 0.1);
	const low = Math.max(0, min - padding);
	const high = max + padding;
	const ticks = [low, (low + high) / 2, high];

	return (
		<figure className={cn("w-full min-w-0 space-y-2", className)}>
			<figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
				<span className="font-medium text-foreground">{speechLabels.pitchTitle}</span>
				<span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="h-0.5 w-5 bg-primary" />{speechLabels.learner}</span>
				<span className="inline-flex items-center gap-1.5"><svg aria-hidden="true" width="20" height="4" className="text-muted-foreground"><path d="M0 2H20" stroke="currentColor" strokeWidth="2" strokeDasharray="4 3" /></svg>{speechLabels.reference}</span>
			</figcaption>
			<svg role="img" aria-labelledby={`${titleId} ${descriptionId}`} viewBox={`0 0 ${width} ${height}`} className="block h-auto w-full text-muted-foreground">
				<title id={titleId}>{speechLabels.pitchTitle}</title>
				<desc id={descriptionId}>{speechLabels.pitchDescription}</desc>
				{ticks.map((value, index) => {
					const y = top + (height - top - bottom) * (1 - index / 2);
					return <g key={index}><line x1={left} y1={y} x2={width - right} y2={y} className="stroke-border" /><text x={left - 8} y={y + 4} textAnchor="end" fill="currentColor" fontSize="11">{Math.round(value)}</text></g>;
				})}
				<text x={left} y="10" fill="currentColor" fontSize="10">{speechLabels.pitchFrequency}</text>
				<text x={left} y={height - bottom + 16} fill="currentColor" fontSize="10">0%</text>
				<text x={width - right} y={height - bottom + 16} textAnchor="end" fill="currentColor" fontSize="10">100%</text>
				<text x={(left + width - right) / 2} y={height - 3} textAnchor="middle" fill="currentColor" fontSize="11">{speechLabels.pitchTime}</text>
				<path d={pathFor(reference, low, high)} fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="5 4" strokeLinecap="round" strokeLinejoin="round" />
				<path d={pathFor(learner, low, high)} fill="none" className="stroke-primary" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
			</svg>
		</figure>
	);
}
