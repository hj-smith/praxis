/**
 * Leap #2 — Adversarial Socratic Epistemic Arena (`苏格拉底交叉质证庭`)
 *
 * Pure browser-safe core module:
 * - Models 3-party cross-examination over a contested claim, `[unverified source]`
 *   document passage, or pair of propositions:
 *     1. Advocate (`立论方 · 原材料辩护人`)
 *     2. Critic (`质证方 · 审稿人`) — challenges hidden boundary conditions,
 *        confounders, or conflicts with existing graph propositions
 *     3. Learner (`主审官 / 第三辩手`) — cross-examines, cites evidence slices,
 *        and authors a `ScopedEpistemicVerdict` (`附适用边界裁决`).
 */

import type { GraphChain, GraphNode } from "./contracts.ts";
import { detectFeynmanLocale, feynmanTokens } from "./feynman.ts";

export type ArenaLocale = "en" | "zh-CN";

export type ArenaRole = "advocate" | "critic" | "learner";

export type ArenaTarget = "advocate" | "critic" | "both";

export type EpistemicVerdictKind = "verified" | "conditional" | "refuted";

export interface ScopedEpistemicVerdict {
	verdict: EpistemicVerdictKind;
	refinedStatement: string;
	scopeConditions: string[];
	rejectedFallacies: string[];
	targetNodeId?: string;
}

export interface ArenaEvidenceSlice {
	id: string;
	title: string;
	snippet: string;
	sourceLabel: string;
	/** True when drawn from `[unverified source]` external notes/documents. */
	unverified: boolean;
	nodeId?: string;
}

export type ArenaConflictAxis =
	| "boundary_condition"
	| "confounder"
	| "graph_contradiction"
	| "unverified_premise";

export interface ArenaConflict {
	id: string;
	axis: ArenaConflictAxis;
	summary: string;
	candidateScopeCondition: string;
	candidateFallacy: string;
	conflictingNodeId?: string;
	conflictingStatement?: string;
}

export interface ArenaTurn {
	id: string;
	round: number;
	speaker: ArenaRole;
	target?: ArenaTarget;
	text: string;
	citedEvidenceIds: string[];
	via?: "speech" | "typed";
	exposedTension?: string;
	timestamp: string;
}

export interface ArenaSession {
	id: string;
	topicTitle: string;
	claim: string;
	locale: ArenaLocale;
	targetNodeId?: string;
	pairedNodeId?: string;
	sourceId?: string;
	isUnverifiedSource: boolean;
	advocateName: string;
	advocateVoiceHint: string;
	advocatePosition: string;
	criticName: string;
	criticVoiceHint: string;
	criticPosition: string;
	conflicts: ArenaConflict[];
	evidence: ArenaEvidenceSlice[];
	turns: ArenaTurn[];
	round: number;
	status: "active" | "adjudicated";
	verdict?: ScopedEpistemicVerdict;
	committedNodeId?: string;
	createdAt: string;
	updatedAt: string;
}

export type VerdictValidationResult =
	| { ok: true; value: ScopedEpistemicVerdict }
	| { ok: false; errors: string[] };

// ─── Conflict & Tension Analysis ─────────────────────────────────────────────

export interface DetectArenaConflictsParams {
	claim: string;
	targetNode?: GraphNode;
	pairedNode?: GraphNode;
	nodes?: readonly GraphNode[];
	chains?: readonly GraphChain[];
	isUnverifiedSource?: boolean;
	locale: ArenaLocale;
}

