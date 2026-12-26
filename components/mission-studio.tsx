"use client";

import React, {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type FormEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
} from "react";
import Link from "next/link";
import {
	AlertTriangle,
	ArrowUpRight,
	BookOpen,
	Check,
	CheckCircle2,
	CircleDashed,
	Compass,
	Copy,
	Download,
	Eye,
	FileText,
	FlaskConical,
	GraduationCap,
	Link2,
	PenLine,
	Plus,
	RefreshCw,
	Scale,
	ShieldAlert,
	Trash2,
	X,
} from "lucide-react";
import {
	analyzeDeliverableGrounding,
	effectiveFrontierReadiness,
	exportGroundedDeliverableMarkdown,
	MISSION_DELIVERABLE_TYPES,
	type GroundedClaim,
	type GroundingClaimStatus,
	type GraphNode,
	type MissionDeliverableType,
	type MissionEpistemicRecord,
	type MissionFrontierItem,
	type MissionFrontierReadiness,
	type MissionOverviewData,
	type MissionPickerSource,
	type MissionRecord,
	type MissionSourceRef,
} from "@/src/core";
import { useI18n, type Locale } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";

export type MissionWorkbenchMode = "overview" | "microlab" | "feynman" | "arena";
export type MissionMobilePane = "frontier" | "workbench" | "deliverable";
export type DeliverableViewMode = "split" | "edit" | "audit";

export interface MissionWorkbenchSlotContext {
	mission: MissionRecord;
	item: MissionFrontierItem;
	node?: GraphNode;
	epistemic?: MissionEpistemicRecord;
	locale: Locale;
	onMarkVerified: (frontierItemId: string) => void;
	onInsertCitation: (anchorId: string) => void;
	onPreviewSource?: (sourceRef: MissionSourceRef, item: MissionFrontierItem) => void;
}

type StudioOverview = MissionOverviewData & { epistemicError?: string };

async function readMissionResponse<T>(response: Response): Promise<T> {
	if (response.ok) return response.json() as Promise<T>;
	const body = await response.text();
	let reason = body || `HTTP ${response.status} ${response.statusText}`;
	try {
		const payload = JSON.parse(body) as { error?: unknown } | null;
		if (typeof payload?.error === "string") reason = payload.error;
	} catch { /* Keep the response text. */ }
	throw new Error(reason);
}

export interface MissionStudioProps {
	initialData?: StudioOverview;
	initialMissionId?: string;
	/** Optional render slot for Leap #3 Predict-Observe-Explain Micro-Lab (`micro-lab-card.tsx`). */
	renderMicroLab?: (ctx: MissionWorkbenchSlotContext) => ReactNode;
	/** Optional render slot for Leap #1 Feynman Reversal (`feynman-studio.tsx`). */
	renderFeynman?: (ctx: MissionWorkbenchSlotContext) => ReactNode;
	/** Optional render slot for Leap #2 Adversarial Epistemic Arena (`epistemic-arena.tsx`). */
	renderArena?: (ctx: MissionWorkbenchSlotContext) => ReactNode;
	/** Optional source page preview callback (`source-preview-drawer.tsx`). */
	onPreviewSource?: (sourceRef: MissionSourceRef, item: MissionFrontierItem) => void;
	/** Optional fetch implementation override for deterministic testing. */
	fetcher?: typeof fetch;
	/** Optional callback invoked when the user exports grounded Markdown. */
	onExportMarkdown?: (markdown: string, mission: MissionRecord) => void;
}

