/**
 * Leap #7 — Mission-Driven Synthesis Studio (`以终为始·战前沙盘工作台`, `/studio`).
 *
 * Pure browser-safe domain module:
 *  1. `MissionRecord` & `MissionFrontierItem` contracts.
 *  2. `pruneMissionFrontier` — deterministic reverse prerequisite cone pruner
 *     over `GraphNode[]`, `GraphChain[]`, `ReviewItem[]`, and `RecallResult[]`.
 *  3. `analyzeDeliverableGrounding` — live claim-to-graph grounding analyzer
 *     classifying assertions as `verified`, `unverified`, `disputed`, or `unanchored`.
 *  4. `exportGroundedDeliverableMarkdown` — clean Markdown deliverable exporter
 *     with a numbered Provenance & Verification Appendix table.
 *
 * Pure core law: NO node builtins, NO imports from `src/agent`, `src/server`, or `src/store`.
 */

import type { GraphChain, GraphNode } from "./contracts/graph.ts";
import { tokenize, type RecallResult } from "./recall.ts";
import type { ReviewItem } from "./review.ts";
import { sourceFileLabel } from "./source-label.ts";

export const CURRENT_MISSION_VERSION = 1;

export type MissionDeliverableType =
	| "experiment_plan"
	| "technical_memo"
	| "literature_review"
	| "troubleshooting";

export const MISSION_DELIVERABLE_TYPES: readonly MissionDeliverableType[] = [
	"experiment_plan",
	"technical_memo",
	"literature_review",
	"troubleshooting",
] as const;

export function isMissionDeliverableType(value: unknown): value is MissionDeliverableType {
	return (
		value === "experiment_plan" ||
		value === "technical_memo" ||
		value === "literature_review" ||
		value === "troubleshooting"
	);
}

export type MissionFrontierReadiness =
	| "verified"
	| "unverified_source"
	| "due_or_weak"
	| "missing_gap";

export interface MissionSourceRef {
	sourceId?: string;
	filePath?: string;
	page?: number;
	label: string;
}

export interface MissionFrontierItem {
	id: string;
	nodeId?: string;
	title: string;
	statement: string;
	depth: number;
	dependsOn: string[];
	readiness: MissionFrontierReadiness;
	sourceRef?: MissionSourceRef;
}

export interface MissionRecord {
	id: string;
	title: string;
	objective: string;
	deliverableType: MissionDeliverableType;
	createdAt: string;
	updatedAt: string;
	trashedAt?: string;
	sourceIds: string[];
	frontier: MissionFrontierItem[];
	draftMarkdown: string;
	/** Count of unrelated graph propositions filtered out during reverse prerequisite pruning. */
	prunedOutCount?: number;
	version?: number;
}

export type MissionSummary = Omit<MissionRecord, "draftMarkdown"> & {
	frontierClearedCount: number;
	frontierTotalCount: number;
};

export interface MissionPickerSource {
	id: string;
	filePath: string;
	label: string;
	origin: "graph_notes" | "library";
}

export interface MissionOverviewData {
	missions: MissionRecord[];
	availableNodes: GraphNode[];
	availableSources: MissionPickerSource[];
	epistemicStates: Record<string, MissionEpistemicRecord>;
}

// ─── Epistemic state normalization ───────────────────────────────────────────

export type MissionEpistemicStatusLiteral =
	| "verified"
	| "promoted"
	| "stable"
	| "unverified"
	| "unverified_source"
	| "due"
	| "weak"
	| "due_or_weak"
	| "missing_gap"
	| "disputed"
	| "contradicted"
	| "conflict";

export interface MissionEpistemicRecord {
	nodeId?: string;
	id?: string;
	status?: string;
	state?: string;
	verdict?: string;
	kind?: string;
	stable?: boolean;
	verified?: boolean;
	disputed?: boolean;
	contradicted?: boolean;
	conflictingNodeIds?: string[];
	scopeCondition?: string;
	note?: string;
}

export type MissionEpistemicEntry = MissionEpistemicStatusLiteral | MissionEpistemicRecord;

export type MissionEpistemicInput =
	| Readonly<Record<string, MissionEpistemicEntry>>
	| ReadonlyMap<string, MissionEpistemicEntry>
	| ReadonlyArray<MissionEpistemicRecord>
	| null
	| undefined;

export interface NormalizedEpistemicState {
	status: "verified" | "unverified" | "disputed";
	stable: boolean;
	note?: string;
	conflictingNodeIds?: string[];
}

function classifyEpistemicEntry(entry: MissionEpistemicEntry): NormalizedEpistemicState {
	if (typeof entry === "string") {
		const raw = entry.trim().toLowerCase();
		if (raw === "disputed" || raw === "contradicted" || raw === "conflict") {
			return { status: "disputed", stable: false };
		}
		if (raw === "verified" || raw === "promoted" || raw === "stable") {
			return { status: "verified", stable: true };
		}
		return { status: "unverified", stable: false };
	}

	const rawStatus = (entry.status ?? entry.verdict ?? entry.state ?? entry.kind ?? "")
		.trim()
		.toLowerCase();

	if (
		entry.disputed === true ||
		entry.contradicted === true ||
		(entry.conflictingNodeIds && entry.conflictingNodeIds.length > 0 && rawStatus !== "verified" && rawStatus !== "resolved" && rawStatus !== "promoted") ||
		rawStatus === "disputed" ||
		rawStatus === "contradicted" ||
		rawStatus === "conflict" ||
		rawStatus === "refuted"
	) {
		return {
			status: "disputed",
			stable: false,
			...(entry.note ?? entry.scopeCondition ? { note: entry.note ?? entry.scopeCondition } : {}),
			...(entry.conflictingNodeIds ? { conflictingNodeIds: [...entry.conflictingNodeIds] } : {}),
		};
	}

	if (
		entry.verified === false ||
		entry.stable === false ||
		rawStatus === "unverified" ||
		rawStatus === "unverified_source" ||
		rawStatus === "due" ||
		rawStatus === "weak" ||
		rawStatus === "due_or_weak" ||
		rawStatus === "missing_gap" ||
		rawStatus === "relearning" ||
		rawStatus === "new"
	) {
		return {
			status: "unverified",
			stable: false,
			...(entry.note ?? entry.scopeCondition ? { note: entry.note ?? entry.scopeCondition } : {}),
		};
	}

	if (
		entry.verified === true ||
		entry.stable === true ||
		rawStatus === "verified" ||
		rawStatus === "promoted" ||
		rawStatus === "stable" ||
		rawStatus === "resolved" ||
		rawStatus === "review"
	) {
		return {
			status: "verified",
			stable: true,
			...(entry.note ?? entry.scopeCondition ? { note: entry.note ?? entry.scopeCondition } : {}),
		};
	}

	return { status: "unverified", stable: false };
}