export function detectArenaConflicts(params: DetectArenaConflictsParams): ArenaConflict[] {
	const {
		claim,
		targetNode,
		pairedNode,
		nodes = [],
		chains = [],
		isUnverifiedSource = false,
		locale,
	} = params;
	const conflicts: ArenaConflict[] = [];
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	const byId = new Map(propositions.map((n) => [n.id, n]));

	// 1. Explicit paired proposition clash
	if (pairedNode && pairedNode.id !== targetNode?.id) {
		conflicts.push({
			id: `conf_pair_${pairedNode.id}`,
			axis: "graph_contradiction",
			conflictingNodeId: pairedNode.id,
			conflictingStatement: pairedNode.statement,
			summary:
				locale === "zh-CN"
					? `与图谱命题「${pairedNode.name}」存在张力：两者的适用区间尚未划清。`
					: `Tension with graph proposition "${pairedNode.name}": regime boundaries between the two claims are unspecified.`,
			candidateScopeCondition:
				locale === "zh-CN"
					? `仅在不触发「${pairedNode.name}」主导机制的参数区间内成立`
					: `Holds only outside the regime dominated by "${pairedNode.name}"`,
			candidateFallacy:
				locale === "zh-CN"
					? `把局部结论外推到「${pairedNode.name}」所支配的工况`
					: `Unbounded extrapolation into the regime governed by "${pairedNode.name}"`,
		});
	}

	// 2. Hidden co-premises in supporting chains of targetNode
	if (targetNode) {
		const supportingChains = chains.filter(
			(c) => c.conclusion === targetNode.id && c.premises.length >= 1,
		);
		for (const chain of supportingChains) {
			if (conflicts.length >= 3) break;
			const premiseNode = byId.get(chain.premises[chain.premises.length - 1]!);
			if (!premiseNode) continue;
			conflicts.push({
				id: `conf_premise_${premiseNode.id}`,
				axis: "boundary_condition",
				conflictingNodeId: premiseNode.id,
				conflictingStatement: premiseNode.statement,
				summary:
					locale === "zh-CN"
						? `隐含前提依赖：结论默认「${premiseNode.name}」恒成立，一旦该条件偏移结论即失效。`
						: `Hidden prerequisite dependency: assumes "${premiseNode.name}" always holds without stating its failure threshold.`,
				candidateScopeCondition:
					locale === "zh-CN"
						? `必须满足前置条件：${premiseNode.statement}`
						: `Requires prerequisite condition: ${premiseNode.statement}`,
				candidateFallacy:
					locale === "zh-CN"
						? `忽略前置条件「${premiseNode.name}」将有条件推论当作无条件定律`
						: `Treating a conditional entailment as universal while omitting "${premiseNode.name}"`,
			});
		}
	}

	// 3. Lexical neighborhood overlap in existing graph
	if (conflicts.length < 2 && propositions.length > 0) {
		const claimTokens = feynmanTokens(claim);
		let bestCandidate: GraphNode | undefined;
		let bestOverlap = 0;
		for (const cand of propositions) {
			if (cand.id === targetNode?.id || cand.id === pairedNode?.id) continue;
			const cTokens = feynmanTokens(`${cand.name} ${cand.statement}`);
			let overlap = 0;
			for (const tok of claimTokens) {
				if (cTokens.has(tok)) overlap++;
			}
			if (overlap > bestOverlap) {
				bestOverlap = overlap;
				bestCandidate = cand;
			}
		}
		if (bestCandidate && bestOverlap >= 2) {
			conflicts.push({
				id: `conf_graph_${bestCandidate.id}`,
				axis: "graph_contradiction",
				conflictingNodeId: bestCandidate.id,
				conflictingStatement: bestCandidate.statement,
				summary:
					locale === "zh-CN"
						? `邻近已核验命题「${bestCandidate.name}」对同一机制给出了更严格的约束。`
						: `Related proposition "${bestCandidate.name}" imposes stricter constraints on the same mechanism.`,
				candidateScopeCondition:
					locale === "zh-CN"
						? `需与「${bestCandidate.name}」的约束条件保持兼容`
						: `Must remain compatible with constraints of "${bestCandidate.name}"`,
				candidateFallacy:
					locale === "zh-CN"
						? `与既有命题「${bestCandidate.name}」的边界约束冲突`
						: `Overlooks boundary constraint established in "${bestCandidate.name}"`,
			});
		}
	}

	// 4. Unverified external source scrutiny (`[unverified source]`)
	if (isUnverifiedSource && conflicts.length < 3) {
		conflicts.push({
			id: "conf_unverified_source",
			axis: "unverified_premise",
			summary:
				locale === "zh-CN"
					? "外部资料·待核验（[unverified source]）：原文献可能隐去了实验温度、纯度、样本量或基线对照等混杂变量。"
					: "External [unverified source]: original text may omit experimental confounders, baseline controls, or parameter bounds.",
			candidateScopeCondition:
				locale === "zh-CN"
					? "仅在原资料所测定的特定实验参数与对照基线范围内成立"
					: "Valid strictly within the measured parameter window and controlled baseline of the source",
			candidateFallacy:
				locale === "zh-CN"
					? "未经混杂变量排查即轻信外部未核验资料的普适表述"
					: "Accepting an [unverified source] generalization at face value without controlling confounders",
		});
	}

	// 5. Methodological confounder / boundary condition fallback so every arena has sharp cross-examination hooks
	if (conflicts.length === 0) {
		conflicts.push(
			{
				id: "conf_boundary_default",
				axis: "boundary_condition",
				summary:
					locale === "zh-CN"
						? "未声明极值边界：当体系进入非线性饱和、相变锁死或极端尺度时，该命题是否仍然成立？"
						: "Unspecified regime boundary: does this claim survive non-linear saturation, phase lock, or extreme scale?",
				candidateScopeCondition:
					locale === "zh-CN"
						? "限定在线性响应且未发生相变或饱和的稳态区间"
						: "Restricted to the non-saturated, steady-state regime prior to phase transition",
				candidateFallacy:
					locale === "zh-CN"
						? "无边界线性外推谬误"
						: "Unbounded linear extrapolation across regime boundaries",
			},
			{
				id: "conf_confounder_default",
				axis: "confounder",
				summary:
					locale === "zh-CN"
						? "潜在混杂因子：观测到的相关性是否受未控制的第三变量（如速率竞争或环境耦合）驱动？"
						: "Potential confounder: could an uncontrolled competing rate or coupling variable drive the observed effect?",
				candidateScopeCondition:
					locale === "zh-CN"
						? "需控制竞争反应速率与外部耦合干扰恒定"
						: "Competing rate processes and external environmental coupling held constant",
				candidateFallacy:
					locale === "zh-CN"
						? "将受混杂变量驱动的表观相关直接等同于单一因果"
						: "Mistaking confounded correlation for single-variable causation",
			},
		);
	}

	return conflicts;
}