const STUDIO_COPY = {
	"zh-CN": {
		pageTitle: "目标拆解与写作",
		selectMission: "切换当前目标",
		newMissionBtn: "新建目标",
		cancelNewMission: "取消",
		repruneBtn: "重新梳理关键点",
		repruning: "梳理中…",
		deleteMissionAria: "删除当前目标",
		renameMission: "改名",
		untitledMission: "未命名目标",
		trashCount: (count: number) => `回收站（${count}）`,
		emptyTrash: "回收站是空的",
		restoreMission: "恢复",
		purgeMission: "彻底删除",
		confirmPurge: "彻底删除这个目标？删了就找不回来了。",
		saveNowBtn: "保存",
		savingState: "正在保存…",
		savedState: "已自动保存",
		unsavedState: "有未保存修改",
		exportBtn: "导出 Markdown（附依据清单）",
		copiedExport: "已复制全文",
		copyExportBtn: "复制 Markdown",
		closeExportPreview: "收起预览",
		exportPreviewHeading: "导出预览（含依据清单）",
		mobileTabsAria: "切换分栏",
		tabFrontier: "关键前提",
		tabWorkbench: "逐个弄懂",
		tabDeliverable: "写作草稿",
		// New mission composer
		composerHeading: "带着真实目标来学",
		composerHint: "写下你要完成的具体方案、报告或要解决的问题，系统会自动帮你挑出必须先弄懂的知识点，跳过无关旁支。",
		fieldTitle: "名称（可选）",
		fieldTitlePlaceholder: "例如：低内应力环氧固化工艺方案",
		fieldObjective: "你要完成什么目标",
		fieldObjectivePlaceholder: "例如：周五前理清固化收缩和凝胶点的关系，写出一份可上机测试的升温固化方案",
		fieldDeliverableType: "文稿类型",
		fieldSources: "参考资料与笔记（可选）",
		noSourcesAvailable: "暂时没有已导入的外部资料，可以直接根据现有知识图谱创建。",
		createSubmit: "梳理关键点并开始",
		creatingSubmit: "正在梳理…",
		deliverableTypes: {
			experiment_plan: "实验方案",
			technical_memo: "技术备忘",
			literature_review: "资料综述",
			troubleshooting: "问题排查",
		} as Record<MissionDeliverableType, string>,
		// Empty state
		emptyHeading: "从你要解决的问题倒推该学什么",
		emptyBody: "输入一份要写的实验方案、技术总结或排查思路。左边列出必须先弄懂的关键点，中间随时做小测试，右边边学边写并核对每句话有没有依据。",
		// Left pane: Frontier
		frontierHeading: "先要搞懂的关键点",
		frontierCountSummary: (cleared: number, total: number) => `已掌握 ${cleared} / ${total}`,
		prunedSummary: (pruned: number) => `已跳过 ${pruned} 个与当前目标无关的旁支知识点`,
		noFrontierItems: "还没有梳理出前置要点，点上方「重新梳理关键点」或把目标写得更具体一些。",
		insertCiteBtn: (id: string) => `引用到正文 [#${id}]`,
		viewSourceBtn: "查看原页",
		dependsOnLabel: "先要明白：",
		readinessLabels: {
			verified: "已掌握",
			unverified_source: "来自资料·待确认",
			due_or_weak: "快忘了·需复习",
			missing_gap: "还没学过",
			disputed: "说法有出入",
		},
		// Center pane: Workbench
		workbenchHeading: "逐个弄懂",
		modeOverview: "理清脉络",
		modeMicroLab: "先猜再试",
		modeFeynman: "自己讲一遍",
		modeArena: "正反辨析",
		openLessonLink: "针对这一点去上课",
		markVerifiedBtn: "标为已弄懂",
		alreadyVerifiedBadge: "已弄懂",
		statementLabel: "要点内容",
		epistemicNoteLabel: "当前把握情况",
		epistemicVerifiedDesc: "这一点已经过推导和练习验证，可以放心写进方案里。",
		epistemicUnverifiedSourceDesc: "这一点只来自外部导入资料，写进正式方案前最好核对一下成立条件。",
		epistemicWeakDesc: "这一点最近快到复习时间或还不牢靠，建议先在上方试着画画走势或自己讲一遍。",
		epistemicGapDesc: "这一点目前还是空白，点「针对这一点去上课」就能快速补上。",
		epistemicDisputedDesc: "注意：关于这一点目前有互相矛盾的说法，引用前请先辨析清楚。",
		sourceInspectHeading: "原文出处",
		closeSourceInspect: "收起出处",
		masteryError: (reason: string) => `掌握记录读取失败：${reason}`,
		// Right pane: Deliverable
		deliverableHeading: "方案与笔记正文",
		viewSplit: "分栏",
		viewEdit: "只写正文",
		viewAudit: "检查依据",
		auditVerified: "已确认",
		auditUnverified: "来自资料·待确认",
		auditDisputed: "说法有出入",
		auditUnanchored: "未标依据",
		quickInsertLabel: "插入依据编号：",
		editorAriaLabel: "方案与笔记 Markdown 编辑器",
		auditListHeading: "逐句依据核对",
		auditEmpty: "在上方写下你的方案或总结，并用 [#编号] 标出依据，这里会自动帮你检查哪句话还没落到实处。",
		claimStatusBadge: {
			verified: "有可靠依据",
			unverified: "依据待确认",
			disputed: "说法有出入",
			unanchored: "未标明依据",
		} as Record<GroundingClaimStatus, string>,
		unanchoredAdvice: "这句话还没有标出对应的知识点 [#编号]，建议关联左侧要点或补充实验依据。",
		unverifiedAdvice: "这句话引用的资料还没核对过成立条件，采用前请确认适用范围。",
		disputedAdvice: "这句话引用的知识点存在互相矛盾的说法，建议先在「正反辨析」里理清。",
		loadError: "无法读取目标数据，请检查本地服务连接后重试。",
		saveError: "保存修改失败，请稍后重试。",
		shortcutHint: "快捷键：Alt+1/2/3 切换分栏 · Ctrl+S 保存 · Ctrl+Shift+E 导出",
	},
	en: {
		pageTitle: "Mission Synthesis Studio",
		selectMission: "Select active mission",
		newMissionBtn: "New Mission",
		cancelNewMission: "Cancel",
		repruneBtn: "Re-prune Frontier",
		repruning: "Pruning…",
		deleteMissionAria: "Delete current mission",
		renameMission: "Rename",
		untitledMission: "Untitled Mission",
		trashCount: (count: number) => `Recycle Bin (${count})`,
		emptyTrash: "The recycle bin is empty",
		restoreMission: "Restore",
		purgeMission: "Delete Permanently",
		confirmPurge: "Permanently delete this mission? You can’t recover it.",
		saveNowBtn: "Save Draft",
		savingState: "Saving…",
		savedState: "Auto-saved",
		unsavedState: "Unsaved edits",
		exportBtn: "Export Markdown with Provenance",
		copiedExport: "Copied Markdown",
		copyExportBtn: "Copy Markdown",
		closeExportPreview: "Close Preview",
		exportPreviewHeading: "Exported Deliverable & Provenance Appendix",
		mobileTabsAria: "Studio workspace panes",
		tabFrontier: "Frontier",
		tabWorkbench: "Workbench",
		tabDeliverable: "Deliverable",
		// New mission composer
		composerHeading: "Start a Backward-Pruned Mission",
		composerHint: "State your concrete engineering, experimental, or synthesis objective. Praxis walks backward along reasoning chains to isolate only the minimal prerequisite cone.",
		fieldTitle: "Mission Title (Optional)",
		fieldTitlePlaceholder: "e.g. Low-Stress Epoxy Step-Cure Protocol",
		fieldObjective: "Concrete Deliverable Objective",
		fieldObjectivePlaceholder: "e.g. Master cure-shrinkage vs. gelation coupling and draft a low-stress ramp schedule before Friday",
		fieldDeliverableType: "Deliverable Format",
		fieldSources: "Linked Library & Notes Sources (Optional)",
		noSourcesAvailable: "No external files imported yet; pruning will run directly over your knowledge graph.",
		createSubmit: "Prune Frontier & Open Studio",
		creatingSubmit: "Pruning…",
		deliverableTypes: {
			experiment_plan: "Experiment Plan",
			technical_memo: "Technical Memo",
			literature_review: "Literature Review",
			troubleshooting: "Troubleshooting Brief",
		} as Record<MissionDeliverableType, string>,
		// Empty state
		emptyHeading: "Work backward from a real deliverable",
		emptyBody: "Define an experiment plan, technical memo, or troubleshooting brief you need to ship. The studio prunes unrelated graph branches and audits every claim in your draft against verified propositions.",
		// Left pane: Frontier
		frontierHeading: "Prerequisite Frontier & Evidence",
		frontierCountSummary: (cleared: number, total: number) => `${cleared} / ${total} cleared`,
		prunedSummary: (pruned: number) => `Filtered out ${pruned} unrelated branch propositions`,
		noFrontierItems: "No prerequisite checkpoints yet. Re-prune or refine your objective.",
		insertCiteBtn: (id: string) => `Cite [#${id}]`,
		viewSourceBtn: "View Source Page",
		dependsOnLabel: "Depends on:",
		readinessLabels: {
			verified: "Verified",
			unverified_source: "Unverified Source",
			due_or_weak: "Due / Weak",
			missing_gap: "Missing Gap",
			disputed: "Disputed",
		},
		// Center pane: Workbench
		workbenchHeading: "Work Through It",
		modeOverview: "Key Idea",
		modeMicroLab: "Predict & Test",
		modeFeynman: "Explain It",
		modeArena: "Weigh Sides",
		openLessonLink: "Start Targeted Lesson",
		markVerifiedBtn: "Mark Prerequisite Verified",
		alreadyVerifiedBadge: "Verified & Ready",
		statementLabel: "Proposition Statement",
		epistemicNoteLabel: "Epistemic Grounding Status",
		epistemicVerifiedDesc: "Verified through lesson checks and stable in spaced review. Safe to anchor production claims.",
		epistemicUnverifiedSourceDesc: "Imported from external notes [unverified source]. Verify implicit assumptions before relying on this claim in production.",
		epistemicWeakDesc: "Due or unstable in FSRS spaced review. Run a quick Feynman check or Micro-Lab before citing.",
		epistemicGapDesc: "Prerequisite gap identified for your objective. Start a targeted lesson to establish rigorous backing.",
		epistemicDisputedDesc: "Warning: Active contradiction recorded on this proposition. Citing it flags a conflict in your deliverable.",
		sourceInspectHeading: "Source Page Provenance",
		closeSourceInspect: "Close Provenance",
		masteryError: (reason: string) => `Could not read mastery records: ${reason}`,
		// Right pane: Deliverable
		deliverableHeading: "Grounded Deliverable Draft",
		viewSplit: "Split",
		viewEdit: "Editor",
		viewAudit: "Audit",
		auditVerified: "Verified",
		auditUnverified: "Unverified",
		auditDisputed: "Disputed",
		auditUnanchored: "Unanchored",
		quickInsertLabel: "Quick cite:",
		editorAriaLabel: "Grounded deliverable Markdown editor",
		auditListHeading: "Paragraph-by-Paragraph Grounding Audit",
		auditEmpty: "Write assertions in the Markdown editor and attach [#id] anchors to see live epistemic verification.",
		claimStatusBadge: {
			verified: "Verified",
			unverified: "Unverified Source",
			disputed: "Disputed",
			unanchored: "Unanchored Claim",
		} as Record<GroundingClaimStatus, string>,
		unanchoredAdvice: "Substantive assertion lacks any [#id] proposition anchor. Link a prerequisite or supply evidence.",
		unverifiedAdvice: "Backed only by an [unverified source] document or unstable prerequisite. Verify before shipping.",
		disputedAdvice: "Anchored to a proposition with an active contradiction. Resolve in the Epistemic Arena first.",
		loadError: "Could not load Mission Studio data. Check the local server and try again.",
		saveError: "Could not save mission updates. Please retry.",
		shortcutHint: "Shortcuts: Alt+1/2/3 switch panes · Ctrl+S save · Ctrl+Shift+E export",
	},
} as const;

/** Authored Orienteering checkpoint control SVG (double ring for active, solid check for verified, dashed ahead). */
function CheckpointControlMark({
	number,
	selected,
	effectiveState,
}: {
	number: number;
	selected: boolean;
	effectiveState: MissionFrontierReadiness | "disputed";
}) {
	const strokeColor =
		effectiveState === "disputed"
			? "var(--destructive)"
			: selected
				? "var(--lh-course)"
				: effectiveState === "verified"
					? "var(--lh-success)"
					: effectiveState === "unverified_source"
						? "var(--lh-warning)"
						: "var(--muted-foreground)";

	const dashed = effectiveState === "missing_gap" || effectiveState === "due_or_weak";

	return (
		<svg
			width="28"
			height="28"
			viewBox="0 0 28 28"
			className="shrink-0"
			aria-hidden="true"
		>
			{selected && (
				<circle
					cx="14"
					cy="14"
					r="12.5"
					fill="var(--lh-course-surface)"
					stroke="var(--lh-course)"
					strokeWidth="1.5"
				/>
			)}
			<circle
				cx="14"
				cy="14"
				r={selected ? "9.5" : "11"}
				fill={selected ? "none" : "var(--background)"}
				stroke={strokeColor}
				strokeWidth="1.75"
				strokeDasharray={dashed ? "3 2.5" : undefined}
			/>
			<text
				x="14"
				y="14"
				textAnchor="middle"
				dominantBaseline="central"
				fill={selected ? "var(--lh-course-ink)" : "var(--foreground)"}
				className="lh-map-number"
				style={{ fontSize: "12px" }}
			>
				{number}
			</text>
		</svg>
	);
}

function ReadinessIcon({ state }: { state: MissionFrontierReadiness | "disputed" }) {
	if (state === "verified") {
		return <CheckCircle2 size={14} strokeWidth={1.85} className="shrink-0 text-[var(--lh-success)]" aria-hidden="true" />;
	}
	if (state === "disputed") {
		return <ShieldAlert size={14} strokeWidth={1.85} className="shrink-0 text-destructive" aria-hidden="true" />;
	}
	if (state === "unverified_source") {
		return <AlertTriangle size={14} strokeWidth={1.85} className="shrink-0 text-[var(--lh-warning)]" aria-hidden="true" />;
	}
	return <CircleDashed size={14} strokeWidth={1.85} className="shrink-0 text-muted-foreground" aria-hidden="true" />;
}

