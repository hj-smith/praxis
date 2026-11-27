/**
 * Leap #1 — Feynman Reversal ("Teach the Flawed AI Apprentice" / 费曼反转·教学徒)
 *
 * Pure browser-safe core module:
 * - Extracts the prerequisite hypergraph (`premises -> arg_ -> conclusion`)
 *   feeding a target proposition (`buildFeynmanSubgraph`).
 * - Seeds an `ApprenticePersona` carrying 1–2 realistic misconceptions derived
 *   from past `ReviewEvent` misses / overconfident items on this subgraph or
 *   structural topology templates (dropped co-premise, reversed causality,
 *   linearized threshold).
 * - Evaluates explanations deterministically when offline and reduces each
 *   teaching turn (`applyFeynmanTurn`), illuminating covered prerequisites and
 *   surfacing Socratic Reductio ad Absurdum (`归谬反问`) fissures whenever a
 *   joint co-premise is omitted or the learner jumps circularly to the target.
 */

import type { GraphChain, GraphNode } from "./contracts.ts";
import type { ReviewEvent } from "./review.ts";

export type FeynmanLocale = "en" | "zh-CN";

export type FeynmanNodeStatus = "unlit" | "illuminated" | "fissure";

export type FeynmanNodeRole = "premise" | "intermediate" | "target";

export interface FeynmanNode {
	id: string;
	name: string;
	statement: string;
	aliases: string[];
	/** 0 at foundational leaf premises, increasing monotonically toward target. */
	depth: number;
	role: FeynmanNodeRole;
	status: FeynmanNodeStatus;
	/** Socratic reductio question attached when this co-premise was skipped. */
	fissureQuestion?: string;
	/** Implication chain id (`arg_...`) whose conclusion was claimed without this premise. */
	fissureChainId?: string;
}

export interface FeynmanChain {
	id: string;
	premises: string[];
	conclusion: string;
	illuminated: boolean;
	hasFissure: boolean;
}

export interface FeynmanSubgraph {
	targetNodeId: string;
	nodes: FeynmanNode[];
	chains: FeynmanChain[];
	requiredNodeIds: string[];
}

export type MisconceptionKind =
	| "past_overconfident_miss"
	| "past_structural_miss"
	| "dropped_copremise"
	| "reversed_causality"
	| "linearized_threshold";

export interface ApprenticeMisconception {
	id: string;
	kind: MisconceptionKind;
	anchorNodeId: string;
	chainId?: string;
	summary: string;
	flawedBelief: string;
	reductioTrigger: string;
	resolved: boolean;
}

export interface ApprenticePersona {
	name: string;
	roleLabel: string;
	voiceHint: string;
	activeDoubt: string;
	misconceptions: ApprenticeMisconception[];
}

export interface FeynmanFissure {
	nodeId: string;
	chainId: string;
	statedPremiseIds: string[];
	conclusionId: string;
	reductioQuestion: string;
	detectedAtTurn: number;
	resolved: boolean;
}

export interface FeynmanDialogueTurn {
	id: string;
	speaker: "apprentice" | "learner";
	text: string;
	via?: "speech" | "typed";
	timestamp: string;
	newlyIlluminatedIds?: string[];
	fissureNodeIds?: string[];
	isReductio?: boolean;
}

export interface FeynmanTurnEvaluation {
	/** Node IDs genuinely explained by the learner in this turn. */
	explainedNodeIds: string[];
	/** Optional explicit co-premise fissure IDs flagged by an evaluator. */
	skippedCoPremiseIds?: string[];
	/** True when the learner merely asserted the conclusion without upstream grounds. */
	circularJump?: boolean;
	/** Socratic reductio question when a fissure or jump occurred. */
	reductioQuestion?: string;
	/** In-character response from the AI Apprentice. */
	apprenticeReply: string;
	/** Updated summary of what the Apprentice is still confused about. */
	activeDoubt?: string;
}

export interface FeynmanSession {
	id: string;
	targetNodeId: string;
	topicTitle: string;
	locale: FeynmanLocale;
	subgraph: FeynmanSubgraph;
	persona: ApprenticePersona;
	turns: FeynmanDialogueTurn[];
	fissures: FeynmanFissure[];
	mastered: boolean;
	turnCount: number;
	createdAt: string;
	updatedAt: string;
}

// ─── Text & CJK/Latin Lexical Utilities ──────────────────────────────────────

const EN_STOPWORDS = new Set([
	"the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
	"have", "has", "had", "not", "but", "what", "when", "where", "which", "who",
	"will", "would", "can", "could", "should", "into", "than", "then", "them",
	"they", "their", "there", "here", "only", "also", "very", "just", "more",
	"most", "some", "such", "each", "every", "both", "does", "did", "done",
	"because", "therefore", "thus", "hence", "while", "about", "over", "under",
]);

const ZH_STOPCHARS = new Set([
	"的", "了", "在", "是", "我", "有", "和", "就", "不", "人", "都", "一",
	"一个", "上", "也", "很", "到", "说", "要", "去", "你", "会", "着", "没",
	"看", "好", "这", "那", "与", "及", "或", "把", "被", "让", "给", "但",
	"而", "且", "因", "为", "所以", "如果", "那么", "这个", "那个", "什么",
]);

export function detectFeynmanLocale(text: string, fallback: FeynmanLocale = "en"): FeynmanLocale {
	const cjkMatches = text.match(/[\u4e00-\u9fff]/g);
	if (cjkMatches && cjkMatches.length >= 2) return "zh-CN";
	return fallback;
}

