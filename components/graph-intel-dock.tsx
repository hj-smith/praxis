"use client";

import { useMemo, useState } from "react";
import {
	CheckCircle2Icon,
	FlameIcon,
	FlaskConicalIcon,
	GitCompareArrowsIcon,
	GraduationCapIcon,
	NetworkIcon,
	ScaleIcon,
	ShieldAlertIcon,
	ShieldCheckIcon,
	SparklesIcon,
	XIcon,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import {
	diffGraphBetween,
	findStructuralIsomorphisms,
	matchBuiltinMentalModels,
	propagatePerturbation,
	type EpistemicRecord,
	type GraphChain,
	type GraphMutationRecord,
	type GraphNode,
	type PerturbationResult,
} from "@/src/core";
import { MicroLabWorkbench } from "@/components/micro-lab-card";
import { FeynmanStudio } from "@/components/feynman-studio";
import { EpistemicArena } from "@/components/epistemic-arena";

export type GraphIntelTab = "isomorphism" | "whatif" | "diff" | "feynman" | "arena" | "microlab";

export interface GraphIntelDockProps {
	openTab: GraphIntelTab | null;
	onTabChange: (tab: GraphIntelTab | null) => void;
	propositions: readonly GraphNode[];
	chains: readonly GraphChain[];
	mutations?: readonly GraphMutationRecord[];
	epistemic?: Readonly<Record<string, EpistemicRecord>>;
	selectedNodeId?: string | null;
	onHighlightNodes: (ids: Set<string>) => void;
	onEpistemicUpdated: () => void;
}

const COPY = {
	en: {
		triggerRadar: "Similar patterns",
		triggerWhatIf: "What if…",
		triggerLab: "Deepen",
		title: "Deepen & Explore",
		close: "Close panel",
		tabs: {
			isomorphism: "Similar patterns",
			whatif: "What if…",
			diff: "Recent changes",
			feynman: "Explain it yourself",
			arena: "Weigh both sides",
			microlab: "Predict & test",
		},
		isoIntro: "Finds the same underlying logic in other subjects by looking at how causes and conditions connect rather than surface terms.",
		isoCrossPairs: "Matching reasoning across your topics",
		isoBuiltins: "Common thinking patterns in this graph",
		isoHighlight: "Show on map",
		isoNoPairs: "Your notes currently focus on one subject; once you study another topic, matching structures across subjects will appear automatically. Common patterns already present here:",
		whatIfTarget: "Pick a condition or premise to change",
		whatIfAssumption: "What if this worked differently?",
		whatIfPlaceholder: "e.g., What if ring-opening expanded slightly instead of shrinking?",
		whatIfRun: "See what changes",
		whatIfDeep: "Explore deeper effects",
		whatIfInverted: "Changed",
		whatIfDestabilized: "No longer holds",
		whatIfReconfigured: "New angle possible",
		whatIfInventions: "Where a new approach or workaround opens up",
		diffIntro: "See which points were added, removed, or confirmed over time.",
		diffWindow: "Time range",
		diffLastHour: "Last hour",
		diffLastDay: "Last 24 hours",
		diffAll: "All time",
		diffAdded: "New points",
		diffRemoved: "Removed / merged",
		diffVerified: "Confirmed points",
		epistemicVerify: "Mark confirmed",
		epistemicDispute: "Flag doubt",
	},
	"zh-CN": {
		triggerRadar: "举一反三",
		triggerWhatIf: "反着想想",
		triggerLab: "深入练习",
		title: "深入理解与推演",
		close: "关闭面板",
		tabs: {
			isomorphism: "举一反三",
			whatif: "推翻假设试试",
			diff: "近期变化",
			feynman: "自己讲一遍",
			arena: "正反辨析",
			microlab: "先猜再试",
		},
		isoIntro: "抛开专业名词，看看这里的因果关系跟其他领域的哪些常见规律其实是同一个道理。",
		isoCrossPairs: "你学过的不同主题里相通的逻辑",
		isoBuiltins: "这部分知识背后的常见规律",
		isoHighlight: "在图中标出",
		isoNoPairs: "目前图里的内容还集中在同一主题；等你学了第二个不同领域后，会自动帮你找出两边的共同逻辑。下面先列出当前内容里包含的常见规律：",
		whatIfTarget: "选一个想改变的条件或前提",
		whatIfAssumption: "假如这个条件变了（比如反过来或不成立）",
		whatIfPlaceholder: "例如：假如开环的时候不是收缩，而是稍微膨胀一点…",
		whatIfRun: "看看会影响哪些结论",
		whatIfDeep: "进一步分析新思路",
		whatIfInverted: "改变的前提",
		whatIfDestabilized: "跟着不成立的结论",
		whatIfReconfigured: "可以换思路突破的地方",
		whatIfInventions: "由此浮现的新办法或改进空间",
		diffIntro: "看看这段时间里新学了哪些点、合并了哪些链、确认了哪些结论。",
		diffWindow: "时间范围",
		diffLastHour: "最近 1 小时",
		diffLastDay: "最近 24 小时",
		diffAll: "全部记录",
		diffAdded: "新增知识点",
		diffRemoved: "精简或移除",
		diffVerified: "已确认结论",
		epistemicVerify: "标为已确认",
		epistemicDispute: "标为存疑",
	},
};

const ARCHETYPE_ZH: Record<string, { mechanism: string; examples: string[] }> = {
	threshold_lock_in: {
		mechanism: "两件事同时推进，一旦越过某个临界节点，状态就定型了、再也回不去。",
		examples: ["树脂过了凝胶点后收缩变成内应力", "水结冰或水泥初凝后形状固定"],
	},
	homeostatic_shift: {
		mechanism: "外界一推，体系内部会自动产生一股反向力量抵消一部分变化，最后停在新的平衡位置。",
		examples: ["勒夏特列化学平衡移动", "楞次定律感应电流阻碍磁通量变化"],
	},
	prior_likelihood_gate: {
		mechanism: "不能光看眼前的单次迹象，还要结合这件事原本发生的概率，才能得出靠谱判断。",
		examples: ["罕见病筛查中的假阳性判断", "设备故障排查结合历史常见病因"],
	},
	conjunctive_bottleneck: {
		mechanism: "好几个条件缺一不可、必须同时满足才能走通；整体效果往往卡在最薄弱的那一环。",
		examples: ["木桶效应与生态学最小因子定律", "程序提速受限于无法并行的那一段"],
	},
};

export function GraphIntelToolbarButtons({
	openTab,
	onTabChange,
}: {
	openTab: GraphIntelTab | null;
	onTabChange: (tab: GraphIntelTab | null) => void;
}) {
	const { locale } = useI18n();
	const copy = COPY[locale];
	const btnClass =
		"flex h-9 shrink-0 items-center gap-1.5 rounded-xl border bg-card/85 px-2.5 text-xs text-muted-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent aria-pressed:border-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

	return (
		<div className="lh-no-drag flex shrink-0 items-center gap-1 sm:gap-1.5" data-testid="graph-intel-triggers">
			<button
				type="button"
				data-testid="graph-intel-isomorphism-btn"
				aria-pressed={openTab === "isomorphism"}
				onClick={() => onTabChange(openTab === "isomorphism" ? null : "isomorphism")}
				className={btnClass}
				title={copy.tabs.isomorphism}
			>
				<NetworkIcon className="size-3.5 text-primary" aria-hidden="true" />
				<span className="hidden xl:inline">{copy.triggerRadar}</span>
			</button>
			<button
				type="button"
				data-testid="graph-intel-whatif-btn"
				aria-pressed={openTab === "whatif"}
				onClick={() => onTabChange(openTab === "whatif" ? null : "whatif")}
				className={btnClass}
				title={copy.tabs.whatif}
			>
				<FlameIcon className="size-3.5 text-primary" aria-hidden="true" />
				<span className="hidden xl:inline">{copy.triggerWhatIf}</span>
			</button>
			<button
				type="button"
				data-testid="graph-intel-lab-btn"
				aria-pressed={openTab === "feynman" || openTab === "arena" || openTab === "microlab"}
				onClick={() => onTabChange(openTab === "feynman" ? null : "feynman")}
				className={btnClass}
				title={copy.triggerLab}
			>
				<FlaskConicalIcon className="size-3.5 text-primary" aria-hidden="true" />
				<span className="hidden xl:inline">{copy.triggerLab}</span>
			</button>
		</div>
	);
}

export function GraphIntelDock({
	openTab,
	onTabChange,
	propositions,
	chains,
	mutations = [],
	epistemic = {},
	selectedNodeId,
	onHighlightNodes,
	onEpistemicUpdated,
}: GraphIntelDockProps) {
	const { locale } = useI18n();
	const copy = COPY[locale];
	const [targetId, setTargetId] = useState<string>("");
	const [assumption, setAssumption] = useState("");
	const [shockwave, setShockwave] = useState<PerturbationResult | null>(null);
	const [deepSummary, setDeepSummary] = useState<string | null>(null);
	const [deepError, setDeepError] = useState("");
	const [busyDeep, setBusyDeep] = useState(false);
	const [diffSpan, setDiffSpan] = useState<"hour" | "day" | "all">("day");

	const effectiveTargetId = selectedNodeId || targetId || propositions[0]?.id || "";
	const selectedNode = useMemo(
		() => propositions.find((n) => n.id === effectiveTargetId) ?? propositions[0],
		[propositions, effectiveTargetId],
	);

	const isoPairs = useMemo(
		() => (openTab === "isomorphism" ? findStructuralIsomorphisms(propositions, chains, { limit: 6 }) : []),
		[openTab, propositions, chains],
	);
	const builtinMatches = useMemo(
		() => (openTab === "isomorphism" ? matchBuiltinMentalModels(propositions, chains, { limit: 6 }) : []),
		[openTab, propositions, chains],
	);

	const diffResult = useMemo(() => {
		if (openTab !== "diff") return null;
		const now = Date.now();
		const earliest = propositions.length > 0
			? Math.min(...propositions.map((n) => Date.parse(n.createdAt)).filter(Number.isFinite))
			: now - 86_400_000;
		const fromMs =
			diffSpan === "hour"
				? now - 3_600_000
				: diffSpan === "day"
					? now - 86_400_000
					: Math.max(0, earliest - 1000);
		return diffGraphBetween(propositions, chains, mutations, Object.values(epistemic), fromMs, now);
	}, [openTab, diffSpan, propositions, chains, mutations, epistemic]);

	if (!openTab) return null;

	const wideModal = openTab === "feynman" || openTab === "arena" || openTab === "microlab";

	const runPerturbation = (withDeep = false) => {
		if (!effectiveTargetId) return;
		const text =
			assumption.trim() ||
			(locale === "zh-CN"
				? `假设「${selectedNode?.name ?? effectiveTargetId}」方向反转或不再成立`
				: `Suppose "${selectedNode?.name ?? effectiveTargetId}" is inverted or no longer holds`);
		const showResult = (result: PerturbationResult) => {
			setShockwave(result);
			onHighlightNodes(new Set(result.impacts.map((imp) => imp.nodeId)));
		};
		setDeepError("");
		if (!withDeep) {
			showResult(propagatePerturbation(effectiveTargetId, text, propositions, chains));
			setDeepSummary(null);
			return;
		}
		setBusyDeep(true);
		void (async () => {
			try {
				const response = await fetch("/api/graph/counterfactual", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ targetNodeId: effectiveTargetId, assumptionText: text, synthesize: true }),
				});
				if (!response.ok) {
					const payload = await response.json().catch(() => ({})) as { error?: string };
					throw new Error(payload.error ?? `HTTP ${response.status}`);
				}
				const result = await response.json() as PerturbationResult & { narrative: string };
				showResult(result);
				setDeepSummary(result.narrative);
			} catch (error) {
				setDeepError(error instanceof Error ? error.message : String(error));
			} finally {
				setBusyDeep(false);
			}
		})();
	};

	const tabItems: Array<{ id: GraphIntelTab; label: string; icon: typeof NetworkIcon }> = [
		{ id: "isomorphism", label: copy.tabs.isomorphism, icon: NetworkIcon },
		{ id: "whatif", label: copy.tabs.whatif, icon: FlameIcon },
		{ id: "diff", label: copy.tabs.diff, icon: GitCompareArrowsIcon },
		{ id: "feynman", label: copy.tabs.feynman, icon: GraduationCapIcon },
		{ id: "arena", label: copy.tabs.arena, icon: ScaleIcon },
		{ id: "microlab", label: copy.tabs.microlab, icon: FlaskConicalIcon },
	];

	return (
		<aside
			data-testid="graph-intel-dock"
			aria-label={copy.title}
			className={`lh-no-drag fixed top-14 right-3 bottom-24 z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xl ${
				wideModal ? "left-3 lg:left-auto lg:w-[min(64rem,calc(100vw-2rem))]" : "w-[min(30rem,calc(100vw-1.5rem))]"
			}`}
		>
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
				<h2 className="truncate text-sm font-semibold text-foreground">{copy.title}</h2>
				<button
					type="button"
					onClick={() => {
						onHighlightNodes(new Set());
						onTabChange(null);
					}}
					aria-label={copy.close}
					className="lh-icon-button min-h-11 min-w-11"
					style={{ minHeight: 44, minWidth: 44 }}
				>
					<XIcon className="size-4" aria-hidden="true" />
				</button>
			</div>

			<div className="flex shrink-0 flex-wrap gap-1 border-b border-border bg-muted/20 px-3 py-1.5">
				{tabItems.map((tab) => {
					const Icon = tab.icon;
					const active = openTab === tab.id;
					return (
						<button
							key={tab.id}
							type="button"
							data-testid={`graph-intel-tab-${tab.id}`}
							aria-pressed={active}
							onClick={() => onTabChange(tab.id)}
							className={`flex min-h-9 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
								active
									? "bg-[var(--lh-course-surface)] text-[var(--lh-course-ink)]"
									: "text-muted-foreground hover:bg-accent hover:text-foreground"
							}`}
						>
							<Icon className="size-3.5 shrink-0" aria-hidden="true" />
							<span>{tab.label}</span>
						</button>
					);
				})}
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
				{openTab === "isomorphism" && (
					<div className="space-y-4">
						<p className="leading-relaxed text-muted-foreground">{copy.isoIntro}</p>

						<div>
							<h3 className="mb-2 text-xs font-semibold text-foreground">
								{copy.isoCrossPairs} ({isoPairs.length})
							</h3>
							{isoPairs.length === 0 ? (
								<p className="rounded-md border border-border bg-muted/20 p-3 leading-relaxed text-muted-foreground">
									{copy.isoNoPairs}
								</p>
							) : (
								<div className="divide-y divide-border border-y border-border">
									{isoPairs.map((pair) => (
										<div key={pair.id} className="space-y-2 py-3">
											<div className="flex items-center justify-between gap-2">
												<span className="font-semibold text-foreground">
													{pair.coneA.sinkName} ↔ {pair.coneB.sinkName}
												</span>
												<span className="rounded bg-[var(--lh-course-surface)] px-1.5 py-0.5 font-medium text-[var(--lh-course-ink)] tabular-nums">
													{Math.round(pair.structuralScore * 100)}%
												</span>
											</div>
											<p className="leading-relaxed text-muted-foreground">{pair.bridgeSummary}</p>
											<button
												type="button"
												onClick={() =>
													onHighlightNodes(
														new Set([
															...pair.coneA.nodes.map((n) => n.id),
															...pair.coneB.nodes.map((n) => n.id),
														]),
													)
												}
												className="lh-button min-h-9 px-2.5 text-xs text-primary"
											>
												{copy.isoHighlight}
											</button>
										</div>
									))}
								</div>
							)}
						</div>

						<div>
							<h3 className="mb-2 text-xs font-semibold text-foreground">
								{copy.isoBuiltins} ({builtinMatches.length})
							</h3>
							<div className="divide-y divide-border border-y border-border">
								{builtinMatches.map((m) => (
									<div key={m.id} className="space-y-2 py-3" data-testid="builtin-archetype-match">
										<div className="flex items-center justify-between gap-2">
											<span className="font-semibold text-foreground">
												{locale === "zh-CN" ? m.archetype.zhTitle : m.archetype.title} · {m.cone.sinkName}
											</span>
											<span className="text-muted-foreground tabular-nums">
												{Math.round(m.structuralScore * 100)}%
											</span>
										</div>
										<p className="leading-relaxed text-muted-foreground">
											{locale === "zh-CN" && ARCHETYPE_ZH[m.archetype.id]
												? ARCHETYPE_ZH[m.archetype.id]!.mechanism
												: m.archetype.coreMechanism}
										</p>
										<ul className="space-y-1 text-xs text-foreground/90">
											{m.roleBindings.slice(0, 4).map((rb) => (
												<li key={`${rb.archetypeRoleId}-${rb.learnerNodeId}`}>
													<span className="text-muted-foreground">{rb.archetypeRoleName} ↦ </span>
													<span className="font-medium">{rb.learnerNodeName}</span>
												</li>
											))}
										</ul>
										<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
											<span className="text-xs text-muted-foreground">
												{(locale === "zh-CN" && ARCHETYPE_ZH[m.archetype.id]
													? ARCHETYPE_ZH[m.archetype.id]!.examples
													: m.archetype.crossDomainExamples.slice(0, 2)
												).join(" · ")}
											</span>
											<button
												type="button"
												onClick={() => onHighlightNodes(new Set(m.cone.nodes.map((n) => n.id)))}
												className="lh-button min-h-9 px-2.5 text-xs text-primary"
											>
												{copy.isoHighlight}
											</button>
										</div>
									</div>
								))}
							</div>
						</div>
					</div>
				)}

				{openTab === "whatif" && (
					<div className="space-y-4">
						<label className="block space-y-1">
							<span className="font-medium text-foreground">{copy.whatIfTarget}</span>
							<select
								data-testid="whatif-target-select"
								value={effectiveTargetId}
								onChange={(e) => setTargetId(e.target.value)}
								className="h-10 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
							>
								{propositions.map((n) => (
									<option key={n.id} value={n.id}>
										{n.name}
									</option>
								))}
							</select>
						</label>

						<label className="block space-y-1">
							<span className="font-medium text-foreground">{copy.whatIfAssumption}</span>
							<textarea
								data-testid="whatif-assumption-input"
								rows={2}
								value={assumption}
								onChange={(e) => setAssumption(e.target.value)}
								placeholder={copy.whatIfPlaceholder}
								className="w-full rounded-md border border-input bg-background p-2.5 text-xs text-foreground"
							/>
						</label>

						<div className="flex flex-wrap gap-2">
							<button
								type="button"
								data-testid="whatif-run-btn"
								onClick={() => runPerturbation(false)}
								className="flex min-h-10 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
							>
								<FlameIcon className="size-3.5" aria-hidden="true" />
								{copy.whatIfRun}
							</button>
							<button
								type="button"
								disabled={busyDeep}
								onClick={() => runPerturbation(true)}
								className="flex min-h-10 items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
							>
								<SparklesIcon className="size-3.5 text-primary" aria-hidden="true" />
								{copy.whatIfDeep}
							</button>
						</div>

						{deepError && <p role="alert" className="break-words text-sm text-destructive">{deepError}</p>}
						{shockwave && (
							<div className="space-y-3 border-t border-border pt-3" data-testid="whatif-results">
								<div className="grid grid-cols-3 gap-2 text-center">
									<div className="rounded-md border border-border p-2">
										<div className="text-base font-semibold text-primary tabular-nums">{shockwave.summary.inverted}</div>
										<div className="text-xs text-muted-foreground">{copy.whatIfInverted}</div>
									</div>
									<div className="rounded-md border border-border p-2">
										<div className="text-base font-semibold text-destructive tabular-nums">{shockwave.summary.destabilized}</div>
										<div className="text-xs text-muted-foreground">{copy.whatIfDestabilized}</div>
									</div>
									<div className="rounded-md border border-border p-2">
										<div className="text-base font-semibold text-[var(--lh-success)] tabular-nums">{shockwave.summary.reconfigured}</div>
										<div className="text-xs text-muted-foreground">{copy.whatIfReconfigured}</div>
									</div>
								</div>

								{deepSummary && (
									<div className="rounded-md border border-border bg-muted/20 p-3 leading-relaxed text-foreground">
										{deepSummary}
									</div>
								)}

								{shockwave.inventionOpportunities.length > 0 && (
									<div>
										<h3 className="mb-1.5 font-semibold text-foreground">{copy.whatIfInventions}</h3>
										<ul className="divide-y divide-border border-y border-border">
											{shockwave.inventionOpportunities.map((opp) => (
												<li key={`${opp.chainId}-${opp.nodeId}`} className="py-2 leading-relaxed">
													<div className="font-medium text-foreground">{opp.name}</div>
													<p className="mt-0.5 text-muted-foreground">{opp.prompt}</p>
												</li>
											))}
										</ul>
									</div>
								)}

								<ul className="divide-y divide-border border-y border-border">
									{shockwave.impacts.map((imp) => (
										<li key={imp.nodeId} className="py-2 leading-relaxed">
											<div className="flex items-center justify-between gap-2">
												<span className="font-medium text-foreground">
													W{imp.wave} · {imp.name}
												</span>
												<span className="text-xs text-muted-foreground">{imp.status}</span>
											</div>
											<p className="mt-0.5 text-muted-foreground">{imp.explanation}</p>
										</li>
									))}
								</ul>
							</div>
						)}
					</div>
				)}

				{openTab === "diff" && diffResult && (
					<div className="space-y-4" data-testid="graph-diff-panel">
						<p className="leading-relaxed text-muted-foreground">{copy.diffIntro}</p>
						<div className="flex flex-wrap gap-1.5">
							{(
								[
									["hour", copy.diffLastHour],
									["day", copy.diffLastDay],
									["all", copy.diffAll],
								] as const
							).map(([id, label]) => (
								<button
									key={id}
									type="button"
									aria-pressed={diffSpan === id}
									onClick={() => {
										setDiffSpan(id);
									}}
									className={`min-h-9 rounded-md border px-2.5 py-1 text-xs ${
										diffSpan === id ? "border-primary text-primary font-medium" : "border-border text-muted-foreground"
									}`}
								>
									{label}
								</button>
							))}
						</div>

						<div className="grid grid-cols-3 gap-2 text-center">
							<button
								type="button"
								onClick={() => onHighlightNodes(new Set(diffResult.addedNodes.map((n) => n.id)))}
								className="rounded-md border border-border p-2 transition-colors hover:bg-accent"
							>
								<div className="text-base font-semibold text-primary tabular-nums">{diffResult.addedNodes.length}</div>
								<div className="text-xs text-muted-foreground">{copy.diffAdded}</div>
							</button>
							<div className="rounded-md border border-border p-2">
								<div className="text-base font-semibold text-foreground tabular-nums">
									{diffResult.removedNodes.length + diffResult.removedChains.length}
								</div>
								<div className="text-xs text-muted-foreground">{copy.diffRemoved}</div>
							</div>
							<button
								type="button"
								onClick={() =>
									onHighlightNodes(
										new Set(diffResult.epistemicChanges.filter((c) => c.afterStatus === "verified").map((c) => c.nodeId)),
									)
								}
								className="rounded-md border border-border p-2 transition-colors hover:bg-accent"
							>
								<div className="text-base font-semibold text-[var(--lh-success)] tabular-nums">
									{diffResult.epistemicChanges.filter((c) => c.afterStatus === "verified").length}
								</div>
								<div className="text-xs text-muted-foreground">{copy.diffVerified}</div>
							</button>
						</div>
					</div>
				)}

				{openTab === "feynman" && (
					<FeynmanStudio
						key={effectiveTargetId}
						initialTargetId={effectiveTargetId || undefined}
						nodes={propositions}
						chains={chains}
						onMastered={() => onEpistemicUpdated()}
					/>
				)}

				{openTab === "arena" && (
					<EpistemicArena
						key={effectiveTargetId}
						initialNodeId={effectiveTargetId || undefined}
						initialClaim={selectedNode?.statement}
						nodes={propositions}
						chains={chains}
						onVerdictCommitted={() => onEpistemicUpdated()}
					/>
				)}

				{openTab === "microlab" && (
					<MicroLabWorkbench
						key={effectiveTargetId}
						initialNodeId={effectiveTargetId || undefined}
						initialNodeName={selectedNode?.name}
						initialStatement={selectedNode?.statement}
					/>
				)}
			</div>
		</aside>
	);
}