export function normalizeMissionEpistemicStates(
	input: MissionEpistemicInput,
): Map<string, NormalizedEpistemicState> {
	const out = new Map<string, NormalizedEpistemicState>();
	if (!input) return out;

	if (input instanceof Map) {
		for (const [key, value] of input.entries()) {
			if (typeof key === "string" && key.trim()) {
				out.set(key.trim(), classifyEpistemicEntry(value));
			}
		}
		return out;
	}

	if (Array.isArray(input)) {
		for (const item of input) {
			if (!item || typeof item !== "object") continue;
			const key = (item.nodeId ?? item.id ?? "").trim();
			if (!key) continue;
			out.set(key, classifyEpistemicEntry(item));
		}
		return out;
	}

	for (const [key, value] of Object.entries(input)) {
		if (key.trim() && value !== undefined) {
			out.set(key.trim(), classifyEpistemicEntry(value));
		}
	}
	return out;
}

function isExternalOnlyGraphNode(node: Pick<GraphNode, "provenance">): boolean {
	return (
		node.provenance.length === 0 ||
		node.provenance.every((point) => point.chatId.startsWith("src_"))
	);
}

// ─── Reverse Prerequisite Frontier Pruner ────────────────────────────────────

export interface SynthesizedMissionGapInput {
	id?: string;
	title: string;
	statement: string;
	dependsOn?: string[];
	sourceRef?: MissionSourceRef;
}

export interface PruneMissionFrontierInput {
	objective: string;
	title?: string;
	keywords?: readonly string[];
	deliverableType?: MissionDeliverableType;
	nodes: readonly GraphNode[];
	chains: readonly GraphChain[];
	reviewItems?: readonly ReviewItem[];
	recallHits?: readonly RecallResult[];
	sourceIds?: readonly string[];
	fileSources?: Readonly<Record<string, string>>;
	epistemicStates?: MissionEpistemicInput;
	synthesizedGaps?: readonly SynthesizedMissionGapInput[];
	nowMs?: number;
	maxGoalSeeds?: number;
}

export interface PruneMissionFrontierResult {
	frontier: MissionFrontierItem[];
	prunedOutCount: number;
	matchedGoalNodeIds: string[];
	totalGraphNodeCount: number;
}

const STOP_TOKENS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "into", "plan", "memo",
	"write", "build", "design", "create", "review", "study", "learn", "before",
	"after", "friday", "monday", "week", "today", "how", "what", "why", "use", "using",
	"方案", "设计", "撰写", "完成", "一套", "一个", "如何", "怎么", "之前", "周五", "目标", "报告", "总结", "分析",
]);

function extractGoalTokens(objective: string, title?: string, keywords?: readonly string[]): string[] {
	const parts = [title ?? "", objective, ...(keywords ?? [])].filter((s) => s.trim().length > 0);
	const raw = tokenize(parts.join(" "));
	const filtered = raw.filter((tok) => !STOP_TOKENS.has(tok));
	return filtered.length > 0 ? filtered : raw;
}

function resolveNodeSourceRef(
	node: GraphNode,
	fileSources: Readonly<Record<string, string>> | undefined,
	recallHits: readonly RecallResult[] | undefined,
): MissionSourceRef | undefined {
	const srcPoint = node.provenance.find((p) => p.chatId.startsWith("src_"));
	const srcId = srcPoint?.chatId;
	const mappedPath = srcId ? fileSources?.[srcId] : undefined;

	const matchingSourceHit = recallHits?.find((hit) => {
		if (hit.kind !== "source" || !hit.location || !("filePath" in hit.location)) return false;
		if (mappedPath && hit.location.filePath === mappedPath) return true;
		const hitTokens = new Set(tokenize(`${hit.title} ${hit.snippet}`));
		const nodeTokens = tokenize(`${node.name} ${node.statement}`);
		if (nodeTokens.length === 0) return false;
		const shared = nodeTokens.filter((t) => hitTokens.has(t)).length;
		return shared / nodeTokens.length >= 0.5;
	});

	const hitLoc =
		matchingSourceHit?.location && "filePath" in matchingSourceHit.location
			? matchingSourceHit.location
			: undefined;
	const filePath = mappedPath ?? hitLoc?.filePath;
	const page = hitLoc?.page;

	if (!srcId && !filePath) return undefined;
	const baseLabel = filePath ? sourceFileLabel(filePath) : (srcId ?? "source");
	return {
		...(srcId ? { sourceId: srcId } : {}),
		...(filePath ? { filePath } : {}),
		...(page !== undefined ? { page } : {}),
		label: page !== undefined ? `${baseLabel} · p.${page}` : baseLabel,
	};
}