function stemLatin(word: string): string {
	if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
	if (word.length > 5 && word.endsWith("tion")) return word.slice(0, -4);
	if (word.length > 5 && word.endsWith("ment")) return word.slice(0, -4);
	if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
	if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
	if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
	return word;
}

/** Extracts informative Latin stems + CJK characters & bigrams for deterministic coverage checks. */
export function feynmanTokens(text: string): Set<string> {
	const out = new Set<string>();
	const lower = text.toLowerCase();
	const latinWords = lower.match(/[a-z0-9_]+/g) ?? [];
	for (const raw of latinWords) {
		if (raw.length < 3 && !/\d/.test(raw)) continue;
		if (EN_STOPWORDS.has(raw)) continue;
		out.add(raw);
		out.add(stemLatin(raw));
	}
	const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
	for (const run of cjkRuns) {
		const clean = [...run].filter((ch) => !ZH_STOPCHARS.has(ch));
		for (const ch of clean) out.add(ch);
		for (let i = 0; i < run.length - 1; i++) {
			const bi = run.slice(i, i + 2);
			if (!ZH_STOPCHARS.has(bi)) out.add(bi);
		}
	}
	return out;
}

function nodeCoverageScore(node: Pick<FeynmanNode, "name" | "statement" | "aliases">, learnerTokens: ReadonlySet<string>, rawLower: string): number {
	const nameLower = node.name.trim().toLowerCase();
	if (nameLower.length >= 2 && rawLower.includes(nameLower)) {
		// Direct mention of the concept handle gives strong signal, verified against statement tokens.
		const stmtTokens = feynmanTokens(`${node.name} ${node.statement}`);
		if (stmtTokens.size === 0) return 1;
		let hits = 0;
		for (const tok of stmtTokens) {
			if (learnerTokens.has(tok)) hits++;
		}
		return Math.max(0.55, hits / Math.max(1, Math.min(stmtTokens.size, 8)));
	}
	for (const alias of node.aliases) {
		const aliasLower = alias.trim().toLowerCase();
		if (aliasLower.length >= 4 && rawLower.includes(aliasLower)) return 0.75;
	}
	const nodeTokens = feynmanTokens(`${node.name} ${node.statement} ${node.aliases.join(" ")}`);
	if (nodeTokens.size === 0) return 0;
	let hits = 0;
	for (const tok of nodeTokens) {
		if (learnerTokens.has(tok)) hits++;
	}
	const denom = Math.max(2, Math.min(nodeTokens.size, 10));
	return hits / denom;
}

// ─── Subgraph Extraction ─────────────────────────────────────────────────────

/**
 * Extracts `targetNodeId` and all upstream prerequisite propositions & `arg_`
 * chains that feed it. Resilient to cycles and ignores derived `arg_` nodes
 * if `nodes` came from a canvas snapshot rather than raw propositions.
 */
export function buildFeynmanSubgraph(
	targetNodeId: string,
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
): FeynmanSubgraph {
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	const byId = new Map(propositions.map((n) => [n.id, n]));
	if (!byId.has(targetNodeId)) {
		return { targetNodeId, nodes: [], chains: [], requiredNodeIds: [] };
	}

	const validChains = chains.filter(
		(c) => byId.has(c.conclusion) && c.premises.length > 0 && c.premises.every((p) => byId.has(p)),
	);
	const incomingByConclusion = new Map<string, GraphChain[]>();
	for (const chain of validChains) {
		const list = incomingByConclusion.get(chain.conclusion) ?? [];
		list.push(chain);
		incomingByConclusion.set(chain.conclusion, list);
	}

	// Backward BFS from targetNodeId to collect every upstream chain and proposition.
	const visitedNodes = new Set<string>([targetNodeId]);
	const keptChainIds = new Set<string>();
	const queue: string[] = [targetNodeId];
	for (let i = 0; i < queue.length; i++) {
		const current = queue[i]!;
		for (const chain of incomingByConclusion.get(current) ?? []) {
			keptChainIds.add(chain.id);
			for (const premiseId of chain.premises) {
				if (!visitedNodes.has(premiseId)) {
					visitedNodes.add(premiseId);
					queue.push(premiseId);
				}
			}
		}
	}

	const subChains: FeynmanChain[] = validChains
		.filter((c) => keptChainIds.has(c.id))
		.map((c) => ({
			id: c.id,
			premises: [...c.premises],
			conclusion: c.conclusion,
			illuminated: false,
			hasFissure: false,
		}));

	// Compute bottom-up logical depth (leaf prerequisites = 0, conclusions > premises).
	const depthMap = new Map<string, number>();
	for (const id of visitedNodes) depthMap.set(id, 0);
	const maxPasses = visitedNodes.size + 1;
	for (let pass = 0; pass < maxPasses; pass++) {
		let changed = false;
		for (const chain of subChains) {
			const maxPremiseDepth = Math.max(0, ...chain.premises.map((p) => depthMap.get(p) ?? 0));
			const candidate = maxPremiseDepth + 1;
			const prev = depthMap.get(chain.conclusion) ?? 0;
			if (candidate > prev && candidate <= visitedNodes.size) {
				depthMap.set(chain.conclusion, candidate);
				changed = true;
			}
		}
		if (!changed) break;
	}

	const conclusionsWithSupport = new Set(subChains.map((c) => c.conclusion));
	const orderedIds = [...visitedNodes].sort((a, b) => {
		const da = depthMap.get(a) ?? 0;
		const db = depthMap.get(b) ?? 0;
		if (da !== db) return da - db;
		if (a === targetNodeId) return 1;
		if (b === targetNodeId) return -1;
		return a.localeCompare(b);
	});

	const subNodes: FeynmanNode[] = orderedIds.map((id) => {
		const raw = byId.get(id)!;
		const role: FeynmanNodeRole =
			id === targetNodeId
				? "target"
				: conclusionsWithSupport.has(id)
					? "intermediate"
					: "premise";
		return {
			id: raw.id,
			name: raw.name,
			statement: raw.statement,
			aliases: [...raw.aliases],
			depth: depthMap.get(id) ?? 0,
			role,
			status: "unlit",
		};
	});

	return {
		targetNodeId,
		nodes: subNodes,
		chains: subChains,
		requiredNodeIds: subNodes.map((n) => n.id),
	};
}

