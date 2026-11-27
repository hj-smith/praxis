"use client";

import { useId, useMemo } from "react";
import type { PlanEdge, PlanNode, PlanNodeStatus } from "@/src/core";

export interface RoutePoint {
	id: string;
	x: number;
	y: number;
	number: number;
}

/** Dependency layers determine the course. Array order only breaks ties. */
export function layoutRoute(nodes: readonly PlanNode[], edges: readonly PlanEdge[]) {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const incoming = new Map(nodes.map((node) => [node.id, 0]));
	const children = new Map<string, string[]>();
	const depth = new Map(nodes.map((node) => [node.id, 0]));
	const validEdges = edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to));
	for (const edge of validEdges) {
		incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
		children.set(edge.from, [...(children.get(edge.from) ?? []), edge.to]);
	}
	const queue = nodes.filter((node) => incoming.get(node.id) === 0).map((node) => node.id);
	const ordered: PlanNode[] = [];
	for (let cursor = 0; cursor < queue.length; cursor++) {
		const id = queue[cursor]!;
		ordered.push(byId.get(id)!);
		for (const child of children.get(id) ?? []) {
			depth.set(child, Math.max(depth.get(child) ?? 0, (depth.get(id) ?? 0) + 1));
			incoming.set(child, (incoming.get(child) ?? 0) - 1);
			if (incoming.get(child) === 0) queue.push(child);
		}
	}
	// Keep malformed cyclic or disconnected records inspectable, too.
	const seen = new Set(ordered.map((node) => node.id));
	ordered.push(...nodes.filter((node) => !seen.has(node.id)));
	const layers = new Map<number, PlanNode[]>();
	for (const node of ordered) {
		const level = depth.get(node.id) ?? 0;
		layers.set(level, [...(layers.get(level) ?? []), node]);
	}
	const levels = Math.max(0, ...layers.keys()) + 1;
	const width = Math.max(360, ...[...layers.values()].map((layer) => layer.length * 64 + 56));
	const height = Math.max(250, (levels - 1) * 48 + 88);
	const points = new Map<string, RoutePoint>();
	for (const [level, layer] of layers) {
		const progress = levels > 1 ? level / (levels - 1) : 0.5;
		layer.forEach((node, index) => {
			const x = layer.length > 1
				? 42 + (index * (width - 84)) / (layer.length - 1)
				: 60 + progress * (width - 120) + Math.sin(level * 1.9) * 24;
			points.set(node.id, {
				id: node.id,
				x,
				y: height - 44 - progress * (height - 88),
				number: ordered.findIndex((item) => item.id === node.id) + 1,
			});
		});
	}
	return { ordered, points, edges: validEdges, width, height };
}

function courseLeg(from: RoutePoint, to: RoutePoint) {
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const distance = Math.hypot(dx, dy);
	if (distance <= 32) return null;
	const inset = 16 / distance;
	return `M${from.x + dx * inset},${from.y + dy * inset}L${to.x - dx * inset},${to.y - dy * inset}`;
}

export interface RouteTerrainProps {
	nodes: readonly PlanNode[];
	edges: readonly PlanEdge[];
	statusOf: (id: string) => PlanNodeStatus;
	label: string;
	className?: string;
	/** Compact previews fit the whole course; the full pane preserves legibility. */
	fit?: boolean;
	selectedNodeId?: string | null;
	onNodeSelect?: (id: string) => void;
	statusLabels?: Record<PlanNodeStatus, string>;
}