function computeNodeReadiness(
	node: GraphNode,
	reviewById: ReadonlyMap<string, ReviewItem> | null,
	epistemicMap: ReadonlyMap<string, NormalizedEpistemicState>,
	nowMs: number,
): MissionFrontierReadiness {
	const epistemic = epistemicMap.get(node.id);
	if (epistemic?.status === "disputed") {
		return "due_or_weak";
	}
	const externalOnly = isExternalOnlyGraphNode(node);
	if (externalOnly && epistemic?.status !== "verified") {
		return "unverified_source";
	}
	if (epistemic?.status === "unverified") {
		return externalOnly ? "unverified_source" : "due_or_weak";
	}

	if (reviewById !== null) {
		const review = reviewById.get(node.id);
		if (!review) {
			return epistemic?.status === "verified" && epistemic.stable ? "verified" : "due_or_weak";
		}
		const isDue = Number.isFinite(Date.parse(review.due)) && Date.parse(review.due) <= nowMs;
		const weakRetrievability =
			review.retrievability !== undefined && review.retrievability < 0.75;
		if (
			review.routing === "teaching" ||
			review.state === "relearning" ||
			review.state === "learning" ||
			review.reps === 0 ||
			isDue ||
			weakRetrievability
		) {
			return "due_or_weak";
		}
		return "verified";
	}

	return "verified";
}

function buildFallbackGapFromObjective(
	objective: string,
	title?: string,
): MissionFrontierItem[] {
	const rawText = (objective.trim() || title?.trim() || "").trim();
	if (!rawText) return [];
	const segments = rawText
		.split(/[；;。\n]+/)
		.map((s) => s.trim())
		.filter((s) => s.length >= 4)
		.slice(0, 3);
	const clauses = segments.length > 0 ? segments : [rawText];
	return clauses.map((clause, index) => {
		const shortTitle = clause.length <= 28 ? clause : `${clause.slice(0, 27)}…`;
		return {
			id: `frontier_gap_${index + 1}`,
			title: shortTitle,
			statement: clause,
			depth: index,
			dependsOn: index > 0 ? [`frontier_gap_${index}`] : [],
			readiness: "missing_gap" as const,
		};
	});
}

/**
 * Reverse Prerequisite Frontier Pruner:
 * Matches `objective` + `keywords` + `recallHits` against `GraphNode[]`, then walks
 * STRICTLY BACKWARD (`conclusion -> chain.premises`) to extract only the minimal
 * necessary prerequisite ancestor cone, filtering out unrelated branches and clusters.
 */