// ─── Session Creation & Deterministic Cross-Examination ──────────────────────

export interface CreateArenaSessionInit {
	id: string;
	claim?: string;
	topicTitle?: string;
	targetNodeId?: string;
	pairedNodeId?: string;
	sourceId?: string;
	isUnverifiedSource?: boolean;
	nodes?: readonly GraphNode[];
	chains?: readonly GraphChain[];
	evidence?: readonly ArenaEvidenceSlice[];
	locale?: ArenaLocale;
	advocateOpening?: string;
	criticOpening?: string;
	now?: string;
}

export function createArenaSession(init: CreateArenaSessionInit): ArenaSession {
	const propositions = (init.nodes ?? []).filter((n) => !n.id.startsWith("arg_"));
	const byId = new Map(propositions.map((n) => [n.id, n]));
	const targetNode = init.targetNodeId ? byId.get(init.targetNodeId) : undefined;
	const pairedNode = init.pairedNodeId ? byId.get(init.pairedNodeId) : undefined;

	const rawClaim =
		init.claim?.trim() ||
		(targetNode && pairedNode
			? `${targetNode.statement} vs. ${pairedNode.statement}`
			: targetNode?.statement) ||
		"Unscoped scientific claim";

	const locale = init.locale ?? detectFeynmanLocale(`${rawClaim} ${init.topicTitle ?? ""}`, "en");
	const now = init.now ?? new Date().toISOString();

	const inferredUnverified =
		init.isUnverifiedSource ??
		(Boolean(init.sourceId?.startsWith("src_")) ||
			Boolean(targetNode?.provenance.some((pt) => pt.chatId.startsWith("src_"))) ||
			(init.evidence ?? []).some((ev) => ev.unverified));

	const topicTitle =
		init.topicTitle?.trim() ||
		targetNode?.name ||
		(rawClaim.length > 42 ? `${rawClaim.slice(0, 42)}…` : rawClaim);

	const conflicts = detectArenaConflicts({
		claim: rawClaim,
		targetNode,
		pairedNode,
		nodes: propositions,
		chains: init.chains,
		isUnverifiedSource: inferredUnverified,
		locale,
	});

	const builtEvidence: ArenaEvidenceSlice[] = [...(init.evidence ?? [])];
	if (targetNode && !builtEvidence.some((e) => e.nodeId === targetNode.id)) {
		const fromSrc = targetNode.provenance.some((pt) => pt.chatId.startsWith("src_"));
		builtEvidence.unshift({
			id: `ev_node_${targetNode.id}`,
			title: targetNode.name,
			snippet: targetNode.statement,
			sourceLabel: fromSrc
				? locale === "zh-CN"
					? "外部资料·待核验 [unverified source]"
					: "Imported Notes [unverified source]"
				: locale === "zh-CN"
					? "知识图谱命题"
					: "Knowledge Graph Proposition",
			unverified: fromSrc,
			nodeId: targetNode.id,
		});
	}
	if (pairedNode && !builtEvidence.some((e) => e.nodeId === pairedNode.id)) {
		const fromSrc = pairedNode.provenance.some((pt) => pt.chatId.startsWith("src_"));
		builtEvidence.push({
			id: `ev_node_${pairedNode.id}`,
			title: pairedNode.name,
			snippet: pairedNode.statement,
			sourceLabel: fromSrc
				? locale === "zh-CN"
					? "外部资料·待核验 [unverified source]"
					: "Imported Notes [unverified source]"
				: locale === "zh-CN"
					? "对照图谱命题"
					: "Comparison Graph Proposition",
			unverified: fromSrc,
			nodeId: pairedNode.id,
		});
	}
	if (builtEvidence.length === 0) {
		builtEvidence.push({
			id: "ev_claim_primary",
			title: topicTitle,
			snippet: rawClaim,
			sourceLabel: inferredUnverified
				? locale === "zh-CN"
					? "待审外部材料 [unverified source]"
					: "Submitted Source [unverified source]"
				: locale === "zh-CN"
					? "待审核心命题"
					: "Contested Claim",
			unverified: inferredUnverified,
		});
	}

	const leadConflict = conflicts[0]!;
	const advocatePosition =
		locale === "zh-CN"
			? `主张核心机制成立：「${rawClaim}」抓住了主导因果链，只要主驱动力存在，该规律即具备解释与预测效力。`
			: `Defends the core mechanism: "${rawClaim}" captures the primary causal driver and holds predictive power across standard operating conditions.`;

	const criticPosition =
		locale === "zh-CN"
			? `质疑边界缺失与混杂风险：${leadConflict.summary} 若不写明适用边界条件，该结论在极值或竞争工况下会失效。`
			: `Challenges unstated boundaries and confounders: ${leadConflict.summary} Without explicit scope conditions, the claim breaks outside narrow assumptions.`;

	const defaultAdvocateOpening =
		locale === "zh-CN"
			? `作为立论辩护方，我认为「${rawClaim}」直接揭示了主导机理。证据切片「${builtEvidence[0]!.title}」已经给出了清晰正向支撑，不应因为极端边角情况就否定主规律。`
			: `As Advocate for the material, "${rawClaim}" states the governing mechanism directly. Evidence slice "${builtEvidence[0]!.title}" backs the primary causal pathway — edge anomalies do not invalidate the core law.`;

	const defaultCriticOpening =
		locale === "zh-CN"
			? `作为审稿质证方，我反对无条件采信！${inferredUnverified ? "该材料属于外部待核验来源（[unverified source]）。" : ""}${leadConflict.summary} 请主审官追问：如果边界条件改变或混杂变量介入，原结论还能全身而退吗？`
			: `As Critic, I object to adopting this claim unconditionally! ${inferredUnverified ? "Notice this rests on an [unverified source]. " : ""}${leadConflict.summary} Ask yourself: what happens the moment those hidden boundary conditions shift?`;

	return {
		id: init.id,
		topicTitle,
		claim: rawClaim,
		locale,
		...(init.targetNodeId ? { targetNodeId: init.targetNodeId } : {}),
		...(init.pairedNodeId ? { pairedNodeId: init.pairedNodeId } : {}),
		...(init.sourceId ? { sourceId: init.sourceId } : {}),
		isUnverifiedSource: inferredUnverified,
		advocateName: locale === "zh-CN" ? "立论方 · 辩护人" : "Advocate · Author Counsel",
		advocateVoiceHint: locale === "zh-CN" ? "zm_yunxi" : "am_adam",
		advocatePosition,
		criticName: locale === "zh-CN" ? "质证方 · 审稿人" : "Critic · Peer Reviewer",
		criticVoiceHint: locale === "zh-CN" ? "zf_xiaoxiao" : "bf_emma",
		criticPosition,
		conflicts,
		evidence: builtEvidence,
		turns: [
			{
				id: `${init.id}_r1_adv`,
				round: 1,
				speaker: "advocate",
				text: init.advocateOpening?.trim() || defaultAdvocateOpening,
				citedEvidenceIds: [builtEvidence[0]!.id],
				timestamp: now,
			},
			{
				id: `${init.id}_r1_crt`,
				round: 1,
				speaker: "critic",
				text: init.criticOpening?.trim() || defaultCriticOpening,
				citedEvidenceIds: builtEvidence.length > 1 ? [builtEvidence[1]!.id] : [builtEvidence[0]!.id],
				exposedTension: leadConflict.candidateScopeCondition,
				timestamp: now,
			},
		],
		round: 1,
		status: "active",
		createdAt: now,
		updatedAt: now,
	};
}