// ─── Socratic Reductio & Misconception Seeding ──────────────────────────────

export function buildReductioQuestion(params: {
	statedPremise?: Pick<FeynmanNode, "name" | "statement"> | undefined;
	missingPremise: Pick<FeynmanNode, "name" | "statement">;
	conclusion: Pick<FeynmanNode, "name" | "statement">;
	locale: FeynmanLocale;
	circular?: boolean | undefined;
}): string {
	const { statedPremise, missingPremise, conclusion, locale, circular } = params;
	if (circular || !statedPremise) {
		return locale === "zh-CN"
			? `我还是没转过弯来：如果直接把「${conclusion.name}」当成已知结论，那假如底层条件「${missingPremise.name}」完全失效，这个结论凭什么还能成立呢？能不能先给我讲讲这个前提是怎么起作用的？`
			: `Wait — if we just take "${conclusion.name}" for granted without its mechanism, why wouldn't it still hold even if "${missingPremise.name}" failed completely? How does that prerequisite actually anchor the conclusion?`;
	}
	return locale === "zh-CN"
		? `等等——如果单靠「${statedPremise.name}」就足以推出「${conclusion.name}」，那在一个极端反例里：哪怕「${missingPremise.name}」根本不满足（甚至完全相反），结论岂不是也照样成立？这不就荒谬了吗？`
		: `Hold on — if "${statedPremise.name}" alone were sufficient for "${conclusion.name}", then even in an extreme case where "${missingPremise.name}" fails completely, the conclusion would still have to hold! Doesn't that lead to a contradiction?`;
}

export interface SeedApprenticeOptions {
	reviewEvents?: readonly ReviewEvent[];
	locale?: FeynmanLocale;
}

/**
 * Seeds an `ApprenticePersona` carrying 1–2 realistic misconceptions:
 * prioritizes real learner misses / overconfident items on this subgraph from
 * `reviewEvents`, then fills from structural hypergraph templates.
 */