export function pruneMissionFrontier(input: PruneMissionFrontierInput): PruneMissionFrontierResult {
	const nowMs = input.nowMs ?? Date.now();
	const maxGoalSeeds = Math.max(1, input.maxGoalSeeds ?? 8);
	const propositions = input.nodes.filter((n) => !n.id.startsWith("arg_"));
	const nodeById = new Map(propositions.map((n) => [n.id, n]));
	const totalGraphNodeCount = propositions.length;

	const epistemicMap = normalizeMissionEpistemicStates(input.epistemicStates);
	const reviewById =
		input.reviewItems !== undefined
			? new Map(input.reviewItems.map((item) => [item.id, item]))
			: null;

	const queryTokens = extractGoalTokens(input.objective, input.title, input.keywords);
	const uniqueQueryTokens = [...new Set(queryTokens)];
	const explicitKeywords = (input.keywords ?? [])
		.map((k) => k.trim().toLowerCase())
		.filter((k) => k.length > 0);
	const selectedSourceSet = new Set(input.sourceIds ?? []);

	// Compute IDF across graph propositions so rare domain terms outweigh generic words.
	const docFreq = new Map<string, number>();
	const nodeTokenSets = new Map<string, Set<string>>();
	for (const node of propositions) {
		const tokSet = new Set(tokenize(`${node.name} ${node.statement} ${node.aliases.join(" ")}`));
		nodeTokenSets.set(node.id, tokSet);
		for (const tok of tokSet) {
			docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
		}
	}

	const recallPropositionScore = new Map<string, number>();
	for (const hit of input.recallHits ?? []) {
		if (hit.kind === "proposition" && nodeById.has(hit.id)) {
			recallPropositionScore.set(hit.id, Math.max(recallPropositionScore.get(hit.id) ?? 0, hit.score));
		}
	}

	const scoredSeeds: Array<{ id: string; score: number; matchedQueryTokens: Set<string> }> = [];
	for (const node of propositions) {
		const tokSet = nodeTokenSets.get(node.id)!;
		let lexicalScore = 0;
		const matchedQueryTokens = new Set<string>();
		for (const qTok of uniqueQueryTokens) {
			if (tokSet.has(qTok)) {
				matchedQueryTokens.add(qTok);
				const df = docFreq.get(qTok) ?? 1;
				const idf = Math.log(1 + (totalGraphNodeCount + 1) / (df + 0.5));
				lexicalScore += idf;
			}
		}

		const loweredBlob = `${node.name}\n${node.statement}\n${node.aliases.join("\n")}`.toLowerCase();
		for (const kw of explicitKeywords) {
			if (loweredBlob.includes(kw)) {
				lexicalScore += 2.5;
				matchedQueryTokens.add(`kw:${kw}`);
			}
		}

		const recallBoost = recallPropositionScore.get(node.id) ?? 0;
		const sourceMatch =
			selectedSourceSet.size > 0 &&
			node.provenance.some((p) => selectedSourceSet.has(p.chatId));

		let totalScore = lexicalScore + recallBoost * 1.25;
		if (sourceMatch && totalScore > 0) {
			totalScore += 0.75;
		}
		if (matchedQueryTokens.size > 0 || recallBoost > 0) {
			scoredSeeds.push({ id: node.id, score: totalScore, matchedQueryTokens });
		}
	}

	scoredSeeds.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
	const topScore = scoredSeeds[0]?.score ?? 0;
	const candidateSeeds = scoredSeeds
		.filter((item) => item.score > 0 && item.score >= topScore * 0.45)
		.slice(0, maxGoalSeeds);

	// Build reverse index: conclusion -> valid chains whose premises all exist in propositions.
	const chainsByConclusion = new Map<string, GraphChain[]>();
	for (const chain of input.chains) {
		if (!nodeById.has(chain.conclusion)) continue;
		const validPremises = chain.premises.filter((p) => nodeById.has(p) && p !== chain.conclusion);
		if (validPremises.length === 0) continue;
		const list = chainsByConclusion.get(chain.conclusion) ?? [];
		list.push({ ...chain, premises: validPremises });
		chainsByConclusion.set(chain.conclusion, list);
	}

	// Minimal-sufficient seed filter: drop a lower-scoring downstream consequence if a higher-scoring
	// ancestor seed already covers 100% of its matched query tokens (prevents pulling post-goal extensions).
	const keptSeedItems: typeof candidateSeeds = [];
	for (const cand of candidateSeeds) {
		const incomingPremises = new Set<string>();
		const revQueue = [cand.id];
		for (let i = 0; i < revQueue.length; i++) {
			const cur = revQueue[i]!;
			for (const ch of chainsByConclusion.get(cur) ?? []) {
				for (const p of ch.premises) {
					if (!incomingPremises.has(p)) {
						incomingPremises.add(p);
						revQueue.push(p);
					}
				}
			}
		}
		const dominatedByAncestor = keptSeedItems.some((higher) => {
			if (!incomingPremises.has(higher.id)) return false;
			for (const tok of cand.matchedQueryTokens) {
				if (!higher.matchedQueryTokens.has(tok)) return false;
			}
			return cand.matchedQueryTokens.size > 0;
		});
		if (!dominatedByAncestor) {
			keptSeedItems.push(cand);
		}
	}

	let matchedGoalNodeIds = keptSeedItems.map((item) => item.id);

	// Fallback if explicit sourceIds were chosen by the user and lexical overlap was zero.
	if (matchedGoalNodeIds.length === 0 && selectedSourceSet.size > 0) {
		matchedGoalNodeIds = propositions
			.filter((n) => n.provenance.some((p) => selectedSourceSet.has(p.chatId)))
			.slice(0, maxGoalSeeds)
			.map((n) => n.id);
	}

	// Walk strictly backward from goal seed conclusions to collect minimal ancestor cone.
	const coneIds = new Set<string>(matchedGoalNodeIds);
	const queue = [...matchedGoalNodeIds];
	for (let cursor = 0; cursor < queue.length; cursor++) {
		const currentId = queue[cursor]!;
		const incomingChains = chainsByConclusion.get(currentId) ?? [];
		for (const chain of incomingChains) {
			for (const premiseId of chain.premises) {
				if (!coneIds.has(premiseId)) {
					coneIds.add(premiseId);
					queue.push(premiseId);
				}
			}
		}
	}

	const prunedOutCount = Math.max(0, totalGraphNodeCount - coneIds.size);

	// Compute cycle-safe direct dependencies (`dependsOn`) and prerequisite depth within the cone.
	const dependsOnMap = new Map<string, string[]>();
	for (const id of coneIds) {
		const incoming = chainsByConclusion.get(id) ?? [];
		const deps = [...new Set(incoming.flatMap((c) => c.premises).filter((p) => coneIds.has(p) && p !== id))].sort();
		dependsOnMap.set(id, deps);
	}

	const depthMemo = new Map<string, number>();
	const visiting = new Set<string>();
	function computeDepth(id: string): number {
		const cached = depthMemo.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) return 0; // Guard malformed cyclic chains
		visiting.add(id);
		const deps = dependsOnMap.get(id) ?? [];
		let maxParent = -1;
		for (const depId of deps) {
			maxParent = Math.max(maxParent, computeDepth(depId));
		}
		visiting.delete(id);
		const d = maxParent + 1;
		depthMemo.set(id, d);
		return d;
	}

	const READINESS_ORDER: Record<MissionFrontierReadiness, number> = {
		verified: 0,
		due_or_weak: 1,
		unverified_source: 2,
		missing_gap: 3,
	};

	const frontier: MissionFrontierItem[] = [...coneIds].map((id) => {
		const node = nodeById.get(id)!;
		const depth = computeDepth(id);
		const dependsOn = (dependsOnMap.get(id) ?? []).filter((depId) => {
			// Drop back-edges if a malformed cycle existed so UI route rendering stays DAG-clean.
			return (depthMemo.get(depId) ?? 0) <= depth;
		});
		const readiness = computeNodeReadiness(node, reviewById, epistemicMap, nowMs);
		const sourceRef = resolveNodeSourceRef(node, input.fileSources, input.recallHits);
		return {
			id: node.id,
			nodeId: node.id,
			title: node.name,
			statement: node.statement,
			depth,
			dependsOn,
			readiness,
			...(sourceRef ? { sourceRef } : {}),
		};
	});

	frontier.sort(
		(a, b) =>
			a.depth - b.depth ||
			READINESS_ORDER[a.readiness] - READINESS_ORDER[b.readiness] ||
			a.id.localeCompare(b.id),
	);

	// Append any unmatched high-signal external source passages from recallHits as unverified_source checkpoints.
	const coveredSourceKeys = new Set(
		frontier
			.map((f) => (f.sourceRef?.filePath ? `${f.sourceRef.filePath}#${f.sourceRef.page ?? 0}` : ""))
			.filter(Boolean),
	);
	let sourceIdx = 0;
	for (const hit of input.recallHits ?? []) {
		if (hit.kind !== "source" || !hit.location || !("filePath" in hit.location)) continue;
		const key = `${hit.location.filePath}#${hit.location.page ?? 0}`;
		if (coveredSourceKeys.has(key)) continue;
		// Check if already covered lexically by an existing frontier node
		const hitTokens = tokenize(`${hit.title} ${hit.snippet}`);
		const alreadyCovered = frontier.some((item) => {
			const fTokens = new Set(tokenize(`${item.title} ${item.statement}`));
			const overlap = hitTokens.filter((t) => fTokens.has(t)).length;
			return hitTokens.length > 0 && overlap / hitTokens.length >= 0.6;
		});
		if (alreadyCovered) continue;
		coveredSourceKeys.add(key);
		sourceIdx++;
		const baseLabel = sourceFileLabel(hit.location.filePath);
		frontier.push({
			id: `frontier_src_${sourceIdx}`,
			title: hit.title || baseLabel,
			statement: hit.snippet.trim() || hit.title,
			depth: 0,
			dependsOn: [],
			readiness: "unverified_source",
			sourceRef: {
				filePath: hit.location.filePath,
				...(hit.location.page !== undefined ? { page: hit.location.page } : {}),
				label: hit.location.page !== undefined ? `${baseLabel} · p.${hit.location.page}` : baseLabel,
			},
		});
		if (sourceIdx >= 2) break;
	}

	// Append synthesized missing-gap items if supplied, or deterministic objective gaps when frontier is empty.
	const maxExistingDepth = frontier.reduce((m, item) => Math.max(m, item.depth), 0);
	if (input.synthesizedGaps && input.synthesizedGaps.length > 0) {
		const existingIds = new Set(frontier.map((f) => f.id));
		input.synthesizedGaps.forEach((gap, index) => {
			const gapId = gap.id && !existingIds.has(gap.id) ? gap.id : `frontier_gap_${index + 1}`;
			existingIds.add(gapId);
			const validDeps = (gap.dependsOn ?? []).filter((d) => existingIds.has(d) && d !== gapId);
			frontier.push({
				id: gapId,
				title: gap.title.trim() || `Gap ${index + 1}`,
				statement: gap.statement.trim() || gap.title.trim(),
				depth: validDeps.length > 0 ? maxExistingDepth + 1 : maxExistingDepth,
				dependsOn: validDeps,
				readiness: "missing_gap",
				...(gap.sourceRef ? { sourceRef: gap.sourceRef } : {}),
			});
		});
	} else if (frontier.length === 0) {
		frontier.push(...buildFallbackGapFromObjective(input.objective, input.title));
	}

	return {
		frontier,
		prunedOutCount,
		matchedGoalNodeIds,
		totalGraphNodeCount,
	};
}