export function interrogateArenaDeterministic(
	session: ArenaSession,
	input: { question: string; target: ArenaTarget; citedEvidenceIds?: readonly string[] },
): {
	advocateReply?: string;
	criticReply?: string;
	exposedTension: string;
} {
	const q = input.question.trim();
	const cited = (input.citedEvidenceIds ?? [])
		.map((id) => session.evidence.find((e) => e.id === id))
		.filter((e): e is ArenaEvidenceSlice => Boolean(e));
	const citedLabel =
		cited.length > 0
			? cited.map((c) => `「${c.title}」`).join(session.locale === "zh-CN" ? "、" : ", ")
			: session.locale === "zh-CN"
				? `「${session.evidence[0]?.title ?? session.topicTitle}」`
				: `"${session.evidence[0]?.title ?? session.topicTitle}"`;

	const conflictIdx = (session.round - 1) % Math.max(1, session.conflicts.length);
	const conflict = session.conflicts[conflictIdx] ?? session.conflicts[0];
	const exposedTension =
		conflict?.candidateScopeCondition ??
		(session.locale === "zh-CN"
			? "需明确限定参数区间与排除混杂变量"
			: "Explicit parameter bounds and controlled confounders required");

	let advocateReply: string | undefined;
	let criticReply: string | undefined;

	if (input.target === "advocate" || input.target === "both") {
		advocateReply =
			session.locale === "zh-CN"
				? `回应主审官关于「${q}」的质询：结合证据 ${citedLabel}，只要体系处于常规稳态窗口内，主驱动项远大于次级扰动，因此原命题的主干因果依然成立；我们可以补充边界说明，但不必推翻核心机制。`
				: `Addressing your question ("${q}"): grounded in ${citedLabel}, within the standard operating window the primary driving term dominates secondary perturbations. Narrowing the scope preserves the core mechanism without discarding the proposition.`;
	}

	if (input.target === "critic" || input.target === "both") {
		const unverifiedWarn =
			cited.some((c) => c.unverified) || session.isUnverifiedSource
				? session.locale === "zh-CN"
					? "注意所引材料带有 [unverified source] 标记，不能用待核验断言自我证实！"
					: "Note that the cited passage carries an [unverified source] tag and cannot self-certify its own omitted controls! "
				: "";
		criticReply =
			session.locale === "zh-CN"
				? `针对「${q}」交叉质证：${unverifiedWarn}立论方承认了“常规稳态窗口”，这恰恰暴露了隐含前提——一旦偏离「${exposedTension}」，主导项就会被抵消甚至反转。建议主审官将其降级为附边界条件成立或直接驳回过度外推！`
				: `On "${q}": ${unverifiedWarn}notice how the Advocate had to retreat to a "standard window." The moment "${exposedTension}" is violated, the dominant term saturates or reverses. Your verdict must lock in explicit scope conditions rather than granting a blanket pass!`;
	}

	return {
		...(advocateReply ? { advocateReply } : {}),
		...(criticReply ? { criticReply } : {}),
		exposedTension,
	};
}

