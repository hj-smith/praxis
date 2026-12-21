"use client";

import { useId, useMemo, useState } from "react";
import { derivedNodeStatus, derivePlanStatuses, type PlanNodeStatus } from "@/src/core";
import {
	PlanDiagram,
	PlanLayoutProbe,
	GRAPH_PAD,
	latestTree,
	usePlanLayout,
	type PopupMessage,
} from "@/components/plan-block";
import { useAppearance } from "@/components/settings/appearance";
import { ArrowUpRight, Check, Circle, Route, X } from "lucide-react";
import { layoutRoute, RouteTerrain } from "@/components/route-terrain";
import { useI18n } from "@/lib/i18n";

export function planExists(messages: readonly PopupMessage[]): boolean {
	const tree = latestTree(messages);
	return !!tree && tree.nodes.length > 0;
}

function useRoute(messages: readonly PopupMessage[]) {
	const tree = useMemo(() => latestTree(messages), [messages]);
	const statuses = useMemo(() => tree ? derivePlanStatuses(
		tree,
		messages as Parameters<typeof derivePlanStatuses>[1],
	) : null, [tree, messages]);
	return {
		tree,
		current: statuses?.current ?? null,
		statusOf: (id: string): PlanNodeStatus => statuses ? derivedNodeStatus(statuses, id) : "upcoming",
	};
}

const copy = {
	en: {
		title: "Learning route",
		map: "Learning steps and their dependencies",
		scrollMap: "Scroll the route",
		openMap: "Open full map",
		controls: "Checkpoints",
		number: "No.",
		step: "Step",
		state: "Status",
		current: "Current",
		visited: "Visited",
		upcoming: "Ahead",
		open: "Open the full plan",
		close: "Close learning route",
		empty: "Your route will appear after the opening questions.",
		emptyTitle: "A route built around you",
		waiting: "Finding your starting point",
		position: (number: number, total: number) => `Step ${number} / ${total}`,
		count: (total: number) => `${total} ${total === 1 ? "step" : "steps"}`,
	},
	"zh-CN": {
		title: "学习路线",
		map: "学习步骤与前置关系地图",
		scrollMap: "滚动查看路线",
		openMap: "展开全图",
		controls: "检查点",
		number: "编号",
		step: "步骤",
		state: "状态",
		current: "当前",
		visited: "已到访",
		upcoming: "未到",
		open: "展开完整路线",
		close: "收起学习路线",
		empty: "完成摸底后，为你规划的路线会出现在这里。",
		emptyTitle: "从你的起点出发",
		waiting: "正在确认起点",
		position: (number: number, total: number) => `第 ${number} / ${total} 站`,
		count: (total: number) => `${total} 个步骤`,
	},
};

/** Top-bar progress label, e.g. "第 2 / 15 站 · 能量 = 动能 + 库仑势能". */
export function usePlanProgressLabel(messages: readonly PopupMessage[]): string | null {
	const { locale } = useI18n();
	const { tree, current } = useRoute(messages);
	const route = useMemo(() => tree ? layoutRoute(tree.nodes, tree.edges) : null, [tree]);
	if (!tree || !route || tree.nodes.length === 0) return null;
	const labels = copy[locale];
	const number = route.points.get(current ?? "")?.number;
	const node = tree.nodes.find((n) => n.id === current);
	if (!number || !node) return labels.count(tree.nodes.length);
	return `${labels.position(number, tree.nodes.length)} · ${node.title}`;
}

const MARGIN_PAD = GRAPH_PAD + 16;

export function PlanMarginalia({ messages }: { messages: readonly PopupMessage[] }) {
	const markerId = useId();
	const tree = useMemo(() => latestTree(messages), [messages]);
	const statuses = useMemo(
		() => (tree ? derivePlanStatuses(tree, messages as Parameters<typeof derivePlanStatuses>[1]) : null),
		[tree, messages],
	);
	const plan = usePlanLayout(tree);
	const { appearance } = useAppearance();
	if (!tree || tree.nodes.length === 0) return null; // no plan yet: nothing in the margin
	const statusOf = (id: string) => (statuses ? derivedNodeStatus(statuses, id) : "upcoming");
	return (
		<>
			<PlanDiagram
				layout={plan.layout}
				nodes={tree.nodes}
				edges={tree.edges}
				statusOf={statusOf}
				glowId={statuses?.current ?? null}
				markerId={markerId}
				pad={MARGIN_PAD}
				textCap={appearance.proseFontSize}
				fill
			/>
			<PlanLayoutProbe probe={plan.probe} />
		</>
	);
}

export interface PlanWindowProps {
	messages: readonly PopupMessage[];
	className?: string;
	/** Retains access to the existing pan/zoom plan popup. */
	onOpen?: () => void;
	/** Optional narrow-screen sheet close action, owned by the shell. */
	onClose?: () => void;
	/** Optional jump target for taught nodes. */
	nodeLink?: (id: string) => { href: string; label: string } | undefined;
	onFollowNode?: (href: string) => void;
}