// ─── Live Claim-to-Graph Grounding Analyzer ──────────────────────────────────

export type GroundingClaimStatus = "verified" | "unverified" | "disputed" | "unanchored";

export interface GroundedAnchorResolution {
	anchorId: string;
	nodeId?: string;
	frontierId?: string;
	title: string;
	statement: string;
	status: "verified" | "unverified" | "disputed";
	reason: string;
	sourceRef?: MissionSourceRef;
}

export interface GroundedClaim {
	id: string;
	index: number;
	text: string;
	lineStart: number;
	lineEnd: number;
	anchorIds: string[];
	anchors: GroundedAnchorResolution[];
	status: GroundingClaimStatus;
	warning?: string;
}

export interface DeliverableGroundingSummary {
	verifiedClaims: number;
	unverifiedClaims: number;
	disputedClaims: number;
	unanchoredClaims: number;
	totalClaims: number;
	frontierClearedCount: number;
	frontierTotalCount: number;
}

export interface DeliverableGroundingReport extends DeliverableGroundingSummary {
	claims: GroundedClaim[];
	summary: DeliverableGroundingSummary;
	referencedAnchors: GroundedAnchorResolution[];
}

const ANCHOR_PATTERN = /\[#([A-Za-z0-9_.:-]+)\]/g;
const HEADING_LINE = /^\s*#{1,6}\s+/;
const HORIZONTAL_RULE_LINE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const CODE_FENCE_LINE = /^\s*(?:```|~~~)/;
const TABLE_RULE_LINE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
const LIST_ITEM_START = /^\s*(?:[-*+]|\d+[.)])\s+/;
const PLACEHOLDER_ONLY = /^\s*(?:_[^_]+_|\*[^*]+\*|\[(?:todo|tbd|待补充|待填写)[^\]]*\]|（待[^）]*）|\(tbd\))\s*$/i;
const CJK_CHAR_GLOBAL = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export function extractInlineAnchorIds(text: string): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(ANCHOR_PATTERN)) {
		const id = match[1]?.trim();
		if (id && !seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	}
	return ids;
}

interface ParsedDraftBlock {
	text: string;
	lineStart: number;
	lineEnd: number;
	isHeading: boolean;
}

function parseDraftBlocks(draftMarkdown: string): ParsedDraftBlock[] {
	const lines = draftMarkdown.replace(/\r\n/g, "\n").split("\n");
	const blocks: ParsedDraftBlock[] = [];
	let inCodeFence = false;
	let paragraphLines: string[] = [];
	let paragraphStart = 1;

	function flushParagraph(endLine: number) {
		if (paragraphLines.length === 0) return;
		const text = paragraphLines.join(" ").trim();
		if (text.length > 0) {
			blocks.push({
				text,
				lineStart: paragraphStart,
				lineEnd: endLine,
				isHeading: false,
			});
		}
		paragraphLines = [];
	}

	for (let idx = 0; idx < lines.length; idx++) {
		const lineNumber = idx + 1;
		const rawLine = lines[idx]!;
		const trimmed = rawLine.trim();

		if (CODE_FENCE_LINE.test(rawLine)) {
			flushParagraph(lineNumber - 1);
			inCodeFence = !inCodeFence;
			continue;
		}
		if (inCodeFence) continue;

		if (
			trimmed.length === 0 ||
			HORIZONTAL_RULE_LINE.test(rawLine) ||
			TABLE_RULE_LINE.test(rawLine) ||
			trimmed.startsWith("<!--")
		) {
			flushParagraph(lineNumber - 1);
			continue;
		}

		if (HEADING_LINE.test(rawLine)) {
			flushParagraph(lineNumber - 1);
			const headingText = rawLine.replace(HEADING_LINE, "").trim();
			if (ANCHOR_PATTERN.test(headingText)) {
				ANCHOR_PATTERN.lastIndex = 0;
				blocks.push({
					text: headingText,
					lineStart: lineNumber,
					lineEnd: lineNumber,
					isHeading: true,
				});
			}
			ANCHOR_PATTERN.lastIndex = 0;
			continue;
		}

		if (LIST_ITEM_START.test(rawLine)) {
			flushParagraph(lineNumber - 1);
			const itemText = rawLine.replace(LIST_ITEM_START, "").trim();
			if (itemText.length > 0) {
				blocks.push({
					text: itemText,
					lineStart: lineNumber,
					lineEnd: lineNumber,
					isHeading: false,
				});
			}
			continue;
		}

		if (paragraphLines.length === 0) {
			paragraphStart = lineNumber;
		}
		paragraphLines.push(trimmed.replace(/^>\s*/, ""));
	}

	flushParagraph(lines.length);
	return blocks;
}

function isSubstantiveUnanchoredAssertion(text: string): boolean {
	const cleaned = text.replace(/`[^`]*`/g, "").trim();
	if (cleaned.length === 0) return false;
	if (PLACEHOLDER_ONLY.test(cleaned)) return false;
	// Pure questions are prompts/open inquiries, not factual assertions.
	if ((cleaned.endsWith("?") || cleaned.endsWith("？")) && !/[。.!！;；]/.test(cleaned.slice(0, -1))) {
		return false;
	}
	// Short section labels ending with a colon (e.g. "实验条件：" or "Parameters:")
	if ((cleaned.endsWith(":") || cleaned.endsWith("：")) && cleaned.length < 40) {
		return false;
	}
	// Markdown table row without assertive prose
	if (cleaned.startsWith("|") && cleaned.endsWith("|") && cleaned.length < 36) {
		return false;
	}

	const cjkCount = (cleaned.match(CJK_CHAR_GLOBAL) ?? []).length;
	if (cjkCount >= 6) return true;
	const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
	return cleaned.length >= 16 && wordCount >= 3;
}

function resolveAnchor(
	anchorId: string,
	frontierById: ReadonlyMap<string, MissionFrontierItem>,
	frontierByNodeId: ReadonlyMap<string, MissionFrontierItem>,
	graphById: ReadonlyMap<string, GraphNode>,
	epistemicMap: ReadonlyMap<string, NormalizedEpistemicState>,
): GroundedAnchorResolution {
	const frontierItem = frontierById.get(anchorId) ?? frontierByNodeId.get(anchorId);
	const nodeId = frontierItem?.nodeId ?? (graphById.has(anchorId) ? anchorId : undefined);
	const graphNode = nodeId ? graphById.get(nodeId) : graphById.get(anchorId);
	const epistemic =
		epistemicMap.get(anchorId) ??
		(nodeId ? epistemicMap.get(nodeId) : undefined) ??
		(frontierItem ? epistemicMap.get(frontierItem.id) : undefined);

	const title = frontierItem?.title ?? graphNode?.name ?? anchorId;
	const statement = frontierItem?.statement ?? graphNode?.statement ?? "";
	const sourceRef = frontierItem?.sourceRef;

	if (epistemic?.status === "disputed") {
		return {
			anchorId,
			...(nodeId ? { nodeId } : {}),
			...(frontierItem ? { frontierId: frontierItem.id } : {}),
			title,
			statement,
			status: "disputed",
			reason: epistemic.note ?? "Proposition has an active contradiction or disputed verdict.",
			...(sourceRef ? { sourceRef } : {}),
		};
	}

	if (!frontierItem && !graphNode && !epistemic) {
		return {
			anchorId,
			title: anchorId,
			statement: "",
			status: "unverified",
			reason: "Unresolved anchor: no matching proposition or frontier item found.",
		};
	}

	if (epistemic) {
		if (epistemic.status === "verified" && epistemic.stable) {
			return {
				anchorId,
				...(nodeId ? { nodeId } : {}),
				...(frontierItem ? { frontierId: frontierItem.id } : {}),
				title,
				statement,
				status: "verified",
				reason: epistemic.note ?? "Lesson-verified and stable in spaced review.",
				...(sourceRef ? { sourceRef } : {}),
			};
		}
		return {
			anchorId,
			...(nodeId ? { nodeId } : {}),
			...(frontierItem ? { frontierId: frontierItem.id } : {}),
			title,
			statement,
			status: "unverified",
			reason:
				epistemic.note ??
				"Proposition comes from an unverified external source or is not yet stable in FSRS.",
			...(sourceRef ? { sourceRef } : {}),
		};
	}

	if (frontierItem) {
		if (frontierItem.readiness === "verified") {
			return {
				anchorId,
				...(nodeId ? { nodeId } : {}),
				frontierId: frontierItem.id,
				title,
				statement,
				status: "verified",
				reason: "Verified prerequisite checkpoint.",
				...(sourceRef ? { sourceRef } : {}),
			};
		}
		const reasonByReadiness: Record<Exclude<MissionFrontierReadiness, "verified">, string> = {
			unverified_source: "Backed only by an [unverified source] external document.",
			due_or_weak: "Prerequisite is due or unstable in spaced review.",
			missing_gap: "Prerequisite gap has not been taught or verified yet.",
		};
		return {
			anchorId,
			...(nodeId ? { nodeId } : {}),
			frontierId: frontierItem.id,
			title,
			statement,
			status: "unverified",
			reason: reasonByReadiness[frontierItem.readiness],
			...(sourceRef ? { sourceRef } : {}),
		};
	}

	// Graph node without frontier wrapper or explicit epistemic override
	if (graphNode && !isExternalOnlyGraphNode(graphNode)) {
		return {
			anchorId,
			nodeId: graphNode.id,
			title,
			statement,
			status: "verified",
			reason: "Taught proposition in the knowledge graph.",
		};
	}

	return {
		anchorId,
		...(graphNode ? { nodeId: graphNode.id } : {}),
		title,
		statement,
		status: "unverified",
		reason: "Backed only by an [unverified source] external notes import.",
	};
}

export function effectiveFrontierReadiness(
	item: MissionFrontierItem,
	epistemicStates?: MissionEpistemicInput,
): MissionFrontierReadiness | "disputed" {
	const map = normalizeMissionEpistemicStates(epistemicStates);
	const ep = map.get(item.id) ?? (item.nodeId ? map.get(item.nodeId) : undefined);
	if (ep?.status === "disputed") return "disputed";
	if (ep?.status === "verified" && ep.stable) return "verified";
	if (ep?.status === "unverified" && item.readiness === "verified") return "due_or_weak";
	return item.readiness;
}

/**
 * Live Claim-to-Graph Grounding Analyzer:
 * Parses paragraphs & bullet assertions in `draftMarkdown`, resolves inline `[#id]`
 * proposition/frontier anchors, flags unanchored factual assertions, and computes
 * honest summary counts.
 */
export function analyzeDeliverableGrounding(
	draftMarkdown: string,
	frontier: readonly MissionFrontierItem[],
	graphNodes: readonly GraphNode[] = [],
	epistemicStates?: MissionEpistemicInput,
): DeliverableGroundingReport {
	const epistemicMap = normalizeMissionEpistemicStates(epistemicStates);
	const frontierById = new Map<string, MissionFrontierItem>();
	const frontierByNodeId = new Map<string, MissionFrontierItem>();
	for (const item of frontier) {
		frontierById.set(item.id, item);
		if (item.nodeId) frontierByNodeId.set(item.nodeId, item);
	}
	const graphById = new Map(
		graphNodes.filter((n) => !n.id.startsWith("arg_")).map((n) => [n.id, n]),
	);

	const blocks = parseDraftBlocks(draftMarkdown);
	const claims: GroundedClaim[] = [];
	const referencedAnchorMap = new Map<string, GroundedAnchorResolution>();

	let verifiedClaims = 0;
	let unverifiedClaims = 0;
	let disputedClaims = 0;
	let unanchoredClaims = 0;

	for (const block of blocks) {
		const anchorIds = extractInlineAnchorIds(block.text);
		if (anchorIds.length > 0) {
			const anchors = anchorIds.map((id) => {
				const resolved = resolveAnchor(id, frontierById, frontierByNodeId, graphById, epistemicMap);
				if (!referencedAnchorMap.has(id)) {
					referencedAnchorMap.set(id, resolved);
				}
				return resolved;
			});

			let status: GroundingClaimStatus = "verified";
			let warning: string | undefined;
			if (anchors.some((a) => a.status === "disputed")) {
				status = "disputed";
				warning = anchors.find((a) => a.status === "disputed")?.reason;
				disputedClaims++;
			} else if (anchors.some((a) => a.status === "unverified")) {
				status = "unverified";
				warning = anchors.find((a) => a.status === "unverified")?.reason;
				unverifiedClaims++;
			} else {
				verifiedClaims++;
			}

			claims.push({
				id: `claim_${claims.length + 1}`,
				index: claims.length + 1,
				text: block.text,
				lineStart: block.lineStart,
				lineEnd: block.lineEnd,
				anchorIds,
				anchors,
				status,
				...(warning ? { warning } : {}),
			});
			continue;
		}

		if (!block.isHeading && isSubstantiveUnanchoredAssertion(block.text)) {
			unanchoredClaims++;
			claims.push({
				id: `claim_${claims.length + 1}`,
				index: claims.length + 1,
				text: block.text,
				lineStart: block.lineStart,
				lineEnd: block.lineEnd,
				anchorIds: [],
				anchors: [],
				status: "unanchored",
				warning: "Substantive assertion has no [#id] proposition backing.",
			});
		}
	}

	const frontierTotalCount = frontier.length;
	const frontierClearedCount = frontier.filter(
		(item) => effectiveFrontierReadiness(item, epistemicStates) === "verified",
	).length;

	const summary: DeliverableGroundingSummary = {
		verifiedClaims,
		unverifiedClaims,
		disputedClaims,
		unanchoredClaims,
		totalClaims: claims.length,
		frontierClearedCount,
		frontierTotalCount,
	};

	return {
		claims,
		summary,
		referencedAnchors: [...referencedAnchorMap.values()],
		...summary,
	};
}

// ─── Deliverable Draft Starter & Grounded Markdown Exporter ──────────────────

export function buildInitialDeliverableDraft(input: {
	title: string;
	objective: string;
	deliverableType: MissionDeliverableType;
	frontier: readonly MissionFrontierItem[];
	locale?: "en" | "zh-CN";
}): string {
	const isZh = (input.locale ?? "zh-CN") === "zh-CN";
	const heading = input.title.trim() || (isZh ? "未命名交付文稿" : "Untitled Deliverable");
	const first = input.frontier[0];
	const second = input.frontier[1];

	const sectionHeaders: Record<MissionDeliverableType, [string, string, string]> = isZh
		? {
				experiment_plan: ["1. 机理前提与关键边界", "2. 实验设计与变量控制", "3. 风险预案与验证判据"],
				technical_memo: ["1. 核心结论与决策依据", "2. 机理推导与约束条件", "3. 落地建议与待核验项"],
				literature_review: ["1. 共识机理与已核验命题", "2. 外部文献分歧与待核验边界", "3. 研究空白与下一步方案"],
				troubleshooting: ["1. 故障现象与根因假设链", "2. 逐项排查判据与对照实验", "3. 根治措施与防复发规范"],
		  }
		: {
				experiment_plan: ["1. Verified Principles & Constraints", "2. Experimental Matrix & Controls", "3. Risk Mitigation & Acceptance Criteria"],
				technical_memo: ["1. Executive Decision & Grounding", "2. Mechanism & Boundary Conditions", "3. Action Items & Open Verifications"],
				literature_review: ["1. Established Propositions", "2. Unverified Claims & Contradictions", "3. Synthesis & Open Questions"],
				troubleshooting: ["1. Symptom & Root-Cause Chain", "2. Diagnostic Checks & Isolations", "3. Corrective Action & Safeguards"],
		  };

	const [s1, s2, s3] = sectionHeaders[input.deliverableType];
	const lines: string[] = [
		`# ${heading}`,
		"",
		`> ${isZh ? "交付目标" : "Mission Objective"}: ${input.objective.trim()}`,
		"",
		`## ${s1}`,
	];

	if (first) {
		lines.push(`- ${first.statement} [#${first.id}]`);
	} else {
		lines.push(
			isZh
				? "- 在此撰写核心机理前提，并点击左侧检查点插入 [#id] 溯源锚点。"
				: "- State the foundational premise here and attach a [#id] citation from the left frontier.",
		);
	}

	if (second) {
		lines.push(`- ${second.statement} [#${second.id}]`);
	}

	lines.push("", `## ${s2}`, "", `## ${s3}`, "");
	return lines.join("\n");
}

export interface ExportGroundedDeliverableOptions {
	locale?: "en" | "zh-CN";
	title?: string;
	objective?: string;
	deliverableType?: MissionDeliverableType;
	graphNodes?: readonly GraphNode[];
	epistemicStates?: MissionEpistemicInput;
}

function escapeMarkdownTableCell(value: string): string {
	return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export function exportGroundedDeliverableMarkdown(
	mission: MissionRecord,
	options?: ExportGroundedDeliverableOptions,
): string;
export function exportGroundedDeliverableMarkdown(
	draftMarkdown: string,
	frontier: readonly MissionFrontierItem[],
	options?: ExportGroundedDeliverableOptions,
): string;
export function exportGroundedDeliverableMarkdown(
	missionOrDraft: MissionRecord | string,
	frontierOrOptions?: readonly MissionFrontierItem[] | ExportGroundedDeliverableOptions,
	maybeOptions?: ExportGroundedDeliverableOptions,
): string {
	const isRecordInput = typeof missionOrDraft !== "string";
	const draftMarkdown = isRecordInput ? missionOrDraft.draftMarkdown : missionOrDraft;
	const frontier: readonly MissionFrontierItem[] = isRecordInput
		? missionOrDraft.frontier
		: ((frontierOrOptions as readonly MissionFrontierItem[] | undefined) ?? []);
	const options: ExportGroundedDeliverableOptions = isRecordInput
		? ((frontierOrOptions as ExportGroundedDeliverableOptions | undefined) ?? {})
		: (maybeOptions ?? {});

	const locale = options.locale ?? "en";
	const isZh = locale === "zh-CN";
	const report = analyzeDeliverableGrounding(
		draftMarkdown,
		frontier,
		options.graphNodes ?? [],
		options.epistemicStates,
	);

	const body = draftMarkdown.trimEnd();
	const lines: string[] = [body, "", "---", ""];

	lines.push(
		isZh
			? "## 溯源与核验附录 (Provenance & Verification Appendix)"
			: "## Provenance & Verification Appendix",
		"",
	);

	lines.push(
		isZh
			? `- **核验统计**：已核验论断 ${report.verifiedClaims} 条 · 待核验外部资料支撑 ${report.unverifiedClaims} 条 · 存在冲突 ${report.disputedClaims} 条 · 未锚定论断 ${report.unanchoredClaims} 条 · 必懂前沿就绪 ${report.frontierClearedCount}/${report.frontierTotalCount}`
			: `- **Grounding Audit**: ${report.verifiedClaims} verified · ${report.unverifiedClaims} unverified source · ${report.disputedClaims} disputed · ${report.unanchoredClaims} unanchored · Frontier cleared ${report.frontierClearedCount}/${report.frontierTotalCount}`,
		"",
	);

	// Collect all referenced anchors first, plus any unreferenced frontier items so provenance is complete.
	const rows: GroundedAnchorResolution[] = [...report.referencedAnchors];
	const seenIds = new Set(rows.flatMap((r) => [r.anchorId, ...(r.frontierId ? [r.frontierId] : []), ...(r.nodeId ? [r.nodeId] : [])]));
	for (const item of frontier) {
		if (seenIds.has(item.id) || (item.nodeId && seenIds.has(item.nodeId))) continue;
		const eff = effectiveFrontierReadiness(item, options.epistemicStates);
		rows.push({
			anchorId: item.id,
			...(item.nodeId ? { nodeId: item.nodeId } : {}),
			frontierId: item.id,
			title: item.title,
			statement: item.statement,
			status: eff === "disputed" ? "disputed" : eff === "verified" ? "verified" : "unverified",
			reason:
				eff === "verified"
					? (isZh ? "已稳固前置命题" : "Verified frontier prerequisite")
					: eff === "disputed"
						? (isZh ? "存在逻辑冲突待裁决" : "Active contradiction / disputed")
						: item.readiness === "unverified_source"
							? (isZh ? "外部资料·待核验" : "External source [unverified source]")
							: item.readiness === "due_or_weak"
								? (isZh ? "复习到期或记忆薄弱" : "Due or unstable in FSRS")
								: (isZh ? "待攻克知识缺口" : "Missing prerequisite gap"),
			...(item.sourceRef ? { sourceRef: item.sourceRef } : {}),
		});
	}

	if (rows.length > 0) {
		lines.push(
			isZh
				? "| # | 锚点 ID | 命题与陈述 | 核验状态 | 来源与说明 |"
				: "| # | Anchor | Proposition | Status | Provenance & Notes |",
			"| --- | --- | --- | --- | --- |",
		);

		rows.forEach((row, index) => {
			const statusLabel =
				row.status === "verified"
					? (isZh ? "已核验 (Verified)" : "Verified")
					: row.status === "disputed"
						? (isZh ? "存在冲突 (Disputed)" : "Disputed")
						: (isZh ? "待核验 (Unverified)" : "Unverified [unverified source]");
			const sourceParts = [
				row.sourceRef?.label,
				row.nodeId && row.nodeId !== row.anchorId ? `Node ${row.nodeId}` : undefined,
				row.reason,
			].filter(Boolean);
			const statementCell = row.statement
				? `**${escapeMarkdownTableCell(row.title)}** — ${escapeMarkdownTableCell(row.statement)}`
				: escapeMarkdownTableCell(row.title);
			lines.push(
				`| ${index + 1} | \`[#${escapeMarkdownTableCell(row.anchorId)}]\` | ${statementCell} | ${statusLabel} | ${escapeMarkdownTableCell(sourceParts.join(" · "))} |`,
			);
		});
		lines.push("");
	}

	const unanchoredList = report.claims.filter((c) => c.status === "unanchored");
	if (unanchoredList.length > 0) {
		lines.push(
			isZh
				? "### 未锚定论断提醒 (Unanchored Assertions)"
				: "### Unanchored Assertions Requiring Evidence",
			"",
		);
		for (const item of unanchoredList) {
			lines.push(`- (L${item.lineStart}) ${item.text}`);
		}
		lines.push("");
	}

	return lines.join("\n");
}