export interface ArenaInterrogationUpdate {
	question: string;
	target: ArenaTarget;
	citedEvidenceIds?: readonly string[];
	via?: "speech" | "typed";
	advocateReply?: string;
	criticReply?: string;
	exposedTension?: string;
	now?: string;
}

export function applyArenaInterrogation(
	session: ArenaSession,
	update: ArenaInterrogationUpdate,
): ArenaSession {
	const now = update.now ?? new Date().toISOString();
	const nextRound = session.round + 1;
	const citedIds = [...(update.citedEvidenceIds ?? [])];

	const addedTurns: ArenaTurn[] = [
		{
			id: `${session.id}_r${nextRound}_usr`,
			round: nextRound,
			speaker: "learner",
			target: update.target,
			text: update.question.trim(),
			citedEvidenceIds: citedIds,
			via: update.via ?? "typed",
			timestamp: now,
		},
	];

	if (update.advocateReply?.trim()) {
		addedTurns.push({
			id: `${session.id}_r${nextRound}_adv`,
			round: nextRound,
			speaker: "advocate",
			text: update.advocateReply.trim(),
			citedEvidenceIds: citedIds,
			timestamp: now,
		});
	}

	if (update.criticReply?.trim()) {
		addedTurns.push({
			id: `${session.id}_r${nextRound}_crt`,
			round: nextRound,
			speaker: "critic",
			text: update.criticReply.trim(),
			citedEvidenceIds: citedIds,
			exposedTension: update.exposedTension,
			timestamp: now,
		});
	}

	return {
		...session,
		round: nextRound,
		turns: [...session.turns, ...addedTurns],
		updatedAt: now,
	};
}