export function NodeEpistemicQuickBar({
	node,
	epistemic,
	onUpdated,
}: {
	node: GraphNode;
	epistemic?: EpistemicRecord;
	onUpdated: () => void;
}) {
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const [saving, setSaving] = useState(false);

	const status = epistemic?.status ?? (node.provenance.length > 0 && node.provenance.every((p) => p.chatId.startsWith("src_")) ? "unverified" : "verified");

	const updateStatus = async (nextStatus: "verified" | "disputed") => {
		setSaving(true);
		try {
			const res = await fetch(`/api/graph/nodes/${encodeURIComponent(node.id)}/epistemic`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ status: nextStatus, verifiedBy: "user" }),
			});
			if (res.ok) onUpdated();
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="mt-3 space-y-2 border-t border-border pt-2.5 text-xs" data-testid="node-epistemic-bar">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="inline-flex items-center gap-1 font-medium">
					{status === "verified" ? (
						<>
							<CheckCircle2Icon className="size-3.5 text-[var(--lh-success)]" aria-hidden="true" />
							<span className="text-[var(--lh-success)]">{zh ? "已确认" : "Confirmed"}</span>
						</>
					) : status === "disputed" ? (
						<>
							<ShieldAlertIcon className="size-3.5 text-destructive" aria-hidden="true" />
							<span className="text-destructive">{zh ? "说法有出入" : "Disputed"}</span>
						</>
					) : (
						<>
							<ShieldCheckIcon className="size-3.5 text-[var(--lh-warning)]" aria-hidden="true" />
							<span className="text-[var(--lh-warning)]">{zh ? "来自资料·待确认" : "From source · unconfirmed"}</span>
						</>
					)}
				</span>
				{status !== "verified" && (
					<button
						type="button"
						disabled={saving}
						data-testid="promote-verified-btn"
						onClick={() => void updateStatus("verified")}
						className="rounded border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
					>
						{zh ? "标为已确认" : "Mark confirmed"}
					</button>
				)}
			</div>

		</div>
	);
}