export function seedApprenticePersona(
	subgraph: FeynmanSubgraph,
	options: SeedApprenticeOptions = {},
): ApprenticePersona {
	const target = subgraph.nodes.find((n) => n.id === subgraph.targetNodeId) ?? subgraph.nodes[subgraph.nodes.length - 1];
	const sampleText = subgraph.nodes.map((n) => `${n.name} ${n.statement}`).join(" ");
	const locale = options.locale ?? detectFeynmanLocale(sampleText, "en");
	const byId = new Map(subgraph.nodes.map((n) => [n.id, n]));
	const nodeSet = new Set(subgraph.requiredNodeIds);

	const misconceptions: ApprenticeMisconception[] = [];
	const usedAnchors = new Set<string>();

	// 1. Mine past ReviewEvents on this subgraph (overconfident errors first, then structural/again misses).
	const relevantEvents = (options.reviewEvents ?? []).filter((ev) => nodeSet.has(ev.nodeId));
	const overconfident = relevantEvents.filter(
		(ev) => (ev.correct === false || ev.grade === 1) && (ev.confidence ?? 0) >= 70,
	);
	const structuralMisses = relevantEvents.filter(
		(ev) =>
			(ev.correct === false || ev.grade <= 2) &&
			(ev.missClass === "structural" || ev.missClass === "discrimination" || ev.grade === 1),
	);

	for (const ev of overconfident) {
		if (misconceptions.length >= 2) break;
		const anchor = byId.get(ev.nodeId);
		if (!anchor || usedAnchors.has(anchor.id)) continue;
		usedAnchors.add(anchor.id);
		misconceptions.push({
			id: `misc_overconf_${anchor.id}`,
			kind: "past_overconfident_miss",
			anchorNodeId: anchor.id,
			summary:
				locale === "zh-CN"
					? `曾高把握误判：「${anchor.name}」的适用机制`
					: `Prior high-confidence blind spot around "${anchor.name}"`,
			flawedBelief:
				locale === "zh-CN"
					? `我直觉上觉得「${anchor.name}」是个无需条件的表面规律，只要套字面意思就行，不需要看它背后的约束。`
					: `My gut says "${anchor.name}" works unconditionally as a surface shortcut without checking its underlying mechanism.`,
			reductioTrigger:
				locale === "zh-CN"
					? `如果不讲清「${anchor.name}」成立的真正机理，遇到边界反例就会立刻翻车。`
					: `Ask what breaks when "${anchor.name}" is applied outside its underlying mechanism.`,
			resolved: false,
		});
	}

	for (const ev of structuralMisses) {
		if (misconceptions.length >= 2) break;
		const anchor = byId.get(ev.nodeId);
		if (!anchor || usedAnchors.has(anchor.id)) continue;
		usedAnchors.add(anchor.id);
		misconceptions.push({
			id: `misc_struct_${anchor.id}`,
			kind: "past_structural_miss",
			anchorNodeId: anchor.id,
			summary:
				locale === "zh-CN"
					? `历史结构薄弱点：「${anchor.name}」`
					: `Prior structural gap on "${anchor.name}"`,
			flawedBelief:
				locale === "zh-CN"
					? `我总是把「${anchor.name}」和最终结果混为一谈，搞不清它在推导链里到底卡住哪一步。`
					: `I keep conflating "${anchor.name}" with the end result instead of seeing where it sits in the causal chain.`,
			reductioTrigger:
				locale === "zh-CN"
					? `追问如果去掉「${anchor.name}」，下游哪一步会最先断裂。`
					: `Press on which exact step collapses if "${anchor.name}" is removed.`,
			resolved: false,
		});
	}

	// 2. Structural template: joint `arg_` chain -> dropping a co-premise.
	const jointChains = subgraph.chains.filter((c) => c.premises.length >= 2);
	for (const chain of jointChains) {
		if (misconceptions.length >= 2) break;
		const keptPremise = byId.get(chain.premises[0]!);
		const droppedPremise = byId.get(chain.premises[1]!);
		const conclusion = byId.get(chain.conclusion);
		if (!keptPremise || !droppedPremise || !conclusion) continue;
		if (usedAnchors.has(droppedPremise.id)) continue;
		usedAnchors.add(droppedPremise.id);
		misconceptions.push({
			id: `misc_copremise_${chain.id}`,
			kind: "dropped_copremise",
			anchorNodeId: droppedPremise.id,
			chainId: chain.id,
			summary:
				locale === "zh-CN"
					? `漏掉联合前提：「${droppedPremise.name}」`
					: `Dropped co-premise: "${droppedPremise.name}"`,
			flawedBelief:
				locale === "zh-CN"
					? `我以为只要有「${keptPremise.name}」就能直接推出「${conclusion.name}」，根本用不着管「${droppedPremise.name}」。`
					: `I assumed "${keptPremise.name}" alone guarantees "${conclusion.name}", so "${droppedPremise.name}" seems redundant to me.`,
			reductioTrigger: buildReductioQuestion({
				statedPremise: keptPremise,
				missingPremise: droppedPremise,
				conclusion,
				locale,
			}),
			resolved: false,
		});
	}

	// 3. Structural template: threshold linearization or cause-effect reversal.
	if (misconceptions.length < 2 && target) {
		const thresholdPattern = /threshold|limit|critical|saturat|equilibrium|rate|non-?linear|阈值|临界|平衡|速率|饱和|非线性|锁死|凝胶/i;
		const thresholdNode = subgraph.nodes.find((n) => !usedAnchors.has(n.id) && thresholdPattern.test(`${n.name} ${n.statement}`));
		if (thresholdNode) {
			usedAnchors.add(thresholdNode.id);
			misconceptions.push({
				id: `misc_threshold_${thresholdNode.id}`,
				kind: "linearized_threshold",
				anchorNodeId: thresholdNode.id,
				summary:
					locale === "zh-CN"
						? `把阈值/相变线性化：「${thresholdNode.name}」`
						: `Linearizing threshold gate: "${thresholdNode.name}"`,
				flawedBelief:
					locale === "zh-CN"
						? `我觉得「${thresholdNode.name}」只是均匀的线性变化，不存在跨过临界点后性质突变的情况。`
						: `I picture "${thresholdNode.name}" as a smooth linear ramp with no sudden regime shift or critical threshold.`,
				reductioTrigger:
					locale === "zh-CN"
						? `如果一切只是均匀线性变化，为什么跨过临界条件后系统行为会锁死或突变？`
						: `If the relationship were purely linear, what would prevent us from extrapolating smoothly past the regime boundary?`,
				resolved: false,
			});
		} else {
			const singleChain = subgraph.chains[0];
			const premise = singleChain ? byId.get(singleChain.premises[0]!) : undefined;
			const anchor = premise && !usedAnchors.has(premise.id) ? premise : target;
			if (!usedAnchors.has(anchor.id)) {
				usedAnchors.add(anchor.id);
				misconceptions.push({
					id: `misc_reverse_${anchor.id}`,
					kind: "reversed_causality",
					anchorNodeId: anchor.id,
					...(singleChain ? { chainId: singleChain.id } : {}),
					summary:
						locale === "zh-CN"
							? `倒果为因：混淆「${anchor.name}」与「${target.name}」的因果方向`
							: `Reversed causality between "${anchor.name}" and "${target.name}"`,
					flawedBelief:
						premise && premise.id !== target.id
							? locale === "zh-CN"
								? `我以为是先出现了「${target.name}」，反过来才导致了「${premise.name}」，难道因果方向反了吗？`
								: `I thought "${target.name}" happens first and causes "${premise.name}" — do I have the arrow backwards?`
							: locale === "zh-CN"
								? `我只会背「${target.name}」这句话的字面结论，但说不出是什么物理或逻辑机制迫使它发生。`
								: `I memorized the wording of "${target.name}", but I think it's just a definition rather than a consequence of anything deeper.`,
					reductioTrigger:
						locale === "zh-CN"
							? `如果因果箭头反过来，先改变结果变量能否逆向制造出前提条件？`
							: `If the causal arrow pointed the other way, wouldn't clamping the outcome magically manufacture the prerequisite?`,
					resolved: false,
				});
			}
		}
	}

	const primaryMisc = misconceptions[0];
	const targetTitle = target?.name ?? subgraph.targetNodeId;
	const activeDoubt = primaryMisc
		? primaryMisc.flawedBelief
		: locale === "zh-CN"
			? `我想搞懂「${targetTitle}」为什么成立，但我目前只记住了结论表面，还不清楚背后的前提链条。`
			: `I want to understand why "${targetTitle}" holds, because right now I only know the headline claim without its underlying premises.`;

	return {
		name: locale === "zh-CN" ? "林小满" : "Milo",
		roleLabel: locale === "zh-CN" ? "带误概念的学徒" : "Flawed Apprentice",
		voiceHint: locale === "zh-CN" ? "zf_xiaobei" : "af_bella",
		activeDoubt,
		misconceptions,
	};
}