/** Actual plan dependencies over illustrative terrain. No synthetic progress. */
export function RouteTerrain({
	nodes,
	edges,
	statusOf,
	label,
	className = "",
	fit = false,
	selectedNodeId,
	onNodeSelect,
	statusLabels,
}: RouteTerrainProps) {
	const id = useId().replace(/[^a-zA-Z0-9-]/g, "");
	const route = useMemo(() => layoutRoute(nodes, edges), [nodes, edges]);
	if (nodes.length === 0) return null;
	return (
		<svg
			viewBox={`0 0 ${route.width} ${route.height}`}
			className={`lh-route-terrain ${className}`}
			style={!fit && route.width > 360 ? { minWidth: route.width } : undefined}
			role={onNodeSelect ? "group" : "img"}
			aria-labelledby={`${id}-title`}
		>
			<title id={`${id}-title`}>{label}</title>
			<defs>
				<pattern id={`${id}-land`} width="360" height="250" patternUnits="userSpaceOnUse">
					<rect width="360" height="250" fill="var(--lh-terrain-ground)" />
					<path d="M0 0h170c-20 40 5 80-30 120C110 150 60 140 0 170Z" fill="var(--lh-terrain-open)" />
					<path d="M170 0h190v70c-40-10-70 20-110 10-50-10-60-50-80-80ZM220 170c60 5 80-30 140-20v100H120c30-50 50-85 100-80Z" fill="var(--lh-terrain-thicket)" />
					<path d="M0 170c60-30 110-20 140-50 35-40 10-80 30-120 20 30 30 70 80 80 40 10 70-20 110-10v80c-60-10-80 25-140 20-50-5-70 30-100 80H0Z" fill="var(--lh-terrain-open)" opacity=".45" />
					<path d="M300 205c14-8 32-4 38 6-8 12-30 14-38-6Z" fill="var(--lh-terrain-water)" />
					<g fill="none" stroke="var(--lh-terrain-contour)" strokeWidth="1" opacity=".75">
						<path d="M20 60c40-20 80 10 110-10M12 85c48-20 93 10 128-10M30 215c40-20 80 0 120-15M40 232c40-17 75 0 120-10M190 120c40-15 80 5 140-10M200 140c40-12 80 6 140-8" />
					</g>
				</pattern>
			</defs>
			<rect width={route.width} height={route.height} fill={`url(#${id}-land)`} aria-hidden="true" />
			<g className="lh-course-legs" fill="none" stroke="var(--lh-course)" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
				{route.edges.map((edge, index) => {
					const from = route.points.get(edge.from)!;
					const to = route.points.get(edge.to)!;
					const d = courseLeg(from, to);
					return d ? <path key={`${edge.from}-${edge.to}-${index}`} d={d} /> : null;
				})}
			</g>
			{route.ordered.map((node) => {
				const point = route.points.get(node.id)!;
				const status = statusOf(node.id);
				const current = status === "current";
				const selected = selectedNodeId === node.id;
				const accessible = `${point.number}. ${node.title}${statusLabels ? ` — ${statusLabels[status]}` : ""}`;
				return (
					<g
						key={node.id}
						className={`lh-map-control${onNodeSelect ? " lh-map-control-interactive" : ""}`}
						transform={`translate(${point.x} ${point.y})`}
						role={onNodeSelect ? "button" : undefined}
						tabIndex={onNodeSelect ? 0 : undefined}
						aria-label={accessible}
						aria-current={current ? "step" : undefined}
						aria-pressed={onNodeSelect ? selected : undefined}
						onClick={onNodeSelect ? () => onNodeSelect(node.id) : undefined}
						onKeyDown={onNodeSelect ? (event) => {
							if (event.key === "Enter" || event.key === " ") {
								event.preventDefault();
								onNodeSelect(node.id);
							}
						} : undefined}
					>
						<title>{accessible}</title>
						<circle className="lh-map-hit" r="22" fill="transparent" />
						{current && <circle className="lh-current-control" r="19" fill="none" stroke="var(--lh-course)" strokeWidth="1.3" />}
						{selected && !current && <circle r="19" fill="none" stroke="var(--foreground)" strokeWidth="1" />}
						<circle r="13" fill={current ? "var(--lh-course)" : "var(--lh-terrain-ground)"} stroke="var(--lh-course)" strokeWidth="2.4" strokeDasharray={status === "upcoming" ? "3 3" : undefined} />
						<text textAnchor="middle" dominantBaseline="central" fill={current ? "var(--background)" : "var(--lh-course)"} className="lh-map-number">{point.number}</text>
					</g>
				);
			})}
		</svg>
	);
}