// ─── Scoped Epistemic Verdict Validation & Reduction ─────────────────────────

const VALID_VERDICTS: ReadonlySet<string> = new Set(["verified", "conditional", "refuted"]);

export function validateScopedVerdict(
	draft: Partial<ScopedEpistemicVerdict>,
	locale: ArenaLocale = "en",
): VerdictValidationResult {
	const errors: string[] = [];

	if (!draft.verdict || !VALID_VERDICTS.has(draft.verdict)) {
		errors.push(
			locale === "zh-CN"
				? "必须选择明确的裁决结论（已核验成立 / 附条件成立 / 证伪驳回）。"
				: 'Verdict must be one of "verified", "conditional", or "refuted".',
		);
	}

	const refinedStatement = (draft.refinedStatement ?? "").trim();
	if (refinedStatement.length < 4) {
		errors.push(
			locale === "zh-CN"
				? "请填写经质证修正后的精确命题表述（至少 4 个字符）。"
				: "Refined proposition statement must be at least 4 characters.",
		);
	}

	const scopeConditions = Array.from(
		new Set((draft.scopeConditions ?? []).map((s) => s.trim()).filter(Boolean)),
	);
	const rejectedFallacies = Array.from(
		new Set((draft.rejectedFallacies ?? []).map((s) => s.trim()).filter(Boolean)),
	);

	if (draft.verdict === "conditional" && scopeConditions.length === 0) {
		errors.push(
			locale === "zh-CN"
				? "签发「附条件成立」裁决时，必须至少列明 1 条明确的适用边界条件（Scope Conditions）。"
				: "A conditional verdict requires at least one explicit scope condition.",
		);
	}

	if (draft.verdict === "refuted" && rejectedFallacies.length === 0 && scopeConditions.length === 0) {
		errors.push(
			locale === "zh-CN"
				? "签发「证伪驳回」裁决时，请至少指明 1 条被驳回的隐含谬误或失效边界。"
				: "A refuted verdict must specify at least one rejected fallacy or violated boundary condition.",
		);
	}

	if (errors.length > 0) {
		return { ok: false, errors };
	}

	return {
		ok: true,
		value: {
			verdict: draft.verdict as EpistemicVerdictKind,
			refinedStatement,
			scopeConditions,
			rejectedFallacies,
			...(draft.targetNodeId?.trim() ? { targetNodeId: draft.targetNodeId.trim() } : {}),
		},
	};
}

export function formatScopedPropositionStatement(verdict: ScopedEpistemicVerdict, locale: ArenaLocale = "en"): string {
	const base = verdict.refinedStatement.trim();
	if (verdict.scopeConditions.length === 0) return base;
	const scopeJoined = verdict.scopeConditions.join(locale === "zh-CN" ? "；" : "; ");
	return locale === "zh-CN"
		? `${base}（适用边界：${scopeJoined}）`
		: `${base} [Scope: ${scopeJoined}]`;
}

export function applyArenaVerdict(
	session: ArenaSession,
	verdict: ScopedEpistemicVerdict,
	options: { committedNodeId?: string; now?: string } = {},
): ArenaSession {
	const checked = validateScopedVerdict(verdict, session.locale);
	if (!checked.ok) {
		throw new Error(checked.errors.join(" "));
	}
	const now = options.now ?? new Date().toISOString();
	return {
		...session,
		status: "adjudicated",
		verdict: checked.value,
		...(options.committedNodeId ? { committedNodeId: options.committedNodeId } : {}),
		updatedAt: now,
	};
}