/** Render claim text with interactive `[#id]` buttons that highlight & focus the frontier item. */
function ClaimRichText({
	text,
	onSelectAnchor,
}: {
	text: string;
	onSelectAnchor: (anchorId: string) => void;
}) {
	const parts: ReactNode[] = [];
	const pattern = /\[#([A-Za-z0-9_.:-]+)\]/g;
	let lastIndex = 0;
	let match: RegExpExecArray | null;
	let partKey = 0;

	while ((match = pattern.exec(text)) !== null) {
		if (match.index > lastIndex) {
			parts.push(<span key={`t_${partKey++}`}>{text.slice(lastIndex, match.index)}</span>);
		}
		const anchorId = match[1]!;
		parts.push(
			<button
				key={`a_${partKey++}`}
				type="button"
				data-anchor-chip={anchorId}
				onClick={() => onSelectAnchor(anchorId)}
				className="mx-0.5 inline-flex items-center gap-1 rounded-sm border border-border bg-[var(--lh-course-surface)] px-1.5 py-0.5 font-mono text-xs font-medium text-[var(--lh-course-ink)] transition-colors hover:border-[var(--lh-course)]"
			>
				<Link2 size={11} strokeWidth={1.8} aria-hidden="true" />
				<span>{`[#${anchorId}]`}</span>
			</button>,
		);
		lastIndex = match.index + match[0].length;
	}
	if (lastIndex < text.length) {
		parts.push(<span key={`t_${partKey++}`}>{text.slice(lastIndex)}</span>);
	}
	return <>{parts}</>;
}

export function MissionStudio({
	initialData,
	initialMissionId,
	renderMicroLab,
	renderFeynman,
	renderArena,
	onPreviewSource,
	fetcher,
	onExportMarkdown,
}: MissionStudioProps) {
	const { locale } = useI18n();
	const copy = STUDIO_COPY[locale];
	const runFetch = fetcher ?? fetch;
	const uid = useId();

	const [missions, setMissions] = useState<MissionRecord[]>(() => initialData?.missions ?? []);
	const [trashedMissions, setTrashedMissions] = useState<MissionRecord[]>([]);
	const [showTrash, setShowTrash] = useState(false);
	const [renamingMission, setRenamingMission] = useState<{ id: string; title: string } | null>(null);
	const [availableNodes, setAvailableNodes] = useState<GraphNode[]>(
		() => initialData?.availableNodes ?? [],
	);
	const [availableSources, setAvailableSources] = useState<MissionPickerSource[]>(
		() => initialData?.availableSources ?? [],
	);
	const [epistemicStates, setEpistemicStates] = useState<Record<string, MissionEpistemicRecord>>(
		() => initialData?.epistemicStates ?? {},
	);
	const [loading, setLoading] = useState<boolean>(!initialData);
	const [epistemicError, setEpistemicError] = useState(initialData?.epistemicError);
	const [error, setError] = useState<string | null>(null);

	const [activeMissionId, setActiveMissionId] = useState<string | null>(() => {
		if (initialMissionId && initialData?.missions.some((m) => m.id === initialMissionId)) {
			return initialMissionId;
		}
		return initialData?.missions[0]?.id ?? null;
	});

	const [showComposer, setShowComposer] = useState<boolean>(
		() => Boolean(initialData && initialData.missions.length === 0),
	);
	const [newTitle, setNewTitle] = useState("");
	const [newObjective, setNewObjective] = useState("");
	const [newType, setNewType] = useState<MissionDeliverableType>("experiment_plan");
	const [newSourceIds, setNewSourceIds] = useState<string[]>([]);
	const [creating, setCreating] = useState(false);

	const [selectedFrontierId, setSelectedFrontierId] = useState<string | null>(null);
	const [workbenchMode, setWorkbenchMode] = useState<MissionWorkbenchMode>("overview");
	const [mobilePane, setMobilePane] = useState<MissionMobilePane>("frontier");
	const [deliverableView, setDeliverableView] = useState<DeliverableViewMode>("split");

	const [saveStatus, setSaveStatus] = useState<"saved" | "dirty" | "saving">("saved");
	const [repruning, setRepruning] = useState(false);
	const [inlineSourcePreview, setInlineSourcePreview] = useState<MissionSourceRef | null>(null);
	const [exportedMarkdown, setExportedMarkdown] = useState<string | null>(null);
	const [copiedExport, setCopiedExport] = useState(false);

	const editorRef = useRef<HTMLTextAreaElement | null>(null);
	const frontierPaneRef = useRef<HTMLElement | null>(null);
	const workbenchPaneRef = useRef<HTMLElement | null>(null);
	const saveTimerRef = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);

	const activeMission = useMemo(
		() => missions.find((m) => m.id === activeMissionId) ?? missions[0] ?? null,
		[missions, activeMissionId],
	);

	// Keep activeMissionId & selectedFrontierId synchronized when missions change
	useEffect(() => {
		if (!activeMission && missions.length > 0) {
			setActiveMissionId(missions[0]!.id);
		}
	}, [activeMission, missions]);

	useEffect(() => {
		if (!activeMission) {
			setSelectedFrontierId(null);
			return;
		}
		if (
			!selectedFrontierId ||
			!activeMission.frontier.some((item) => item.id === selectedFrontierId)
		) {
			setSelectedFrontierId(activeMission.frontier[0]?.id ?? null);
		}
	}, [activeMission, selectedFrontierId]);

	useEffect(() => {
		setInlineSourcePreview(null);
	}, [selectedFrontierId]);

	// Initial fetch when initialData was not supplied via SSR
	const loadOverview = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await runFetch("/api/missions", { cache: "no-store" });
			const payload = await readMissionResponse<StudioOverview>(res);
			setMissions(payload.missions ?? []);
			setAvailableNodes(payload.availableNodes ?? []);
			setAvailableSources(payload.availableSources ?? []);
			setEpistemicError(payload.epistemicError);
			if (!payload.epistemicError) setEpistemicStates(payload.epistemicStates);
			if ((payload.missions ?? []).length === 0) {
				setShowComposer(true);
			} else {
				setActiveMissionId((prev) =>
					prev && payload.missions.some((m) => m.id === prev)
						? prev
						: (payload.missions[0]?.id ?? null),
				);
			}
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		} finally {
			setLoading(false);
		}
	}, [runFetch]);

	useEffect(() => {
		if (!initialData) {
			void loadOverview();
		}
	}, [initialData, loadOverview]);

	const loadTrash = useCallback(async () => {
		try {
			const res = await runFetch("/api/missions?scope=trash", { cache: "no-store" });
			const payload = await readMissionResponse<MissionOverviewData>(res);
			setTrashedMissions(payload.missions);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : copy.loadError);
		}
	}, [runFetch, copy.loadError]);

	useEffect(() => {
		void loadTrash();
	}, [loadTrash]);

	useEffect(() => {
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current.timer);
		};
	}, []);

	const selectedFrontierItem = useMemo(() => {
		if (!activeMission) return null;
		return (
			activeMission.frontier.find((f) => f.id === selectedFrontierId) ??
			activeMission.frontier[0] ??
			null
		);
	}, [activeMission, selectedFrontierId]);

	const nodeById = useMemo(
		() => new Map(availableNodes.map((n) => [n.id, n])),
		[availableNodes],
	);

	const grounding = useMemo(() => {
		if (!activeMission) return null;
		return analyzeDeliverableGrounding(
			activeMission.draftMarkdown,
			activeMission.frontier,
			availableNodes,
			epistemicStates,
		);
	}, [activeMission, availableNodes, epistemicStates]);

	const persistMissionPatch = useCallback(
		async (
			missionId: string,
			patch: Partial<Pick<MissionRecord, "draftMarkdown" | "title" | "frontier" | "objective">>,
		) => {
			setSaveStatus("saving");
			try {
				const res = await runFetch(`/api/missions/${encodeURIComponent(missionId)}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(patch),
				});
				const { mission } = await readMissionResponse<{ mission?: MissionRecord }>(res);
				if (mission) {
					setMissions((prev) => prev.map((m) => m.id === mission.id ? {
						...m,
						...(patch.title !== undefined ? { title: mission.title } : {}),
						...(patch.objective !== undefined ? { objective: mission.objective } : {}),
						...(patch.frontier !== undefined ? { frontier: mission.frontier } : {}),
						...(patch.draftMarkdown !== undefined ? { draftMarkdown: mission.draftMarkdown } : {}),
						updatedAt: mission.updatedAt,
					} : m));
				}
				setSaveStatus("saved");
				return true;
			} catch (error) {
				setSaveStatus("dirty");
				setError(error instanceof Error ? error.message : String(error));
				return false;
			}
		},
		[runFetch],
	);

	const updateDraftMarkdown = useCallback(
		(nextDraft: string, immediate = false) => {
			if (!activeMission) return;
			const targetId = activeMission.id;
			setMissions((prev) =>
				prev.map((m) => (m.id === targetId ? { ...m, draftMarkdown: nextDraft } : m)),
			);
			setSaveStatus("dirty");
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current.timer);
			if (immediate) {
				saveTimerRef.current = null;
				void persistMissionPatch(targetId, { draftMarkdown: nextDraft });
			} else {
				const timer = setTimeout(() => {
					saveTimerRef.current = null;
					void persistMissionPatch(targetId, { draftMarkdown: nextDraft });
				}, 450);
				saveTimerRef.current = { id: targetId, timer };
			}
		},
		[activeMission, persistMissionPatch],
	);

	const insertCitationIntoDraft = useCallback(
		(anchorId: string, prefixSentence?: string) => {
			if (!activeMission) return;
			const tag = `[#${anchorId}]`;
			const textarea = editorRef.current;
			const current = activeMission.draftMarkdown;

			if (prefixSentence && prefixSentence.trim().length > 0) {
				const bullet = `- ${prefixSentence.trim()} ${tag}`;
				const next = current.trimEnd().length > 0 ? `${current.trimEnd()}\n${bullet}\n` : `${bullet}\n`;
				updateDraftMarkdown(next, true);
				return;
			}

			if (
				textarea &&
				typeof textarea.selectionStart === "number" &&
				typeof textarea.selectionEnd === "number" &&
				document.activeElement === textarea
			) {
				const start = textarea.selectionStart;
				const end = textarea.selectionEnd;
				const needLeadingSpace = start > 0 && !/\s/.test(current[start - 1] ?? "");
				const insertText = `${needLeadingSpace ? " " : ""}${tag}`;
				const next = `${current.slice(0, start)}${insertText}${current.slice(end)}`;
				updateDraftMarkdown(next, false);
				return;
			}

			const trimmed = current.trimEnd();
			const next = trimmed.length > 0 ? `${trimmed} ${tag}\n` : `${tag}\n`;
			updateDraftMarkdown(next, false);
		},
		[activeMission, updateDraftMarkdown],
	);

	const handleMarkFrontierVerified = useCallback(
		(frontierItemId: string) => {
			if (!activeMission) return;
			const nextFrontier = activeMission.frontier.map((item) =>
				item.id === frontierItemId ? { ...item, readiness: "verified" as const } : item,
			);
			const targetItem = activeMission.frontier.find((item) => item.id === frontierItemId);
			setMissions((prev) =>
				prev.map((m) => (m.id === activeMission.id ? { ...m, frontier: nextFrontier } : m)),
			);
			// Update client epistemic map as verified+stable when learner promotes a checkpoint
			setEpistemicStates((prev) => {
				const next = { ...prev };
				next[frontierItemId] = {
					nodeId: frontierItemId,
					status: "verified",
					stable: true,
					verified: true,
				};
				if (targetItem?.nodeId) {
					next[targetItem.nodeId] = {
						nodeId: targetItem.nodeId,
						status: "verified",
						stable: true,
						verified: true,
					};
				}
				return next;
			});
			void persistMissionPatch(activeMission.id, { frontier: nextFrontier });
		},
		[activeMission, persistMissionPatch],
	);

	const handleCreateMission = async (event: FormEvent) => {
		event.preventDefault();
		const objective = newObjective.trim();
		if (creating) return;
		setCreating(true);
		setError(null);
		try {
			const res = await runFetch("/api/missions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title: newTitle.trim() || undefined,
					objective,
					deliverableType: newType,
					sourceIds: newSourceIds,
					locale,
				}),
			});
			const data = await readMissionResponse<{ mission: MissionRecord; analysisErrors?: string[] }>(res);
			if (data.analysisErrors?.length) setError(data.analysisErrors.join("\n"));
			setMissions((prev) => [data.mission, ...prev.filter((m) => m.id !== data.mission.id)]);
			setActiveMissionId(data.mission.id);
			setSelectedFrontierId(data.mission.frontier[0]?.id ?? null);
			setShowComposer(false);
			setNewTitle("");
			setNewObjective("");
			setNewSourceIds([]);
			setSaveStatus("saved");
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		} finally {
			setCreating(false);
		}
	};

	const handleReprune = async () => {
		if (!activeMission || repruning) return;
		setRepruning(true);
		setError(null);
		try {
			const res = await runFetch(`/api/missions/${encodeURIComponent(activeMission.id)}/prune`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			const data = await readMissionResponse<{ mission: MissionRecord; analysisErrors?: string[] }>(res);
			if (data.analysisErrors?.length) setError(data.analysisErrors.join("\n"));
			setMissions((prev) =>
				prev.map((m) => (m.id === data.mission.id ? data.mission : m)),
			);
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		} finally {
			setRepruning(false);
		}
	};

	const handleRenameMission = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (renamingMission && await persistMissionPatch(renamingMission.id, { title: renamingMission.title })) {
			setRenamingMission(null);
		}
	};

	const handleDeleteMission = async () => {
		if (!activeMission) return;
		const targetId = activeMission.id;
		if (saveTimerRef.current?.id === targetId) {
			clearTimeout(saveTimerRef.current.timer);
			saveTimerRef.current = null;
			if (!(await persistMissionPatch(targetId, { draftMarkdown: activeMission.draftMarkdown }))) return;
		} else if (!saveTimerRef.current && saveStatus !== "saved") {
			if (!(await persistMissionPatch(targetId, {
				draftMarkdown: activeMission.draftMarkdown,
				frontier: activeMission.frontier,
			}))) return;
		}
		try {
			const res = await runFetch(`/api/missions/${encodeURIComponent(targetId)}`, {
				method: "DELETE",
			});
			await readMissionResponse<unknown>(res);
			const remaining = missions.filter((m) => m.id !== targetId);
			setMissions((prev) => prev.filter((m) => m.id !== targetId));
			setActiveMissionId(remaining[0]?.id ?? null);
			setRenamingMission(null);
			setExportedMarkdown(null);
			if (remaining.length === 0) setShowComposer(true);
			await loadTrash();
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : copy.saveError);
		}
	};

	const handleRestoreMission = async (id: string) => {
		try {
			const res = await runFetch(`/api/missions/${encodeURIComponent(id)}/restore`, { method: "POST" });
			const { mission } = await readMissionResponse<{ mission: MissionRecord }>(res);
			setTrashedMissions((prev) => prev.filter((m) => m.id !== id));
			setMissions((prev) => [mission, ...prev.filter((m) => m.id !== id)]);
			setActiveMissionId(id);
			setShowComposer(false);
			setShowTrash(false);
			setRenamingMission(null);
			setExportedMarkdown(null);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : copy.saveError);
		}
	};

	const handlePurgeMission = async (id: string) => {
		if (!window.confirm(copy.confirmPurge)) return;
		try {
			const res = await runFetch(`/api/missions/${encodeURIComponent(id)}?purge=1`, { method: "DELETE" });
			await readMissionResponse<unknown>(res);
			setTrashedMissions((prev) => prev.filter((m) => m.id !== id));
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : copy.saveError);
		}
	};

	const handleExportMarkdown = useCallback(() => {
		if (!activeMission) return;
		const markdown = exportGroundedDeliverableMarkdown(activeMission, {
			locale,
			graphNodes: availableNodes,
			epistemicStates,
		});
		setExportedMarkdown(markdown);
		onExportMarkdown?.(markdown, activeMission);

		try {
			if (typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
				const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
				const url = URL.createObjectURL(blob);
				const link = document.createElement("a");
				const safeSlug = activeMission.title
					.replace(/[<>:"/\\|?*]+/g, "-")
					.replace(/\s+/g, "-")
					.slice(0, 48) || activeMission.id;
				link.href = url;
				link.download = `${safeSlug}-grounded.md`;
				link.click();
				setTimeout(() => URL.revokeObjectURL(url), 1000);
			}
		} catch {
			// Headless / test DOM without Blob download support still shows inline export preview
		}
	}, [activeMission, locale, availableNodes, epistemicStates, onExportMarkdown]);

	const handleCopyExport = async () => {
		if (!exportedMarkdown) return;
		try {
			if (!navigator.clipboard?.writeText) {
				throw new Error(locale === "zh-CN" ? "当前浏览器环境不支持剪贴板写入" : "Clipboard writeText is unavailable in this environment");
			}
			await navigator.clipboard.writeText(exportedMarkdown);
			setCopiedExport(true);
			setTimeout(() => setCopiedExport(false), 1800);
		} catch (cause) {
			setError(cause instanceof Error && cause.message ? cause.message : String(cause));
		}
	};

	const handleSelectAnchorFromDraft = useCallback(
		(anchorId: string) => {
			if (!activeMission) return;
			const match = activeMission.frontier.find(
				(f) => f.id === anchorId || f.nodeId === anchorId,
			);
			if (match) {
				setSelectedFrontierId(match.id);
				setMobilePane("workbench");
			}
		},
		[activeMission],
	);

	const handlePreviewSourceTrigger = useCallback(
		(sourceRef: MissionSourceRef, item: MissionFrontierItem) => {
			if (onPreviewSource) {
				onPreviewSource(sourceRef, item);
			} else {
				setInlineSourcePreview((prev) =>
					prev?.label === sourceRef.label && prev?.filePath === sourceRef.filePath
						? null
						: sourceRef,
				);
				setMobilePane("workbench");
			}
		},
		[onPreviewSource],
	);

	// Workspace keyboard shortcuts
	const handleWorkspaceKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (event.altKey && !event.ctrlKey && !event.metaKey) {
			if (event.key === "1") {
				event.preventDefault();
				setMobilePane("frontier");
				frontierPaneRef.current?.focus();
				return;
			}
			if (event.key === "2") {
				event.preventDefault();
				setMobilePane("workbench");
				workbenchPaneRef.current?.focus();
				return;
			}
			if (event.key === "3") {
				event.preventDefault();
				setMobilePane("deliverable");
				if (deliverableView === "audit") setDeliverableView("split");
				editorRef.current?.focus();
				return;
			}
		}

		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
			event.preventDefault();
			if (activeMission) {
				if (saveTimerRef.current) clearTimeout(saveTimerRef.current.timer);
				saveTimerRef.current = null;
				void persistMissionPatch(activeMission.id, {
					draftMarkdown: activeMission.draftMarkdown,
				});
			}
			return;
		}

		if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "e") {
			event.preventDefault();
			handleExportMarkdown();
			return;
		}

		if (event.key === "Escape" && showComposer && missions.length > 0) {
			event.preventDefault();
			setShowComposer(false);
		}
	};

	const selectedEffectiveState = selectedFrontierItem
		? effectiveFrontierReadiness(selectedFrontierItem, epistemicStates)
		: "missing_gap";

	const slotContext: MissionWorkbenchSlotContext | null =
		activeMission && selectedFrontierItem
			? {
					mission: activeMission,
					item: selectedFrontierItem,
					node: selectedFrontierItem.nodeId
						? nodeById.get(selectedFrontierItem.nodeId)
						: nodeById.get(selectedFrontierItem.id),
					epistemic:
						epistemicStates[selectedFrontierItem.id] ??
						(selectedFrontierItem.nodeId
							? epistemicStates[selectedFrontierItem.nodeId]
							: undefined),
					locale,
					onMarkVerified: handleMarkFrontierVerified,
					onInsertCitation: (anchorId) => insertCitationIntoDraft(anchorId),
					onPreviewSource: handlePreviewSourceTrigger,
			  }
			: null;

	return (
		<main
			className="flex h-dvh min-w-0 flex-col bg-background text-foreground"
			data-testid="mission-studio"
			onKeyDown={handleWorkspaceKeyDown}
		>
			<TopBar className="justify-between">
				<div className="flex min-w-0 flex-1 items-center gap-3">
					<Compass
						size={18}
						strokeWidth={1.85}
						className="shrink-0 text-[var(--lh-course)]"
						aria-hidden="true"
					/>
					<h1 className="font-title truncate text-base sm:text-lg">{copy.pageTitle}</h1>

					{activeMission && (
						<div className="flex min-w-0 max-w-xs flex-1 items-center gap-1 sm:max-w-sm">
							{renamingMission?.id === activeMission.id ? (
								<form
									className="flex min-w-0 flex-1 items-center gap-1"
									onSubmit={(e) => void handleRenameMission(e)}
								>
									<input
										aria-label={copy.renameMission}
										value={renamingMission.title}
										onInput={(e) => setRenamingMission({ id: activeMission.id, title: e.currentTarget.value })}
										placeholder={copy.untitledMission}
										autoFocus
										onKeyDown={(e) => {
											if (e.key === "Escape") setRenamingMission(null);
										}}
										className="lh-field h-9 w-full min-w-0 py-1 text-sm"
									/>
									<button type="submit" className="lh-icon-button" aria-label={copy.saveNowBtn}>
										<Check size={16} aria-hidden="true" />
									</button>
								</form>
							) : (
								<>
									<label htmlFor={`${uid}-mission-select`} className="sr-only">
										{copy.selectMission}
									</label>
									<select
										id={`${uid}-mission-select`}
										data-testid="mission-selector"
										value={activeMission.id}
										onChange={(e) => {
											setActiveMissionId(e.target.value);
											setShowComposer(false);
											setShowTrash(false);
											setExportedMarkdown(null);
										}}
										className="lh-field h-9 w-full min-w-0 truncate py-1 text-sm"
									>
										{missions.map((m) => (
												<option key={m.id} value={m.id}>
													{m.title || copy.untitledMission} ({copy.deliverableTypes[m.deliverableType]})
												</option>
										))}
									</select>
									<button
										type="button"
										onClick={() => setRenamingMission({ id: activeMission.id, title: activeMission.title })}
										aria-label={copy.renameMission}
										title={copy.renameMission}
										className="lh-icon-button shrink-0"
									>
										<PenLine size={16} aria-hidden="true" />
									</button>
								</>
							)}
						</div>
					)}
					<button
						type="button"
						aria-expanded={showTrash}
						aria-controls={`${uid}-mission-trash`}
						onClick={() => setShowTrash((v) => !v)}
						className="lh-button shrink-0 whitespace-nowrap"
					>
						{copy.trashCount(trashedMissions.length)}
					</button>
				</div>

				<div className="flex shrink-0 items-center gap-2">
					{activeMission && !showComposer && (
						<>
							<button
								type="button"
								onClick={() => void handleReprune()}
								disabled={repruning}
								data-testid="mission-reprune-btn"
								className="lh-button hidden sm:inline-flex"
							>
								<RefreshCw size={15} strokeWidth={1.75} aria-hidden="true" />
								<span>{repruning ? copy.repruning : copy.repruneBtn}</span>
							</button>
							<button
								type="button"
								onClick={() => void handleDeleteMission()}
								aria-label={copy.deleteMissionAria}
								title={copy.deleteMissionAria}
								className="lh-icon-button"
							>
								<Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
							</button>
						</>
					)}
					<button
						type="button"
						data-testid="toggle-new-mission-btn"
						onClick={() => {
							setShowTrash(false);
							setShowComposer((v) => showTrash || !v);
						}}
						className={showComposer && !showTrash ? "lh-button" : "lh-button lh-button-primary"}
					>
						{showComposer && !showTrash ? (
							<>
								<X size={15} strokeWidth={1.85} aria-hidden="true" />
								<span>{copy.cancelNewMission}</span>
							</>
						) : (
							<>
								<Plus size={15} strokeWidth={1.85} aria-hidden="true" />
								<span>{copy.newMissionBtn}</span>
							</>
						)}
					</button>
				</div>
			</TopBar>

			{epistemicError && (
				<p role="alert" className="border-b border-border px-4 py-2 text-sm text-destructive">
					{copy.masteryError(epistemicError)}
				</p>
			)}
			{error && (
				<div
					role="alert"
					className="flex items-center justify-between gap-3 border-b border-border bg-[color-mix(in_srgb,var(--destructive)_10%,var(--background))] px-4 py-2 text-sm text-destructive"
				>
					<span className="inline-flex items-center gap-2">
						<ShieldAlert size={15} strokeWidth={1.85} aria-hidden="true" />
						<span>{error}</span>
					</span>
					<button
						type="button"
						onClick={() => setError(null)}
						aria-label={copy.cancelNewMission}
						className="lh-icon-button"
					>
						<X size={14} strokeWidth={1.8} aria-hidden="true" />
					</button>
				</div>
			)}

			{showTrash && (
				<section id={`${uid}-mission-trash`} className="max-h-[40dvh] shrink-0 overflow-y-auto border-b border-border bg-muted px-4 py-3">
					{trashedMissions.length === 0 ? (
						<p className="text-sm text-muted-foreground">{copy.emptyTrash}</p>
					) : (
						<ul className="space-y-2">
							{trashedMissions.map((mission) => (
								<li key={mission.id} className="flex items-center justify-between gap-2">
									<span className="min-w-0 break-words text-sm">{mission.title || copy.untitledMission}</span>
									<div className="flex shrink-0 gap-2">
										<button type="button" className="lh-button" onClick={() => void handleRestoreMission(mission.id)}>
											{copy.restoreMission}
										</button>
										<button type="button" className="lh-button text-destructive" onClick={() => void handlePurgeMission(mission.id)}>
											{copy.purgeMission}
										</button>
									</div>
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{/* Inline New Mission Composer (no modal interruption) */}
			{showComposer && !showTrash && (
				<section
					data-testid="new-mission-composer"
					aria-labelledby={`${uid}-composer-heading`}
					className="border-b border-border bg-muted px-4 py-5 sm:px-6"
				>
					<form
						onSubmit={(e) => void handleCreateMission(e)}
						className="mx-auto max-w-4xl space-y-4"
					>
						<div className="space-y-1">
							<h2 id={`${uid}-composer-heading`} className="text-lg font-semibold">
								{copy.composerHeading}
							</h2>
							<p className="max-w-[70ch] text-sm leading-relaxed text-muted-foreground">
								{copy.composerHint}
							</p>
						</div>

						<div className="grid gap-4 sm:grid-cols-2">
							<div className="space-y-1.5">
								<label htmlFor={`${uid}-new-title`} className="block text-sm font-medium">
									{copy.fieldTitle}
								</label>
								<input
									id={`${uid}-new-title`}
									type="text"
									value={newTitle}
									onChange={(e) => setNewTitle(e.target.value)}
									placeholder={copy.fieldTitlePlaceholder}
									className="lh-field w-full text-sm"
								/>
							</div>

							<div className="space-y-1.5">
								<label htmlFor={`${uid}-new-type`} className="block text-sm font-medium">
									{copy.fieldDeliverableType}
								</label>
								<select
									id={`${uid}-new-type`}
									value={newType}
									onChange={(e) => setNewType(e.target.value as MissionDeliverableType)}
									className="lh-field w-full text-sm"
								>
									{MISSION_DELIVERABLE_TYPES.map((typeKey) => (
										<option key={typeKey} value={typeKey}>
											{copy.deliverableTypes[typeKey]}
										</option>
									))}
								</select>
							</div>
						</div>

						<div className="space-y-1.5">
							<label htmlFor={`${uid}-new-objective`} className="block text-sm font-medium">
								{copy.fieldObjective}
							</label>
							<textarea
								id={`${uid}-new-objective`}
								data-testid="new-mission-objective"
								rows={2}
								value={newObjective}
								onChange={(e) => setNewObjective(e.target.value)}
								onKeyDown={(e) => {
									if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
										e.preventDefault();
										void handleCreateMission(e as unknown as FormEvent);
									}
								}}
								placeholder={copy.fieldObjectivePlaceholder}
								className="lh-field w-full resize-y text-sm"
							/>
						</div>

						<div className="space-y-1.5">
							<span className="block text-sm font-medium">{copy.fieldSources}</span>
							{availableSources.length === 0 ? (
								<p className="text-xs text-muted-foreground">{copy.noSourcesAvailable}</p>
							) : (
								<div className="flex flex-wrap gap-2">
									{availableSources.map((src) => {
										const checked = newSourceIds.includes(src.id);
										return (
											<button
												key={src.id}
												type="button"
												aria-pressed={checked}
												onClick={() =>
													setNewSourceIds((prev) =>
														prev.includes(src.id)
															? prev.filter((id) => id !== src.id)
															: [...prev, src.id],
													)
												}
												title={src.label}
												className={`lh-button h-8 max-w-full min-w-0 px-2.5 py-1 text-xs ${
													checked
														? "border-[var(--lh-course)] bg-[var(--lh-course-surface)] text-[var(--lh-course-ink)]"
														: ""
												}`}
											>
												<FileText size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
												<span className="min-w-0 truncate">{src.label}</span>
											</button>
										);
									})}
								</div>
							)}
						</div>

						<div className="flex flex-wrap items-center justify-end gap-2 pt-1">
							{missions.length > 0 && (
								<button
									type="button"
									onClick={() => setShowComposer(false)}
									className="lh-button"
								>
									{copy.cancelNewMission}
								</button>
							)}
							<button
								type="submit"
								disabled={creating}
								data-testid="create-mission-submit"
								className="lh-button lh-button-primary"
							>
								<Compass size={15} strokeWidth={1.85} aria-hidden="true" />
								<span>{creating ? copy.creatingSubmit : copy.createSubmit}</span>
							</button>
						</div>
					</form>
				</section>
			)}

			{/* Loading skeleton */}
			{loading && !activeMission && (
				<div className="grid flex-1 gap-6 p-6 lg:grid-cols-3" aria-busy="true">
					<div className="h-48 rounded-md bg-muted" />
					<div className="h-48 rounded-md bg-muted" />
					<div className="h-48 rounded-md bg-muted" />
				</div>
			)}

			{/* Empty Onboarding State when no missions exist and composer is dismissed */}
			{!loading && !activeMission && !showComposer && (
				<div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
					<Compass
						size={36}
						strokeWidth={1.5}
						className="text-[var(--lh-contour)]"
						aria-hidden="true"
					/>
					<h2 className="mt-4 text-xl font-semibold">{copy.emptyHeading}</h2>
					<p className="mt-2 max-w-[58ch] text-sm leading-relaxed text-muted-foreground">
						{copy.emptyBody}
					</p>
					<button
						type="button"
						onClick={() => setShowComposer(true)}
						className="lh-button lh-button-primary mt-5"
					>
						<Plus size={15} strokeWidth={1.85} aria-hidden="true" />
						<span>{copy.newMissionBtn}</span>
					</button>
				</div>
			)}

			{/* Active Mission 3-Pane Workspace + Responsive Mobile Tab Bar (< 64rem / lg) */}
			{activeMission && grounding && (
				<>
					<div
						role="tablist"
						aria-label={copy.mobileTabsAria}
						className="flex shrink-0 border-b border-border bg-muted lg:hidden"
					>
						{(
							[
								{
									key: "frontier" as const,
									label: epistemicError ? copy.tabFrontier : `${copy.tabFrontier} (${grounding.frontierClearedCount}/${grounding.frontierTotalCount})`,
								},
								{ key: "workbench" as const, label: copy.tabWorkbench },
								{
									key: "deliverable" as const,
									label: epistemicError ? copy.tabDeliverable : `${copy.tabDeliverable} (${grounding.verifiedClaims})`,
								},
							] as const
						).map((tab) => {
							const selected = mobilePane === tab.key;
							return (
								<button
									key={tab.key}
									type="button"
									role="tab"
									aria-selected={selected}
									data-testid={`mobile-tab-${tab.key}`}
									onClick={() => setMobilePane(tab.key)}
									className={`min-h-11 flex-1 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${
										selected
											? "border-[var(--primary)] bg-background text-[var(--lh-course-ink)]"
											: "border-transparent text-muted-foreground hover:text-foreground"
									}`}
								>
									{tab.label}
								</button>
							);
						})}
					</div>

					<div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[minmax(19rem,23rem)_minmax(0,1fr)_minmax(23rem,29rem)]">
						{/* ── LEFT PANE: Prerequisite Frontier & Original Page Evidence ── */}
						<aside
							ref={frontierPaneRef}
							tabIndex={-1}
							data-testid="studio-pane-frontier"
							aria-labelledby={`${uid}-frontier-heading`}
							className={`min-h-0 flex-col overflow-y-auto border-border bg-background lg:flex lg:border-r ${
								mobilePane === "frontier" ? "flex" : "hidden"
							}`}
						>
							<div className="border-b border-border px-4 py-3.5">
								<div className="flex items-center justify-between gap-2">
									<h2 id={`${uid}-frontier-heading`} className="text-base font-semibold">
										{copy.frontierHeading}
									</h2>
									{!epistemicError && <span className="lh-label text-xs text-[var(--lh-course-ink)] tabular-nums">
										{copy.frontierCountSummary(
											grounding.frontierClearedCount,
											grounding.frontierTotalCount,
										)}
									</span>}
								</div>
								<p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
									{activeMission.objective}
								</p>
								{typeof activeMission.prunedOutCount === "number" && (
									<p
										data-testid="pruned-out-banner"
										className="mt-2 rounded-sm bg-muted px-2.5 py-1.5 text-xs text-muted-foreground tabular-nums"
									>
										{copy.prunedSummary(activeMission.prunedOutCount)}
									</p>
								)}
							</div>

							{activeMission.frontier.length === 0 ? (
								<div className="px-4 py-8 text-sm text-muted-foreground">
									{copy.noFrontierItems}
								</div>
							) : (
								<ol className="divide-y divide-border" data-testid="frontier-checkpoint-list">
									{activeMission.frontier.map((item, idx) => {
										const isSelected = selectedFrontierItem?.id === item.id;
										const effState = effectiveFrontierReadiness(item, epistemicStates);
										return (
											<li
												key={item.id}
												data-frontier-id={item.id}
												data-readiness={effState}
												className={`px-4 py-3.5 transition-colors ${
													isSelected ? "bg-[var(--lh-course-surface)]" : "hover:bg-accent/50"
												}`}
											>
												<div className="flex items-start gap-3">
													<button
														type="button"
														onClick={() => {
															setSelectedFrontierId(item.id);
															setMobilePane("workbench");
														}}
														aria-pressed={isSelected}
														className="flex min-h-11 min-w-0 flex-1 items-start gap-2.5 text-left"
													>
														<CheckpointControlMark
															number={idx + 1}
															selected={isSelected}
															effectiveState={effState}
														/>
														<div className="min-w-0 flex-1">
															<div className="flex flex-wrap items-center gap-1.5">
																<span
																	className={`text-sm font-semibold ${
																		isSelected
																			? "text-[var(--lh-course-ink)]"
																			: "text-foreground"
																	}`}
																>
																	{item.title}
																</span>
																<span className="font-mono text-xs text-muted-foreground">
																	{`#${item.id}`}
																</span>
															</div>
															<p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
																{item.statement}
															</p>
															<div className="mt-1.5 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
																<ReadinessIcon state={effState} />
																<span>{copy.readinessLabels[effState]}</span>
															</div>
														</div>
													</button>
												</div>

												{item.dependsOn.length > 0 && (
													<div className="mt-2 flex flex-wrap items-center gap-1 pl-9 text-xs text-muted-foreground">
														<span>{copy.dependsOnLabel}</span>
														{item.dependsOn.map((depId) => {
															const depIdx = activeMission.frontier.findIndex(
																(f) => f.id === depId,
															);
															return (
																<button
																	key={depId}
																	type="button"
																	onClick={() => setSelectedFrontierId(depId)}
																	className="rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground hover:bg-accent"
																>
																	{depIdx >= 0 ? `#${depIdx + 1}` : depId}
																</button>
															);
														})}
													</div>
												)}

												<div className="mt-2.5 flex flex-wrap items-center gap-2 pl-9">
													<button
														type="button"
														data-testid={`cite-frontier-${item.id}`}
														onClick={() => insertCitationIntoDraft(item.id)}
														className="lh-button h-8 px-2.5 py-1 text-xs"
													>
														<Link2 size={13} strokeWidth={1.75} aria-hidden="true" />
														<span>{copy.insertCiteBtn(item.id)}</span>
													</button>

													{item.sourceRef && (
														<button
															type="button"
															data-testid={`preview-source-${item.id}`}
															onClick={() =>
																handlePreviewSourceTrigger(item.sourceRef!, item)
															}
															className="lh-button h-8 px-2.5 py-1 text-xs"
														>
															<BookOpen size={13} strokeWidth={1.75} aria-hidden="true" />
															<span>
																{copy.viewSourceBtn} · {item.sourceRef.label}
															</span>
														</button>
													)}
												</div>
											</li>
										);
									})}
								</ol>
							)}
						</aside>

						{/* ── CENTER PANE: Active Reasoning & Experiment Workbench ── */}
						<section
							ref={workbenchPaneRef}
							tabIndex={-1}
							data-testid="studio-pane-workbench"
							aria-labelledby={`${uid}-workbench-heading`}
							className={`min-h-0 flex-col overflow-y-auto border-border bg-background lg:flex lg:border-r ${
								mobilePane === "workbench" ? "flex" : "hidden"
							}`}
						>
							<div className="border-b border-border px-5 py-3.5">
								<div className="flex flex-wrap items-center justify-between gap-3">
									<h2 id={`${uid}-workbench-heading`} className="text-base font-semibold">
										{copy.workbenchHeading}
									</h2>
									<div
										role="tablist"
										aria-label={copy.workbenchHeading}
										className="flex flex-wrap items-center gap-1"
									>
										{(
											[
												{ key: "overview" as const, label: copy.modeOverview, Icon: GraduationCap },
												{ key: "microlab" as const, label: copy.modeMicroLab, Icon: FlaskConical },
												{ key: "feynman" as const, label: copy.modeFeynman, Icon: PenLine },
												{ key: "arena" as const, label: copy.modeArena, Icon: Scale },
											] as const
										).map(({ key, label, Icon }) => {
											const active = workbenchMode === key;
											return (
												<button
													key={key}
													type="button"
													role="tab"
													aria-selected={active}
													data-testid={`workbench-mode-${key}`}
													onClick={() => setWorkbenchMode(key)}
													className={`lh-button h-8 px-2.5 py-1 text-xs ${
														active ? "lh-button-primary" : ""
													}`}
												>
													<Icon size={13} strokeWidth={1.8} aria-hidden="true" />
													<span>{label}</span>
												</button>
											);
										})}
									</div>
								</div>
							</div>

							{inlineSourcePreview && (
								<div
									data-testid="inline-source-preview"
									className="border-b border-border bg-muted px-5 py-3 text-sm"
								>
									<div className="flex items-center justify-between gap-2">
										<span className="inline-flex items-center gap-2 font-medium">
											<BookOpen size={15} strokeWidth={1.8} aria-hidden="true" />
											<span>
												{copy.sourceInspectHeading}: {inlineSourcePreview.label}
											</span>
										</span>
										<button
											type="button"
											onClick={() => setInlineSourcePreview(null)}
											aria-label={copy.closeSourceInspect}
											className="lh-icon-button"
										>
											<X size={15} strokeWidth={1.8} aria-hidden="true" />
										</button>
									</div>
									{inlineSourcePreview.filePath && (
										<p className="mt-1 font-mono text-xs text-muted-foreground">
											{inlineSourcePreview.filePath}
											{inlineSourcePreview.page !== undefined
												? ` (p.${inlineSourcePreview.page})`
												: ""}
										</p>
									)}
								</div>
							)}

							{selectedFrontierItem && slotContext ? (
								<div className="mx-auto w-full max-w-[72ch] space-y-6 px-5 py-6">
									{/* Selected Checkpoint Header */}
									<div className="space-y-2 border-b border-border pb-4">
										<div className="flex flex-wrap items-center justify-between gap-2">
											<h3 className="text-xl font-semibold">{selectedFrontierItem.title}</h3>
											<span className="lh-phase-chip">
												<ReadinessIcon state={selectedEffectiveState} />
												<span>{copy.readinessLabels[selectedEffectiveState]}</span>
											</span>
										</div>
										<p className="lh-prose text-base leading-relaxed text-foreground">
											{selectedFrontierItem.statement}
										</p>
									</div>

									{/* Mode 1: Overview & One-Click Start Lesson */}
									{workbenchMode === "overview" && (
										<div className="space-y-5" data-testid="workbench-panel-overview">
											<div className="space-y-2">
												<h4 className="text-sm font-semibold">{copy.epistemicNoteLabel}</h4>
												<p className="text-sm leading-relaxed text-muted-foreground">
													{selectedEffectiveState === "verified"
														? copy.epistemicVerifiedDesc
														: selectedEffectiveState === "disputed"
															? copy.epistemicDisputedDesc
															: selectedFrontierItem.readiness === "unverified_source"
																? copy.epistemicUnverifiedSourceDesc
																: selectedFrontierItem.readiness === "due_or_weak"
																	? copy.epistemicWeakDesc
																	: copy.epistemicGapDesc}
												</p>
											</div>

											<div className="flex flex-wrap items-center gap-2.5 pt-1">
												<Link
													href="/chat/new"
													data-testid="start-targeted-lesson-link"
													className="lh-button lh-button-primary"
												>
													<GraduationCap size={15} strokeWidth={1.85} aria-hidden="true" />
													<span>{copy.openLessonLink}</span>
													<ArrowUpRight size={14} strokeWidth={1.85} aria-hidden="true" />
												</Link>

												{selectedEffectiveState !== "verified" ? (
													<button
														type="button"
														data-testid="mark-checkpoint-verified-btn"
														onClick={() => handleMarkFrontierVerified(selectedFrontierItem.id)}
														className="lh-button"
													>
														<Check size={15} strokeWidth={1.85} aria-hidden="true" />
														<span>{copy.markVerifiedBtn}</span>
													</button>
												) : (
													<span className="inline-flex items-center gap-1.5 px-2 text-sm font-medium text-[var(--lh-success)]">
														<CheckCircle2 size={15} strokeWidth={1.85} aria-hidden="true" />
														<span>{copy.alreadyVerifiedBadge}</span>
													</span>
												)}

												<button
													type="button"
													onClick={() => insertCitationIntoDraft(selectedFrontierItem.id)}
													className="lh-button"
												>
													<Link2 size={15} strokeWidth={1.8} aria-hidden="true" />
													<span>{copy.insertCiteBtn(selectedFrontierItem.id)}</span>
												</button>
											</div>
										</div>
									)}

									{workbenchMode === "microlab" && renderMicroLab && (
										<div data-testid="workbench-panel-microlab">{renderMicroLab(slotContext)}</div>
									)}
									{workbenchMode === "feynman" && renderFeynman && (
										<div data-testid="workbench-panel-feynman">{renderFeynman(slotContext)}</div>
									)}
									{workbenchMode === "arena" && renderArena && (
										<div data-testid="workbench-panel-arena">{renderArena(slotContext)}</div>
									)}
								</div>
							) : (
								<div className="px-5 py-8 text-sm text-muted-foreground">
									{copy.noFrontierItems}
								</div>
							)}
						</section>

						{/* ── RIGHT PANE: Grounded Deliverable Draft & Real-Time Audit Strip ── */}
						<section
							data-testid="studio-pane-deliverable"
							aria-labelledby={`${uid}-deliverable-heading`}
							className={`min-h-0 flex-col overflow-hidden bg-background lg:flex ${
								mobilePane === "deliverable" ? "flex" : "hidden"
							}`}
						>
							{/* Deliverable Header + Mode Switch + Export */}
							<div className="border-b border-border px-4 py-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex items-center gap-2.5">
										<h2 id={`${uid}-deliverable-heading`} className="text-base font-semibold">
											{copy.deliverableHeading}
										</h2>
										<span
											data-testid="draft-save-status"
											className="text-xs text-muted-foreground"
										>
											{saveStatus === "saving"
												? copy.savingState
												: saveStatus === "dirty"
													? copy.unsavedState
													: copy.savedState}
										</span>
									</div>

									<div className="flex items-center gap-1.5">
										{(
											[
												{ key: "split" as const, label: copy.viewSplit, Icon: ColumnsIcon },
												{ key: "edit" as const, label: copy.viewEdit, Icon: PenLine },
												{ key: "audit" as const, label: copy.viewAudit, Icon: Eye },
											] as const
										).map(({ key, label, Icon }) => (
											<button
												key={key}
												type="button"
												aria-pressed={deliverableView === key}
												data-testid={`deliverable-view-${key}`}
												onClick={() => setDeliverableView(key)}
												className={`lh-button h-8 px-2 py-1 text-xs ${
													deliverableView === key
														? "border-[var(--lh-course)] bg-[var(--lh-course-surface)] text-[var(--lh-course-ink)]"
														: ""
												}`}
											>
												<Icon size={13} strokeWidth={1.8} aria-hidden="true" />
												<span>{label}</span>
											</button>
										))}
									</div>
								</div>

								{/* Grounding Audit Strip */}
								{!epistemicError && <div
									data-testid="grounding-audit-strip"
									className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border pt-2.5 text-xs tabular-nums"
								>
									<span
										data-testid="count-verified"
										className="inline-flex items-center gap-1 font-medium text-[var(--lh-success)]"
									>
										<CheckCircle2 size={13} strokeWidth={1.85} aria-hidden="true" />
										<span>
											{copy.auditVerified} {grounding.verifiedClaims}
										</span>
									</span>
									<span
										data-testid="count-unverified"
										className="inline-flex items-center gap-1 font-medium text-[var(--lh-warning)]"
									>
										<AlertTriangle size={13} strokeWidth={1.85} aria-hidden="true" />
										<span>
											{copy.auditUnverified} {grounding.unverifiedClaims}
										</span>
									</span>
									<span
										data-testid="count-disputed"
										className="inline-flex items-center gap-1 font-medium text-destructive"
									>
										<ShieldAlert size={13} strokeWidth={1.85} aria-hidden="true" />
										<span>
											{copy.auditDisputed} {grounding.disputedClaims}
										</span>
									</span>
									<span
										data-testid="count-unanchored"
										className="inline-flex items-center gap-1 font-medium text-muted-foreground"
									>
										<CircleDashed size={13} strokeWidth={1.85} aria-hidden="true" />
										<span>
											{copy.auditUnanchored} {grounding.unanchoredClaims}
										</span>
									</span>
								</div>}

								{/* Quick-Insert Citation Bar */}
								{activeMission.frontier.length > 0 && (
									<div
										data-testid="quick-cite-bar"
										className="mt-2.5 flex items-center gap-1.5 overflow-x-auto pb-0.5 text-xs"
									>
										<span className="shrink-0 text-muted-foreground">
											{copy.quickInsertLabel}
										</span>
										{activeMission.frontier.map((f, index) => (
											<button
												key={f.id}
												type="button"
												onClick={() => insertCitationIntoDraft(f.id)}
												className="shrink-0 rounded-sm border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground hover:bg-accent"
												title={`${f.title} — ${f.statement}`}
											>
												{`#${index + 1} [#${f.id}]`}
											</button>
										))}
									</div>
								)}
							</div>

							{/* Scrollable Editor + Live Grounding Audit Body */}
							<div className="min-h-0 flex-1 overflow-y-auto">
								{(deliverableView === "split" || deliverableView === "edit") && (
									<div className="border-b border-border p-4">
										<div className="mx-auto max-w-[72ch]">
											<label htmlFor={`${uid}-draft-editor`} className="sr-only">
												{copy.editorAriaLabel}
											</label>
											<textarea
												ref={editorRef}
												id={`${uid}-draft-editor`}
												data-testid="deliverable-markdown-editor"
												rows={deliverableView === "edit" ? 18 : 10}
												value={activeMission.draftMarkdown}
												onChange={(e) => updateDraftMarkdown(e.target.value)}
												className="lh-field lh-prose w-full resize-y font-sans text-sm leading-relaxed"
											/>
										</div>
									</div>
								)}

								{!epistemicError && (deliverableView === "split" || deliverableView === "audit") && (
									<div className="px-4 py-4" data-testid="deliverable-audit-list">
										<div className="mx-auto max-w-[72ch] space-y-3">
											<h3 className="text-sm font-semibold">{copy.auditListHeading}</h3>
											{grounding.claims.length === 0 ? (
												<p className="text-sm leading-relaxed text-muted-foreground">
													{copy.auditEmpty}
												</p>
											) : (
												<ul className="divide-y divide-border">
													{grounding.claims.map((claim: GroundedClaim) => {
														const rowTone =
															claim.status === "disputed"
																? "bg-[color-mix(in_srgb,var(--destructive)_8%,var(--background))]"
																: claim.status === "unverified"
																	? "bg-[color-mix(in_srgb,var(--lh-open)_18%,var(--background))]"
																	: "";
														const badgeTone =
															claim.status === "verified"
																? "text-[var(--lh-success)]"
																: claim.status === "disputed"
																	? "text-destructive"
																	: claim.status === "unverified"
																		? "text-[var(--lh-warning)]"
																		: "text-muted-foreground";
														return (
															<li
																key={claim.id}
																data-claim-status={claim.status}
																className={`py-3 px-2.5 text-sm ${rowTone}`}
															>
																<div className="flex flex-wrap items-center justify-between gap-2">
																	<span
																		className={`inline-flex items-center gap-1.5 text-xs font-semibold ${badgeTone}`}
																	>
																		{claim.status === "verified" && (
																			<CheckCircle2
																				size={13}
																				strokeWidth={1.85}
																				aria-hidden="true"
																			/>
																		)}
																		{claim.status === "unverified" && (
																			<AlertTriangle
																				size={13}
																				strokeWidth={1.85}
																				aria-hidden="true"
																			/>
																		)}
																		{claim.status === "disputed" && (
																			<ShieldAlert
																				size={13}
																				strokeWidth={1.85}
																				aria-hidden="true"
																			/>
																		)}
																		{claim.status === "unanchored" && (
																			<CircleDashed
																				size={13}
																				strokeWidth={1.85}
																				aria-hidden="true"
																			/>
																		)}
																		<span>{copy.claimStatusBadge[claim.status]}</span>
																	</span>
																	<span className="font-mono text-xs text-muted-foreground tabular-nums">
																		{`L${claim.lineStart}`}
																	</span>
																</div>

																<p className="lh-prose mt-1.5 text-sm leading-relaxed text-foreground">
																	<ClaimRichText
																		text={claim.text}
																		onSelectAnchor={handleSelectAnchorFromDraft}
																	/>
																</p>

																{claim.status === "unanchored" && (
																	<p className="mt-1.5 text-xs text-muted-foreground">
																		{copy.unanchoredAdvice}
																	</p>
																)}
																{claim.status === "unverified" && (
																	<p className="mt-1.5 text-xs text-[var(--lh-warning)]">
																		{copy.unverifiedAdvice}
																	</p>
																)}
																{claim.status === "disputed" && (
																	<p className="mt-1.5 text-xs text-destructive">
																		{copy.disputedAdvice}
																	</p>
																)}
															</li>
														);
													})}
												</ul>
											)}
										</div>
									</div>
								)}

								{exportedMarkdown && (
									<div
										data-testid="exported-markdown-preview"
										className="border-t border-border bg-muted px-4 py-4"
									>
										<div className="mx-auto max-w-[72ch] space-y-2.5">
											<div className="flex flex-wrap items-center justify-between gap-2">
												<h3 className="text-sm font-semibold">
													{copy.exportPreviewHeading}
												</h3>
												<div className="flex items-center gap-1.5">
													<button
														type="button"
														onClick={() => void handleCopyExport()}
														className="lh-button h-8 px-2.5 py-1 text-xs"
													>
														<Copy size={13} strokeWidth={1.8} aria-hidden="true" />
														<span>
															{copiedExport ? copy.copiedExport : copy.copyExportBtn}
														</span>
													</button>
													<button
														type="button"
														onClick={() => setExportedMarkdown(null)}
														aria-label={copy.closeExportPreview}
														className="lh-icon-button"
													>
														<X size={14} strokeWidth={1.8} aria-hidden="true" />
													</button>
												</div>
											</div>
											<pre className="max-h-60 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
												{exportedMarkdown}
											</pre>
										</div>
									</div>
								)}
							</div>

							{/* Bottom Deliverable Action Bar */}
							<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted px-4 py-2.5">
								<span className="hidden text-xs text-muted-foreground xl:inline">
									{copy.shortcutHint}
								</span>
								<div className="ml-auto flex items-center gap-2">
									<button
										type="button"
										onClick={() =>
											void persistMissionPatch(activeMission.id, {
												draftMarkdown: activeMission.draftMarkdown,
											})
										}
										className="lh-button h-9 text-xs"
									>
										<span>{copy.saveNowBtn}</span>
									</button>
									<button
										type="button"
										data-testid="export-grounded-markdown-btn"
										onClick={handleExportMarkdown}
										className="lh-button lh-button-primary h-9 text-xs"
									>
										<Download size={14} strokeWidth={1.85} aria-hidden="true" />
										<span>{copy.exportBtn}</span>
									</button>
								</div>
							</div>
						</section>
					</div>
				</>
			)}
		</main>
	);
}

/** Crisp 1.8px split-columns icon matching Lucide stroke weight. */
function ColumnsIcon({ size = 14, strokeWidth = 1.8 }: { size?: number; strokeWidth?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<rect x="3" y="4" width="18" height="16" rx="2" />
			<line x1="12" y1="4" x2="12" y2="20" />
		</svg>
	);
}