/** Persistent session-side route. Pass the full transcript, never a windowed slice. */
export function PlanWindow({ messages, className = "", onOpen, onClose, nodeLink, onFollowNode }: PlanWindowProps) {
	const { locale } = useI18n();
	const labels = copy[locale];
	const headingId = useId();
	const { tree, current, statusOf } = useRoute(messages);
	const [inspected, setInspected] = useState<string | null>(null);
	const route = useMemo(() => tree ? layoutRoute(tree.nodes, tree.edges) : null, [tree]);
	const selected = tree?.nodes.find((node) => node.id === (inspected ?? current))
		?? tree?.nodes.find((node) => node.id === current);
	const selectedLink = selected ? nodeLink?.(selected.id) : undefined;
	const selectNode = (id: string) => {
		setInspected(id);
		const link = nodeLink?.(id);
		if (link && onFollowNode) onFollowNode(link.href);
	};
	const currentNumber = route?.points.get(current ?? "")?.number;
	const statusLabels: Record<PlanNodeStatus, string> = {
		current: labels.current,
		visited: labels.visited,
		upcoming: labels.upcoming,
	};
	return (
		<aside className={`lh-plan-panel ${className}`} aria-labelledby={headingId}>
			<div className="lh-plan-heading">
				<h2 id={headingId}>{labels.title}</h2>
				<div className="lh-plan-heading-actions">
					{onOpen && tree && tree.nodes.length > 0 && <button type="button" className="lh-icon-button" onClick={onOpen} aria-label={labels.open} title={labels.open}><ArrowUpRight size={17} strokeWidth={1.7} /></button>}
					{onClose && <button type="button" className="lh-icon-button" onClick={onClose} aria-label={labels.close} title={labels.close}><X size={17} strokeWidth={1.7} /></button>}
				</div>
			</div>
			{!tree || !route || tree.nodes.length === 0 ? (
				<div className="lh-route-empty">
					<Route size={32} strokeWidth={1.4} aria-hidden="true" />
					<h3>{labels.emptyTitle}</h3>
					<p>{labels.empty}</p>
				</div>
			) : (
				<>
					<div className="lh-route-position">
						<span>{currentNumber ? labels.position(currentNumber, tree.nodes.length) : labels.waiting}</span>
						<span>{labels.count(tree.nodes.length)}</span>
					</div>
					<div className="lh-terrain-frame">
						<RouteTerrain
							nodes={tree.nodes}
							edges={tree.edges}
							statusOf={statusOf}
							label={labels.map}
							selectedNodeId={selected?.id}
							onNodeSelect={selectNode}
							statusLabels={statusLabels}
						/>
					</div>
					<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
						{(route.height > 336 || route.width > 360) && <span>{labels.scrollMap}</span>}
						{onOpen && <button type="button" onClick={onOpen} className="ml-auto inline-flex items-center gap-1 rounded-sm px-1 py-1 font-medium text-foreground hover:bg-accent">{labels.openMap}<ArrowUpRight size={14} strokeWidth={1.7} aria-hidden="true" /></button>}
					</div>
					{selected && (
						<section className="lh-control-detail" aria-label={selected.title} aria-live="polite" aria-atomic="true">
							<div className="flex items-start justify-between gap-2">
								<h4>{selected.title}</h4>
								{selectedLink && onFollowNode && (
									<a
										href={selectedLink.href}
										onClick={(event) => {
											if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
											event.preventDefault();
											onFollowNode(selectedLink.href);
										}}
										className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-accent"
									>
										{selectedLink.label}
										<ArrowUpRight size={13} strokeWidth={1.7} aria-hidden="true" />
									</a>
								)}
							</div>
							{selected.summary && <p>{selected.summary}</p>}
						</section>
					)}
					<div className="lh-control-descriptions">
						<h3>{labels.controls}</h3>
						<table className="lh-control-table">
							<thead><tr><th scope="col">{labels.number}</th><th scope="col">{labels.step}</th><th scope="col">{labels.state}</th></tr></thead>
							<tbody>
								{route.ordered.map((node) => {
									const status = statusOf(node.id);
									const number = route.points.get(node.id)!.number;
									return (
										<tr key={node.id} data-status={status} aria-current={status === "current" ? "step" : undefined}>
											<td className="lh-control-number">{number}</td>
											<th scope="row"><button type="button" onClick={() => selectNode(node.id)} aria-pressed={selected?.id === node.id} className={selected?.id === node.id ? "bg-accent text-foreground" : undefined}>{node.title}</button></th>
											<td className="lh-control-status">
												<span>{status === "visited" ? <Check size={13} strokeWidth={2} aria-hidden="true" /> : <Circle size={10} fill={status === "current" ? "currentColor" : "none"} strokeWidth={1.6} aria-hidden="true" />}{statusLabels[status]}</span>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				</>
			)}
		</aside>
	);
}