// ─── Session Creation, Deterministic Evaluation & Pure Turn Reducer ──────────

export interface CreateFeynmanSessionInit {
	id: string;
	targetNodeId: string;
	nodes: readonly GraphNode[];
	chains: readonly GraphChain[];
	reviewEvents?: readonly ReviewEvent[];
	locale?: FeynmanLocale;
	openingLine?: string;
	now?: string;
}

export function createFeynmanSession(init: CreateFeynmanSessionInit): FeynmanSession {
	const subgraph = buildFeynmanSubgraph(init.targetNodeId, init.nodes, init.chains);
	const sampleText = subgraph.nodes.map((n) => `${n.name} ${n.statement}`).join(" ");
	const locale = init.locale ?? detectFeynmanLocale(sampleText, "en");
	const persona = seedApprenticePersona(subgraph, { reviewEvents: init.reviewEvents, locale });
	const targetNode = subgraph.nodes.find((n) => n.id === subgraph.targetNodeId);
	const topicTitle = targetNode?.name ?? init.targetNodeId;
	const now = init.now ?? new Date().toISOString();

	const defaultOpening =
		locale === "zh-CN"
			? `你好！我正在琢磨「${topicTitle}」。${persona.activeDoubt} 你能从头教教我，它到底是怎么一步步推出来的吗？`
			: `Hi! I'm trying to wrap my head around "${topicTitle}". ${persona.activeDoubt} Could you teach me step by step how it actually works?`;

	return {
		id: init.id,
		targetNodeId: init.targetNodeId,
		topicTitle,
		locale,
		subgraph,
		persona,
		turns: [
			{
				id: `${init.id}_t0`,
				speaker: "apprentice",
				text: init.openingLine?.trim() || defaultOpening,
				timestamp: now,
			},
		],
		fissures: [],
		mastered: false,
		turnCount: 0,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Pure deterministic evaluator used when LLM slots are unconfigured or offline.
 * Measures lexical/concept coverage over `subgraph.nodes` and generates a
 * Socratic reductio prompt whenever a joint co-premise is omitted or jumped.
 */
export function evaluateExplanationDeterministic(
	session: FeynmanSession,
	explanation: string,
): FeynmanTurnEvaluation {
	const trimmed = explanation.trim();
	const learnerTokens = feynmanTokens(trimmed);
	const rawLower = trimmed.toLowerCase();
	const byId = new Map(session.subgraph.nodes.map((n) => [n.id, n]));

	const explainedNodeIds: string[] = [];
	for (const node of session.subgraph.nodes) {
		const score = nodeCoverageScore(node, learnerTokens, rawLower);
		const threshold = node.role === "target" ? 0.42 : 0.36;
		if (score >= threshold) {
			explainedNodeIds.push(node.id);
		}
	}

	const alreadyLit = new Set(
		session.subgraph.nodes.filter((n) => n.status === "illuminated").map((n) => n.id),
	);
	const cumulativeLit = new Set([...alreadyLit, ...explainedNodeIds]);

	// Check joint chains for co-premise omission when learner mentions >=1 premise and claims conclusion (or leaves co-premise out).
	const skippedCoPremiseIds: string[] = [];
	let reductioQuestion: string | undefined;

	for (const chain of session.subgraph.chains) {
		const coveredPremises = chain.premises.filter((p) => cumulativeLit.has(p));
		const missingPremises = chain.premises.filter((p) => !cumulativeLit.has(p));
		const conclusionClaimed = cumulativeLit.has(chain.conclusion);

		if (chain.premises.length >= 2 && coveredPremises.length >= 1 && missingPremises.length >= 1 && conclusionClaimed) {
			for (const mp of missingPremises) {
				if (!skippedCoPremiseIds.includes(mp)) skippedCoPremiseIds.push(mp);
			}
			if (!reductioQuestion) {
				reductioQuestion = buildReductioQuestion({
					statedPremise: byId.get(coveredPremises[0]!),
					missingPremise: byId.get(missingPremises[0]!)!,
					conclusion: byId.get(chain.conclusion)!,
					locale: session.locale,
				});
			}
		}
	}

	// Check circular jump: learner stated the target conclusion while 0 upstream prerequisites are covered.
	const upstreamNodes = session.subgraph.nodes.filter((n) => n.id !== session.targetNodeId);
	const coveredUpstreamCount = upstreamNodes.filter((n) => cumulativeLit.has(n.id)).length;
	const circularJump =
		upstreamNodes.length > 0 &&
		coveredUpstreamCount === 0 &&
		explainedNodeIds.includes(session.targetNodeId);

	if (circularJump && !reductioQuestion) {
		const missingLeaf = upstreamNodes[0]!;
		const targetNode = byId.get(session.targetNodeId)!;
		if (!skippedCoPremiseIds.includes(missingLeaf.id)) {
			skippedCoPremiseIds.push(missingLeaf.id);
		}
		reductioQuestion = buildReductioQuestion({
			missingPremise: missingLeaf,
			conclusion: targetNode,
			locale: session.locale,
			circular: true,
		});
	}

	// Also if learner explained 1 premise of a joint chain without mentioning the conclusion yet,
	// nudge with Socratic curiosity if they haven't touched the partner premise!
	if (!reductioQuestion && skippedCoPremiseIds.length === 0) {
		for (const chain of session.subgraph.chains) {
			if (chain.premises.length < 2) continue;
			const coveredPremises = chain.premises.filter((p) => cumulativeLit.has(p));
			const missingPremises = chain.premises.filter((p) => !cumulativeLit.has(p));
			if (coveredPremises.length >= 1 && missingPremises.length >= 1 && explainedNodeIds.some((id) => chain.premises.includes(id))) {
				for (const mp of missingPremises) {
					if (!skippedCoPremiseIds.includes(mp)) skippedCoPremiseIds.push(mp);
				}
				reductioQuestion = buildReductioQuestion({
					statedPremise: byId.get(coveredPremises[0]!),
					missingPremise: byId.get(missingPremises[0]!)!,
					conclusion: byId.get(chain.conclusion)!,
					locale: session.locale,
				});
				break;
			}
		}
	}

	const allRequiredCovered =
		session.subgraph.requiredNodeIds.length > 0 &&
		session.subgraph.requiredNodeIds.every((id) => cumulativeLit.has(id)) &&
		skippedCoPremiseIds.length === 0 &&
		!circularJump;

	let apprenticeReply: string;
	let activeDoubt: string;

	if (allRequiredCovered) {
		const targetNode = byId.get(session.targetNodeId);
		apprenticeReply =
			session.locale === "zh-CN"
				? `原来如此！把所有前提串起来之后，我终于明白为什么「${targetNode?.name ?? session.topicTitle}」必然成立了——之前的误区完全解开了！`
				: `Aha, everything clicks now! Once every prerequisite links together, I see exactly why "${targetNode?.name ?? session.topicTitle}" has to hold — my earlier misconception is completely resolved!`;
		activeDoubt =
			session.locale === "zh-CN"
				? "全部前提链条已贯通，误概念已澄清。"
				: "All prerequisite chains connected and misconceptions resolved.";
	} else if (reductioQuestion) {
		apprenticeReply = reductioQuestion;
		const missingNode = skippedCoPremiseIds[0] ? byId.get(skippedCoPremiseIds[0]) : undefined;
		activeDoubt =
			session.locale === "zh-CN"
				? `归谬追问中：缺少关键条件「${missingNode?.name ?? "隐含前提"}」时结论为何不会崩塌？`
				: `Reductio challenge: why wouldn't the claim collapse if "${missingNode?.name ?? "the missing condition"}" fails?`;
	} else if (explainedNodeIds.length > 0) {
		const newlyNamed = explainedNodeIds.map((id) => byId.get(id)?.name ?? id).join(session.locale === "zh-CN" ? "、" : ", ");
		const remaining = session.subgraph.nodes.filter((n) => !cumulativeLit.has(n.id));
		const nextHint = remaining[0];
		apprenticeReply =
			session.locale === "zh-CN"
				? `我听懂了「${newlyNamed}」这一步！不过接下来怎么从这里推到「${nextHint?.name ?? session.topicTitle}」呢？中间还差什么条件？`
				: `Got it — "${newlyNamed}" makes sense! How do we bridge from there to "${nextHint?.name ?? session.topicTitle}"? What else has to hold?`;
		activeDoubt =
			session.locale === "zh-CN"
				? `已理解「${newlyNamed}」，正等待推导「${nextHint?.name ?? session.topicTitle}」。`
				: `Understood "${newlyNamed}"; waiting to connect "${nextHint?.name ?? session.topicTitle}".`;
	} else {
		const firstUnlit = session.subgraph.nodes.find((n) => !cumulativeLit.has(n.id));
		apprenticeReply =
			session.locale === "zh-CN"
				? `我还是有点懵……要不我们先从最基础的条件讲起？比如是什么因素决定了「${firstUnlit?.name ?? session.topicTitle}」？`
				: `I'm still fuzzy on the mechanism — could we start from the ground-floor condition around "${firstUnlit?.name ?? session.topicTitle}"?`;
		activeDoubt = session.persona.activeDoubt;
	}

	return {
		explainedNodeIds,
		...(skippedCoPremiseIds.length > 0 ? { skippedCoPremiseIds } : {}),
		...(circularJump ? { circularJump } : {}),
		...(reductioQuestion ? { reductioQuestion } : {}),
		apprenticeReply,
		activeDoubt,
	};
}

/**
 * Pure state reducer applying one evaluated teaching turn to a `FeynmanSession`.
 * Enforces structural honesty:
 * - Premise nodes covered without circular jumps become `"illuminated"`.
 * - If a conclusion is claimed while upstream co-premises in a joint `arg_` chain
 *   remain unlit (or `skippedCoPremiseIds` flags them), those missing co-premises
 *   enter `"fissure"` state with a Socratic reductio question, and the target /
 *   downstream conclusion cannot lock into mastery until every premise is lit.
 */
export function applyFeynmanTurn(
	session: FeynmanSession,
	turnEvaluation: FeynmanTurnEvaluation,
	learnerInput?: { text: string; via?: "speech" | "typed"; now?: string },
): FeynmanSession {
	const now = learnerInput?.now ?? new Date().toISOString();
	const nextTurnCount = session.turnCount + 1;
	const validIds = new Set(session.subgraph.requiredNodeIds);
	const byId = new Map(session.subgraph.nodes.map((n) => [n.id, n]));

	const explainedThisTurn = new Set(
		turnEvaluation.explainedNodeIds.filter((id) => validIds.has(id)),
	);
	const previouslyIlluminated = new Set(
		session.subgraph.nodes.filter((n) => n.status === "illuminated").map((n) => n.id),
	);

	// Candidate illuminated set before structural jump / fissure enforcement.
	const candidateIlluminated = new Set<string>([...previouslyIlluminated, ...explainedThisTurn]);

	// If circularJump is flagged (claiming target with 0 upstream support), withhold illuminating the target!
	const upstreamIds = session.subgraph.requiredNodeIds.filter((id) => id !== session.targetNodeId);
	const hasAnyUpstreamIlluminated = upstreamIds.some((id) => candidateIlluminated.has(id));
	const isCircular =
		Boolean(turnEvaluation.circularJump) ||
		(upstreamIds.length > 0 && !hasAnyUpstreamIlluminated && explainedThisTurn.has(session.targetNodeId));

	if (isCircular) {
		candidateIlluminated.delete(session.targetNodeId);
	}

	// Detect structural fissures across chains + explicit skippedCoPremiseIds.
	const fissureQuestionByNode = new Map<string, { chainId: string; question: string; statedPremiseIds: string[]; conclusionId: string }>();

	for (const chain of session.subgraph.chains) {
		const statedPremises = chain.premises.filter((p) => candidateIlluminated.has(p));
		const missingPremises = chain.premises.filter((p) => !candidateIlluminated.has(p));
		const conclusionClaimed =
			candidateIlluminated.has(chain.conclusion) || explainedThisTurn.has(chain.conclusion);

		// Co-premise skip: learner stated >=1 premise and claimed conclusion (or evaluator explicitly flagged a premise in this chain).
		const explicitlySkippedInChain = (turnEvaluation.skippedCoPremiseIds ?? []).filter(
			(id) => missingPremises.includes(id),
		);

		if (
			(chain.premises.length >= 2 && statedPremises.length >= 1 && missingPremises.length >= 1 && conclusionClaimed) ||
			explicitlySkippedInChain.length > 0
		) {
			// A conclusion resting on an incomplete joint argument cannot stay cleanly illuminated yet!
			if (missingPremises.length > 0) {
				candidateIlluminated.delete(chain.conclusion);
			}
			const targetsToFlag =
				explicitlySkippedInChain.length > 0 ? explicitlySkippedInChain : missingPremises;
			for (const mpId of targetsToFlag) {
				const missingNode = byId.get(mpId);
				const conclusionNode = byId.get(chain.conclusion);
				if (!missingNode || !conclusionNode) continue;
				const q =
					turnEvaluation.reductioQuestion?.trim() ||
					buildReductioQuestion({
						statedPremise: statedPremises[0] ? byId.get(statedPremises[0]) : undefined,
						missingPremise: missingNode,
						conclusion: conclusionNode,
						locale: session.locale,
					});
				fissureQuestionByNode.set(mpId, {
					chainId: chain.id,
					question: q,
					statedPremiseIds: statedPremises,
					conclusionId: chain.conclusion,
				});
			}
		}
	}

	// If circular jump with no specific chain fissure yet, flag the foundational leaf premise feeding the target.
	if (isCircular && fissureQuestionByNode.size === 0 && upstreamIds.length > 0) {
		const fallbackChain =
			session.subgraph.chains.find((c) => c.conclusion === session.targetNodeId) ??
			session.subgraph.chains[0];
		const missingId =
			(turnEvaluation.skippedCoPremiseIds ?? []).find((id) => validIds.has(id) && !candidateIlluminated.has(id)) ??
			fallbackChain?.premises.find((p) => !candidateIlluminated.has(p)) ??
			upstreamIds[0]!;
		const missingNode = byId.get(missingId);
		const targetNode = byId.get(session.targetNodeId);
		if (missingNode && targetNode) {
			const q =
				turnEvaluation.reductioQuestion?.trim() ||
				buildReductioQuestion({
					missingPremise: missingNode,
					conclusion: targetNode,
					locale: session.locale,
					circular: true,
				});
			fissureQuestionByNode.set(missingId, {
				chainId: fallbackChain?.id ?? "arg_direct",
				question: q,
				statedPremiseIds: [],
				conclusionId: session.targetNodeId,
			});
		}
	}

	// Propagate downward non-illumination: any node whose ONLY supporting chains in subgraph are still un-illuminated
	// cannot remain illuminated if one of its prerequisites has an active fissure.
	const updatedChains: FeynmanChain[] = session.subgraph.chains.map((chain) => {
		const allPremisesLit = chain.premises.every((p) => candidateIlluminated.has(p));
		const conclusionLit = candidateIlluminated.has(chain.conclusion);
		const hasFissure = chain.premises.some((p) => fissureQuestionByNode.has(p) || (
			!candidateIlluminated.has(p) &&
			session.fissures.some((f) => !f.resolved && f.nodeId === p && f.chainId === chain.id)
		));
		return {
			...chain,
			illuminated: allPremisesLit && conclusionLit && !hasFissure,
			hasFissure,
		};
	});

	// Carry over unresolved prior fissures unless the node is now illuminated!
	const prevFissuresByNode = new Map<string, FeynmanFissure>();
	for (const f of session.fissures) {
		if (!f.resolved && !candidateIlluminated.has(f.nodeId)) {
			prevFissuresByNode.set(f.nodeId, f);
		}
	}

	const nextFissures: FeynmanFissure[] = session.fissures.map((f) =>
		candidateIlluminated.has(f.nodeId) ? { ...f, resolved: true } : f,
	);

	for (const [nodeId, info] of fissureQuestionByNode.entries()) {
		const existingIdx = nextFissures.findIndex((f) => f.nodeId === nodeId && !f.resolved);
		const entry: FeynmanFissure = {
			nodeId,
			chainId: info.chainId,
			statedPremiseIds: info.statedPremiseIds,
			conclusionId: info.conclusionId,
			reductioQuestion: info.question,
			detectedAtTurn: nextTurnCount,
			resolved: false,
		};
		if (existingIdx >= 0) nextFissures[existingIdx] = entry;
		else nextFissures.push(entry);
	}

	const updatedNodes: FeynmanNode[] = session.subgraph.nodes.map((node) => {
		if (candidateIlluminated.has(node.id)) {
			return {
				...node,
				status: "illuminated",
				fissureQuestion: undefined,
				fissureChainId: undefined,
			};
		}
		const freshFissure = fissureQuestionByNode.get(node.id);
		if (freshFissure) {
			return {
				...node,
				status: "fissure",
				fissureQuestion: freshFissure.question,
				fissureChainId: freshFissure.chainId,
			};
		}
		const carryFissure = prevFissuresByNode.get(node.id);
		if (carryFissure) {
			return {
				...node,
				status: "fissure",
				fissureQuestion: carryFissure.reductioQuestion,
				fissureChainId: carryFissure.chainId,
			};
		}
		return {
			...node,
			status: "unlit",
			fissureQuestion: undefined,
			fissureChainId: undefined,
		};
	});

	const illuminatedSet = new Set(
		updatedNodes.filter((n) => n.status === "illuminated").map((n) => n.id),
	);
	const newlyIlluminatedIds = [...illuminatedSet].filter((id) => !previouslyIlluminated.has(id));
	const activeFissureNodeIds = updatedNodes.filter((n) => n.status === "fissure").map((n) => n.id);

	const chainById = new Map(updatedChains.map((c) => [c.id, c]));
	const updatedMisconceptions: ApprenticeMisconception[] = session.persona.misconceptions.map((m) => {
		const anchorLit = illuminatedSet.has(m.anchorNodeId);
		const chainLit = m.chainId ? Boolean(chainById.get(m.chainId)?.illuminated) : true;
		return { ...m, resolved: anchorLit && chainLit };
	});

	const mastered =
		session.subgraph.requiredNodeIds.length > 0 &&
		updatedNodes.every((n) => n.status === "illuminated") &&
		updatedChains.every((c) => c.illuminated) &&
		activeFissureNodeIds.length === 0 &&
		nextFissures.every((f) => f.resolved);

	const firstNewFissure = [...fissureQuestionByNode.values()][0];
	const isReductio = Boolean(firstNewFissure || turnEvaluation.reductioQuestion || isCircular);

	const nextTurns: FeynmanDialogueTurn[] = [...session.turns];
	if (learnerInput) {
		nextTurns.push({
			id: `${session.id}_u${nextTurnCount}`,
			speaker: "learner",
			text: learnerInput.text,
			via: learnerInput.via ?? "typed",
			timestamp: now,
		});
	}
	nextTurns.push({
		id: `${session.id}_a${nextTurnCount}`,
		speaker: "apprentice",
		text: turnEvaluation.apprenticeReply,
		timestamp: now,
		newlyIlluminatedIds,
		fissureNodeIds: activeFissureNodeIds,
		isReductio,
	});

	const nextActiveDoubt = mastered
		? session.locale === "zh-CN"
			? "所有前提与推理链均已讲通，无遗留漏洞。"
			: "Every prerequisite and reasoning link is illuminated with zero open fissures."
		: turnEvaluation.activeDoubt?.trim() ||
			firstNewFissure?.question ||
			session.persona.activeDoubt;

	return {
		...session,
		subgraph: {
			...session.subgraph,
			nodes: updatedNodes,
			chains: updatedChains,
		},
		persona: {
			...session.persona,
			activeDoubt: nextActiveDoubt,
			misconceptions: updatedMisconceptions,
		},
		turns: nextTurns,
		fissures: nextFissures,
		mastered,
		turnCount: nextTurnCount,
		updatedAt: now,
	};
}
