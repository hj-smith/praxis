/**
 * Leap #4 — Cross-Domain Structural Isomorphism Engine
 *
 * Pure browser-safe TypeScript module (zero Node builtins, zero IO imports).
 * Extracts multi-step reasoning sub-cones, computes domain-blind topological
 * signatures (layer profile, premise-arity multiset, 1-Weisfeiler-Lehman hash),
 * aligns propositions role-by-role across low-Jaccard distinct domains, and
 * matches learner sub-cones against 4 built-in cross-disciplinary archetypes.
 */

import type { GraphChain, GraphNode } from "./contracts.ts";

// ─── Public Types ───────────────────────────────────────────────────────────

export type StructuralRole =
	| "foundational_premise"
	| "co_premise"
	| "intermediate_mediator"
	| "convergent_mediator"
	| "conjunctive_gate"
	| "terminal_conclusion";

export interface TopologicalSignature {
	/** Proposition count at each DAG layer from leaf premises (layer 0) to sink (`maxLayer`). */
	layerProfile: number[];
	/** Sorted multiset of `chain.premises.length` across all chains in the sub-cone. */
	premiseArityMultiset: number[];
	/** Maximum derivation depth (`layerProfile.length - 1`). */
	maxLayer: number;
	/** Total proposition count in the sub-cone. */
	nodeCount: number;
	/** Total reasoning chain count in the sub-cone. */
	chainCount: number;
	/** Domain-blind 1-Weisfeiler-Lehman bipartite hypergraph hash. */
	wlHash: string;
}

export interface ReasoningSubCone {
	id: string;
	sinkNodeId: string;
	sinkName: string;
	primarySource: string | null;
	sources: string[];
	nodes: GraphNode[];
	chains: GraphChain[];
	nodeLayers: Record<string, number>;
	nodeRoles: Record<string, StructuralRole>;
	nodeWlColors: Record<string, string>;
	signature: TopologicalSignature;
}

export interface IsomorphismNodeAlignment {
	role: StructuralRole;
	roleLabel: string;
	nodeAId: string;
	nodeAName: string;
	nodeBId: string;
	nodeBName: string;
}

export interface StructuralIsomorphismMatch {
	id: string;
	coneA: ReasoningSubCone;
	coneB: ReasoningSubCone;
	exactWlMatch: boolean;
	structuralScore: number;
	lexicalJaccard: number;
	distinctSources: boolean;
	alignments: IsomorphismNodeAlignment[];
	bridgeSummary: string;
	transferPrompt: string;
}

export interface IsomorphismOptions {
	maxDepth?: number;
	minNodes?: number;
	minChains?: number;
	/** Maximum allowed lexical Jaccard similarity between paired cones (default `0.25`). */
	maxLexicalJaccard?: number;
	/** Minimum structural similarity score in `[0, 1]` (default `0.85`). */
	minStructuralScore?: number;
	/** Require distinct birth sources when both cones carry provenance (default `true`). */
	requireDistinctSources?: boolean;
	/** Optional proposition ID that must participate in at least one side of each match. */
	focusNodeId?: string;
	limit?: number;
}

export type BuiltinArchetypeId =
	| "threshold_lock_in"
	| "homeostatic_shift"
	| "prior_likelihood_gate"
	| "conjunctive_bottleneck";

export interface ArchetypeRoleSlot {
	id: string;
	name: string;
	zhName: string;
	description: string;
}

export interface BuiltinMentalModelArchetype {
	id: BuiltinArchetypeId;
	title: string;
	zhTitle: string;
	fullLabel: string;
	coreMechanism: string;
	crossDomainExamples: string[];
	roles: ArchetypeRoleSlot[];
	canonicalNodes: GraphNode[];
	canonicalChains: GraphChain[];
	canonicalSignature: TopologicalSignature;
}

export interface MentalModelRoleBinding {
	archetypeRoleId: string;
	archetypeRoleName: string;
	learnerNodeId: string;
	learnerNodeName: string;
	structuralRole: StructuralRole;
}

export interface BuiltinMentalModelMatch {
	id: string;
	archetype: BuiltinMentalModelArchetype;
	cone: ReasoningSubCone;
	exactWlMatch: boolean;
	structuralScore: number;
	roleBindings: MentalModelRoleBinding[];
	analogySummary: string;
	transferQuestion: string;
}

// ─── Deterministic FNV-1a 64-bit Hash (Pure JS / Browser-Safe) ──────────────

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const FNV_MASK_64 = 0xffffffffffffffffn;

export function fnv1a64Hex(input: string): string {
	let hash = FNV_OFFSET_64;
	for (let i = 0; i < input.length; i++) {
		hash ^= BigInt(input.charCodeAt(i));
		hash = (hash * FNV_PRIME_64) & FNV_MASK_64;
	}
	return hash.toString(16).padStart(16, "0");
}

// ─── Lexical Tokenization & Jaccard Distance ────────────────────────────────

const LEXICAL_STOPWORDS: ReadonlySet<string> = new Set([
	"the", "a", "an", "of", "in", "on", "at", "to", "for", "with", "by", "from",
	"and", "or", "as", "is", "are", "was", "were", "be", "been", "being", "it",
	"its", "this", "that", "these", "those", "when", "where", "which", "if",
	"then", "than", "so", "can", "may", "will", "would", "should", "has", "have",
	"had", "do", "does", "did", "into", "under", "over", "between", "through",
	"leads", "causes", "results", "implies", "makes", "produces", "requires",
]);

export function coneLexicalTokens(nodes: readonly Pick<GraphNode, "name" | "statement">[]): Set<string> {
	const tokens = new Set<string>();
	for (const node of nodes) {
		const raw = `${node.name} ${node.statement}`.toLowerCase();
		const enMatches = raw.match(/[a-z0-9]{3,}/g) ?? [];
		for (const word of enMatches) {
			if (!LEXICAL_STOPWORDS.has(word)) tokens.add(word);
		}
		const zhChunks = raw.replace(/[^\u4e00-\u9fff]+/g, " ").trim().split(/\s+/);
		for (const chunk of zhChunks) {
			if (!chunk) continue;
			if (chunk.length === 1) {
				tokens.add(chunk);
			} else {
				for (let i = 0; i < chunk.length - 1; i++) {
					tokens.add(chunk.slice(i, i + 2));
				}
			}
		}
	}
	return tokens;
}

export function computeLexicalJaccard(
	nodesA: readonly Pick<GraphNode, "name" | "statement">[],
	nodesB: readonly Pick<GraphNode, "name" | "statement">[],
): number {
	const setA = coneLexicalTokens(nodesA);
	const setB = coneLexicalTokens(nodesB);
	if (setA.size === 0 && setB.size === 0) return 0;
	let inter = 0;
	for (const tok of setA) {
		if (setB.has(tok)) inter++;
	}
	const union = setA.size + setB.size - inter;
	return union === 0 ? 0 : inter / union;
}

// ─── DAG Layering, 1-WL Hypergraph Hash & Role Classification ───────────────

function canonicalChainKey(premises: readonly string[], conclusion: string): string {
	return `${[...premises].sort().join("+")}>${conclusion}`;
}

function deduplicateLiveChains(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
): GraphChain[] {
	const live = new Set(nodes.map((n) => n.id));
	const seen = new Set<string>();
	const out: GraphChain[] = [];
	for (const chain of chains) {
		if (chain.premises.length === 0) continue;
		if (!live.has(chain.conclusion) || !chain.premises.every((p) => live.has(p))) continue;
		const key = canonicalChainKey(chain.premises, chain.conclusion);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			...chain,
			premises: [...new Set(chain.premises)].sort(),
		});
	}
	return out;
}

/** Cycle-safe SCC contraction + longest-path DAG layering from leaf premises (0) to sink. */
function computeLocalNodeLayers(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
): Map<string, number> {
	const ids = nodes.map((n) => n.id);
	const successors = new Map<string, Set<string>>(ids.map((id) => [id, new Set()]));
	for (const chain of chains) {
		for (const p of chain.premises) {
			successors.get(p)?.add(chain.conclusion);
		}
	}

	const indices = new Map<string, number>();
	const lows = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const compOf = new Map<string, number>();
	let compCount = 0;

	const visit = (id: string): void => {
		const idx = indices.size;
		indices.set(id, idx);
		lows.set(id, idx);
		stack.push(id);
		onStack.add(id);
		for (const next of successors.get(id) ?? []) {
			if (!indices.has(next)) {
				visit(next);
				lows.set(id, Math.min(lows.get(id)!, lows.get(next)!));
			} else if (onStack.has(next)) {
				lows.set(id, Math.min(lows.get(id)!, indices.get(next)!));
			}
		}
		if (lows.get(id) === idx) {
			let member: string;
			do {
				member = stack.pop()!;
				onStack.delete(member);
				compOf.set(member, compCount);
			} while (member !== id);
			compCount++;
		}
	};

	for (const id of ids) {
		if (!indices.has(id)) visit(id);
	}

	const parents = Array.from({ length: compCount }, () => new Set<number>());
	for (const [from, targets] of successors) {
		const cFrom = compOf.get(from)!;
		for (const to of targets) {
			const cTo = compOf.get(to)!;
			if (cFrom !== cTo) parents.at(cTo)?.add(cFrom);
		}
	}

	const compLevel = new Map<number, number>();
	const resolveComp = (c: number): number => {
		const cached = compLevel.get(c);
		if (cached !== undefined) return cached;
		let lvl = 0;
		for (const p of parents[c]!) {
			lvl = Math.max(lvl, resolveComp(p) + 1);
		}
		compLevel.set(c, lvl);
		return lvl;
	};
	for (let c = 0; c < compCount; c++) resolveComp(c);

	return new Map(ids.map((id) => [id, compLevel.get(compOf.get(id)!) ?? 0]));
}

export function roleLabelOf(role: StructuralRole, zh = false): string {
	switch (role) {
		case "foundational_premise":
			return zh ? "基础前提" : "Foundational Premise";
		case "co_premise":
			return zh ? "合取共前提" : "Joint Co-Premise";
		case "intermediate_mediator":
			return zh ? "传导中介" : "Intermediate Mediator";
		case "convergent_mediator":
			return zh ? "汇聚中介" : "Convergent Mediator";
		case "conjunctive_gate":
			return zh ? "合取门控节点" : "Conjunctive Gate";
		case "terminal_conclusion":
			return zh ? "终局结论" : "Terminal Conclusion";
	}
}

export function computeTopologicalSignature(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
	sinkNodeId?: string,
): {
	signature: TopologicalSignature;
	nodeLayers: Record<string, number>;
	nodeRoles: Record<string, StructuralRole>;
	nodeWlColors: Record<string, string>;
} {
	const layersMap = computeLocalNodeLayers(nodes, chains);
	let maxLayer = 0;
	for (const lvl of layersMap.values()) {
		if (lvl > maxLayer) maxLayer = lvl;
	}

	const layerProfile = Array.from({ length: maxLayer + 1 }, () => 0);
	for (const lvl of layersMap.values()) {
		layerProfile[lvl] = (layerProfile[lvl] ?? 0) + 1;
	}

	const premiseArityMultiset = chains.map((c) => c.premises.length).sort((a, b) => a - b);

	const inChains = new Map<string, GraphChain[]>(nodes.map((n) => [n.id, []]));
	const outChains = new Map<string, GraphChain[]>(nodes.map((n) => [n.id, []]));
	for (const ch of chains) {
		inChains.get(ch.conclusion)?.push(ch);
		for (const p of ch.premises) {
			outChains.get(p)?.push(ch);
		}
	}

	const nodeLayers: Record<string, number> = {};
	const nodeRoles: Record<string, StructuralRole> = {};
	for (const node of nodes) {
		const lvl = layersMap.get(node.id) ?? 0;
		nodeLayers[node.id] = lvl;
		const incoming = inChains.get(node.id) ?? [];
		const outgoing = outChains.get(node.id) ?? [];
		const maxInArity = incoming.reduce((m, c) => Math.max(m, c.premises.length), 0);
		const maxOutArity = outgoing.reduce((m, c) => Math.max(m, c.premises.length), 0);

		if (node.id === sinkNodeId || (outgoing.length === 0 && incoming.length > 0 && lvl === maxLayer)) {
			nodeRoles[node.id] = "terminal_conclusion";
		} else if (incoming.length === 0 && maxOutArity >= 2) {
			nodeRoles[node.id] = "co_premise";
		} else if (incoming.length === 0) {
			nodeRoles[node.id] = "foundational_premise";
		} else if (maxInArity >= 2 && outgoing.length > 0) {
			nodeRoles[node.id] = "conjunctive_gate";
		} else if (incoming.length >= 2 && outgoing.length > 0) {
			nodeRoles[node.id] = "convergent_mediator";
		} else {
			nodeRoles[node.id] = "intermediate_mediator";
		}
	}

	// Domain-blind 1-WL color refinement over bipartite proposition + hyperedge graph
	const propColors = new Map<string, string>();
	for (const node of nodes) {
		const lvl = nodeLayers[node.id]!;
		const inCount = (inChains.get(node.id) ?? []).length;
		const outCount = (outChains.get(node.id) ?? []).length;
		propColors.set(node.id, fnv1a64Hex(`P|L:${lvl}|in:${inCount}|out:${outCount}`));
	}

	const hyperColors = new Map<number, string>();
	chains.forEach((ch, idx) => {
		hyperColors.set(idx, fnv1a64Hex(`H|arity:${ch.premises.length}`));
	});

	const WL_ROUNDS = 4;
	for (let round = 0; round < WL_ROUNDS; round++) {
		const nextProp = new Map<string, string>();
		const nextHyper = new Map<number, string>();

		for (const node of nodes) {
			const inHyperCols = (inChains.get(node.id) ?? [])
				.map((ch) => hyperColors.get(chains.indexOf(ch))!)
				.sort();
			const outHyperCols = (outChains.get(node.id) ?? [])
				.map((ch) => hyperColors.get(chains.indexOf(ch))!)
				.sort();
			nextProp.set(
				node.id,
				fnv1a64Hex(
					`${propColors.get(node.id)}|inH:[${inHyperCols.join(",")}]|outH:[${outHyperCols.join(",")}]`,
				),
			);
		}

		chains.forEach((ch, idx) => {
			const premCols = ch.premises.map((p) => propColors.get(p)!).sort();
			const concCol = propColors.get(ch.conclusion)!;
			nextHyper.set(
				idx,
				fnv1a64Hex(`${hyperColors.get(idx)}|prem:[${premCols.join(",")}]|conc:${concCol}`),
			);
		});

		for (const [k, v] of nextProp) propColors.set(k, v);
		for (const [k, v] of nextHyper) hyperColors.set(k, v);
	}

	const sortedPropColors = [...propColors.values()].sort();
	const sortedHyperColors = [...hyperColors.values()].sort();
	const wlHash = fnv1a64Hex(`WL|P:[${sortedPropColors.join(",")}]|H:[${sortedHyperColors.join(",")}]`);

	const nodeWlColors: Record<string, string> = {};
	for (const [id, col] of propColors) nodeWlColors[id] = col;

	return {
		signature: {
			layerProfile,
			premiseArityMultiset,
			maxLayer,
			nodeCount: nodes.length,
			chainCount: chains.length,
			wlHash,
		},
		nodeLayers,
		nodeRoles,
		nodeWlColors,
	};
}

// ─── Sub-Cone Extraction ────────────────────────────────────────────────────

function birthSourceOf(node: GraphNode): string | null {
	const first = node.provenance[0]?.chatId?.trim();
	return first ? first : null;
}

function primarySourceOfNodes(nodes: readonly GraphNode[], sinkNode: GraphNode): {
	primary: string | null;
	sources: string[];
} {
	const counts = new Map<string, number>();
	for (const node of nodes) {
		const src = birthSourceOf(node);
		if (src) counts.set(src, (counts.get(src) ?? 0) + 1);
	}
	const sources = [...counts.keys()].sort();
	const sinkSrc = birthSourceOf(sinkNode);
	if (counts.size === 0) return { primary: null, sources: [] };
	let bestSrc: string | null = sinkSrc;
	let bestCount = sinkSrc ? (counts.get(sinkSrc) ?? 0) : -1;
	for (const [src, cnt] of counts) {
		if (cnt > bestCount || (cnt === bestCount && bestSrc !== null && src < bestSrc)) {
			bestSrc = src;
			bestCount = cnt;
		}
	}
	return { primary: bestSrc, sources };
}

export function extractReasoningSubCones(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
	options: { maxDepth?: number; minNodes?: number; minChains?: number; maxConeNodes?: number } = {},
): ReasoningSubCone[] {
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	const byId = new Map(propositions.map((n) => [n.id, n]));
	const liveChains = deduplicateLiveChains(propositions, chains);

	const incomingByConclusion = new Map<string, GraphChain[]>();
	for (const chain of liveChains) {
		const list = incomingByConclusion.get(chain.conclusion);
		if (list) list.push(chain);
		else incomingByConclusion.set(chain.conclusion, [chain]);
	}

	const maxDepth = Math.max(1, options.maxDepth ?? 3);
	const minNodes = Math.max(3, options.minNodes ?? 3);
	const minChains = Math.max(1, options.minChains ?? 1);
	const maxConeNodes = Math.max(4, options.maxConeNodes ?? 12);

	const seenConeKeys = new Set<string>();
	const cones: ReasoningSubCone[] = [];

	for (const [sinkId] of incomingByConclusion) {
		const sinkNode = byId.get(sinkId);
		if (!sinkNode) continue;

		// Expand backward wave by wave up to maxDepth so both bounded sub-cones and full cones are indexed
		const visitedNodes = new Set<string>([sinkId]);
		const collectedChains = new Map<string, GraphChain>();
		let frontier = new Set<string>([sinkId]);

		for (let depth = 1; depth <= maxDepth; depth++) {
			const nextFrontier = new Set<string>();
			for (const targetId of frontier) {
				for (const ch of incomingByConclusion.get(targetId) ?? []) {
					const cKey = canonicalChainKey(ch.premises, ch.conclusion);
					if (!collectedChains.has(cKey)) {
						collectedChains.set(cKey, ch);
					}
					for (const p of ch.premises) {
						if (!visitedNodes.has(p)) {
							visitedNodes.add(p);
							nextFrontier.add(p);
						}
					}
				}
			}

			if (visitedNodes.size > maxConeNodes) break;

			if (visitedNodes.size >= minNodes && collectedChains.size >= minChains) {
				const sortedNodeIds = [...visitedNodes].sort();
				const sortedChainKeys = [...collectedChains.keys()].sort();
				const coneKey = `${sinkId}::${sortedNodeIds.join(",")}::${sortedChainKeys.join(";")}`;
				if (!seenConeKeys.has(coneKey)) {
					seenConeKeys.add(coneKey);
					const coneNodes = sortedNodeIds.map((id) => byId.get(id)!);
					const coneChains = sortedChainKeys.map((k) => collectedChains.get(k)!);
					const { signature, nodeLayers, nodeRoles, nodeWlColors } = computeTopologicalSignature(
						coneNodes,
						coneChains,
						sinkId,
					);
					const { primary, sources } = primarySourceOfNodes(coneNodes, sinkNode);
					cones.push({
						id: `cone_${sinkId}_d${depth}_${coneNodes.length}`,
						sinkNodeId: sinkId,
						sinkName: sinkNode.name,
						primarySource: primary,
						sources,
						nodes: coneNodes,
						chains: coneChains,
						nodeLayers,
						nodeRoles,
						nodeWlColors,
						signature,
					});
				}
			}

			if (nextFrontier.size === 0) break;
			frontier = nextFrontier;
		}
	}

	return cones;
}

// ─── Structural Similarity & Exact Role-by-Role Bijection Alignment ─────────

function multisetSimilarity(a: readonly number[], b: readonly number[]): number {
	if (a.length === 0 && b.length === 0) return 1;
	const maxLen = Math.max(a.length, b.length);
	if (maxLen === 0) return 1;
	const minLen = Math.min(a.length, b.length);
	let diffSum = 0;
	for (let i = 0; i < minLen; i++) {
		const va = a[i]!;
		const vb = b[i]!;
		diffSum += Math.abs(va - vb) / Math.max(1, va, vb);
	}
	diffSum += maxLen - minLen;
	return Math.max(0, 1 - diffSum / maxLen);
}

export function compareTopologicalSignatures(
	sigA: TopologicalSignature,
	sigB: TopologicalSignature,
): { exactWlMatch: boolean; structuralScore: number } {
	if (sigA.wlHash === sigB.wlHash) {
		return { exactWlMatch: true, structuralScore: 1 };
	}
	if (sigA.maxLayer === 0 || sigB.maxLayer === 0) {
		return { exactWlMatch: false, structuralScore: 0 };
	}
	const layerSim = multisetSimilarity(sigA.layerProfile, sigB.layerProfile);
	const aritySim = multisetSimilarity(sigA.premiseArityMultiset, sigB.premiseArityMultiset);
	const depthSim =
		1 - Math.abs(sigA.maxLayer - sigB.maxLayer) / Math.max(sigA.maxLayer, sigB.maxLayer, 1);
	const countSim =
		1 - Math.abs(sigA.nodeCount - sigB.nodeCount) / Math.max(sigA.nodeCount, sigB.nodeCount, 1);

	const score = 0.35 * layerSim + 0.35 * aritySim + 0.15 * depthSim + 0.15 * countSim;
	return {
		exactWlMatch: false,
		structuralScore: Number(Math.min(0.97, score).toFixed(4)),
	};
}

/**
 * Align propositions role-by-role between `coneA` and `coneB`:
 * - Uses backtracking hyperedge-incidence bijection when sizes match
 * - Falls back to WL-color + `(layer, role)` greedy matching for near-isomorphic cones.
 */
export function alignSubConeNodes(
	coneA: ReasoningSubCone,
	coneB: ReasoningSubCone,
	zh = false,
): IsomorphismNodeAlignment[] {
	const nodesA = [...coneA.nodes].sort(
		(x, y) => (coneA.nodeLayers[x.id] ?? 0) - (coneA.nodeLayers[y.id] ?? 0) || x.id.localeCompare(y.id),
	);
	const nodesB = [...coneB.nodes].sort(
		(x, y) => (coneB.nodeLayers[x.id] ?? 0) - (coneB.nodeLayers[y.id] ?? 0) || x.id.localeCompare(y.id),
	);
	const byIdB = new Map(nodesB.map((n) => [n.id, n]));

	const chainSetB = new Set(coneB.chains.map((c) => canonicalChainKey(c.premises, c.conclusion)));

	if (nodesA.length === nodesB.length && coneA.chains.length === coneB.chains.length) {
		const assignment = new Map<string, string>();
		const usedB = new Set<string>();

		// Pin sink first
		assignment.set(coneA.sinkNodeId, coneB.sinkNodeId);
		usedB.add(coneB.sinkNodeId);

		const remainingA = nodesA.filter((n) => n.id !== coneA.sinkNodeId);

		const consistentSoFar = (): boolean => {
			for (const chA of coneA.chains) {
				const mappedConc = assignment.get(chA.conclusion);
				if (!mappedConc) continue;
				if (chA.premises.every((p) => assignment.has(p))) {
					const mappedPrem = chA.premises.map((p) => assignment.get(p)!);
					if (!chainSetB.has(canonicalChainKey(mappedPrem, mappedConc))) {
						return false;
					}
				}
			}
			return true;
		};

		const search = (idx: number): boolean => {
			if (idx >= remainingA.length) return consistentSoFar();
			const candA = remainingA[idx]!;
			const wlA = coneA.nodeWlColors[candA.id];
			const layerA = coneA.nodeLayers[candA.id];
			const roleA = coneA.nodeRoles[candA.id];

			const candidates = nodesB.filter((nb) => {
				if (usedB.has(nb.id)) return false;
				if (coneA.signature.wlHash === coneB.signature.wlHash) {
					return coneB.nodeWlColors[nb.id] === wlA;
				}
				return coneB.nodeLayers[nb.id] === layerA && coneB.nodeRoles[nb.id] === roleA;
			});

			for (const candB of candidates) {
				assignment.set(candA.id, candB.id);
				usedB.add(candB.id);
				if (consistentSoFar() && search(idx + 1)) return true;
				assignment.delete(candA.id);
				usedB.delete(candB.id);
			}
			return false;
		};

		if (search(0)) {
			return nodesA.map((na) => {
				const bId = assignment.get(na.id)!;
				const nb = byIdB.get(bId)!;
				const role = coneA.nodeRoles[na.id]!;
				return {
					role,
					roleLabel: roleLabelOf(role, zh),
					nodeAId: na.id,
					nodeAName: na.name,
					nodeBId: nb.id,
					nodeBName: nb.name,
				};
			});
		}
	}

	// Greedy role + layer alignment fallback for near-isomorphic motifs
	const usedB = new Set<string>();
	const alignments: IsomorphismNodeAlignment[] = [];

	for (const na of nodesA) {
		const roleA = coneA.nodeRoles[na.id]!;
		const normLayerA =
			coneA.signature.maxLayer > 0
				? (coneA.nodeLayers[na.id] ?? 0) / coneA.signature.maxLayer
				: 0;

		let bestB: GraphNode | undefined;
		let bestScore = -Infinity;
		for (const nb of nodesB) {
			if (usedB.has(nb.id)) continue;
			const roleB = coneB.nodeRoles[nb.id]!;
			const normLayerB =
				coneB.signature.maxLayer > 0
					? (coneB.nodeLayers[nb.id] ?? 0) / coneB.signature.maxLayer
					: 0;
			let score = 1 - Math.abs(normLayerA - normLayerB);
			if (roleA === roleB) score += 2;
			if (coneA.nodeWlColors[na.id] === coneB.nodeWlColors[nb.id]) score += 3;
			if (score > bestScore) {
				bestScore = score;
				bestB = nb;
			}
		}

		if (bestB) {
			usedB.add(bestB.id);
			alignments.push({
				role: roleA,
				roleLabel: roleLabelOf(roleA, zh),
				nodeAId: na.id,
				nodeAName: na.name,
				nodeBId: bestB.id,
				nodeBName: bestB.name,
			});
		}
	}

	return alignments;
}

// ─── Cross-Domain Isomorphism Search (`findStructuralIsomorphisms`) ─────────

function containsChinese(text: string): boolean {
	return /[\u4e00-\u9fff]/.test(text);
}

/**
 * Discover cross-domain structural isomorphisms across the learner's hypergraph:
 * 1. Extracts structured reasoning sub-cones (`minNodes >= 3`).
 * 2. Computes domain-blind topological signatures (`layerProfile`, `premiseArityMultiset`, `wlHash`).
 * 3. Pairs disjoint sub-cones across distinct birth sources and low lexical Jaccard (`< 0.25`).
 * 4. Computes role-by-role proposition bijections (`alignments`).
 */
export function findStructuralIsomorphisms(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
	options: IsomorphismOptions = {},
): StructuralIsomorphismMatch[] {
	const maxLexicalJaccard = options.maxLexicalJaccard ?? 0.25;
	const minStructuralScore = options.minStructuralScore ?? 0.85;
	const requireDistinctSources = options.requireDistinctSources ?? true;
	const limit = options.limit ?? 12;

	const cones = extractReasoningSubCones(nodes, chains, {
		maxDepth: options.maxDepth ?? 3,
		minNodes: options.minNodes ?? 3,
		minChains: options.minChains ?? 1,
	});

	const bestBySinkPair = new Map<string, StructuralIsomorphismMatch>();

	for (let i = 0; i < cones.length; i++) {
		for (let j = i + 1; j < cones.length; j++) {
			const coneA = cones[i]!;
			const coneB = cones[j]!;

			if (options.focusNodeId) {
				const inA = coneA.nodes.some((n) => n.id === options.focusNodeId);
				const inB = coneB.nodes.some((n) => n.id === options.focusNodeId);
				if (!inA && !inB) continue;
			}

			// Cones must be node-disjoint
			const setA = new Set(coneA.nodes.map((n) => n.id));
			if (coneB.nodes.some((n) => setA.has(n.id))) continue;

			const distinctSources =
				coneA.primarySource !== null &&
				coneB.primarySource !== null &&
				coneA.primarySource !== coneB.primarySource;

			if (
				requireDistinctSources &&
				coneA.primarySource !== null &&
				coneB.primarySource !== null &&
				!distinctSources
			) {
				continue;
			}

			const lexicalJaccard = computeLexicalJaccard(coneA.nodes, coneB.nodes);
			if (lexicalJaccard >= maxLexicalJaccard) continue;

			const { exactWlMatch, structuralScore } = compareTopologicalSignatures(
				coneA.signature,
				coneB.signature,
			);
			if (structuralScore < minStructuralScore) continue;

			const zh =
				containsChinese(coneA.sinkName) || containsChinese(coneB.sinkName);
			const alignments = alignSubConeNodes(coneA, coneB, zh);
			if (alignments.length < 3) continue;

			const pairKey =
				coneA.sinkNodeId < coneB.sinkNodeId
					? `${coneA.sinkNodeId}::${coneB.sinkNodeId}`
					: `${coneB.sinkNodeId}::${coneA.sinkNodeId}`;

			const arityLabel = coneA.signature.premiseArityMultiset.join(",");
			const bridgeSummary = zh
				? `「${coneA.sinkName}」与「${coneB.sinkName}」共享同一套超图推理拓扑（层级轮廓 [${coneA.signature.layerProfile.join("→")}]，前提元数 [${arityLabel}]${exactWlMatch ? "，WL 同构哈希精确一致" : ""}），尽管词汇重合度仅为 ${(lexicalJaccard * 100).toFixed(1)}%。`
				: `"${coneA.sinkName}" and "${coneB.sinkName}" share the same hypergraph derivation topology (layer profile [${coneA.signature.layerProfile.join("→")}], premise arities [${arityLabel}]${exactWlMatch ? ", exact 1-WL hash match" : ""}) despite only ${(lexicalJaccard * 100).toFixed(1)}% lexical overlap.`;

			const gatePair =
				alignments.find((a) => a.role === "co_premise" || a.role === "conjunctive_gate") ??
				alignments[0]!;
			const transferPrompt = zh
				? `在「${coneA.sinkName}」中，「${gatePair.nodeAName}」扮演${gatePair.roleLabel}；对应到「${coneB.sinkName}」中的「${gatePair.nodeBName}」，如果打破这一结构角色，两个领域会出现相同的失效模式吗？`
				: `In "${coneA.sinkName}", "${gatePair.nodeAName}" acts as the ${gatePair.roleLabel} corresponding to "${gatePair.nodeBName}" in "${coneB.sinkName}". If that role fails, do both domains exhibit an analogous breakdown?`;

			const candidate: StructuralIsomorphismMatch = {
				id: `iso_${coneA.sinkNodeId}_${coneB.sinkNodeId}`,
				coneA,
				coneB,
				exactWlMatch,
				structuralScore,
				lexicalJaccard: Number(lexicalJaccard.toFixed(4)),
				distinctSources,
				alignments,
				bridgeSummary,
				transferPrompt,
			};

			const prev = bestBySinkPair.get(pairKey);
			const rankOf = (m: StructuralIsomorphismMatch): number =>
				m.structuralScore * 100 +
				(m.exactWlMatch ? 25 : 0) +
				Math.min(m.coneA.chains.length, m.coneB.chains.length) * 8 +
				m.alignments.length * 2 -
				m.lexicalJaccard * 10;

			if (!prev || rankOf(candidate) > rankOf(prev)) {
				bestBySinkPair.set(pairKey, candidate);
			}
		}
	}

	const sortedCandidates = [...bestBySinkPair.values()].sort(
		(a, b) =>
			Number(b.exactWlMatch) - Number(a.exactWlMatch) ||
			b.structuralScore - a.structuralScore ||
			b.alignments.length - a.alignments.length ||
			a.lexicalJaccard - b.lexicalJaccard ||
			a.id.localeCompare(b.id),
	);

	// Prune strict sub-cone matches already subsumed by a larger isomorphic super-cone
	const maximalMatches: StructuralIsomorphismMatch[] = [];
	for (const cand of sortedCandidates) {
		const candIdsA = cand.coneA.nodes.map((n) => n.id);
		const candIdsB = cand.coneB.nodes.map((n) => n.id);
		const subsumed = maximalMatches.some((kept) => {
			if (kept.structuralScore < cand.structuralScore) return false;
			const keptA = new Set(kept.coneA.nodes.map((n) => n.id));
			const keptB = new Set(kept.coneB.nodes.map((n) => n.id));
			const directSub =
				candIdsA.every((id) => keptA.has(id)) && candIdsB.every((id) => keptB.has(id));
			const swappedSub =
				candIdsA.every((id) => keptB.has(id)) && candIdsB.every((id) => keptA.has(id));
			return directSub || swappedSub;
		});
		if (!subsumed) maximalMatches.push(cand);
		if (maximalMatches.length >= limit) break;
	}

	return maximalMatches;
}

// ─── 4 Built-In Cross-Disciplinary Structural Archetypes ────────────────────

function archNode(id: string, name: string, statement: string): GraphNode {
	return {
		id,
		name,
		statement,
		aliases: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		provenance: [{ chatId: `archetype_${id}`, messageId: "" }],
	};
}

function archChain(id: string, premises: string[], conclusion: string): GraphChain {
	return {
		id,
		premises,
		conclusion,
		createdAt: "2026-01-01T00:00:00.000Z",
		provenance: [{ chatId: `archetype_${id}`, messageId: "" }],
	};
}

function buildBuiltinArchetypes(): readonly BuiltinMentalModelArchetype[] {
	// 1. 竞争速率与相变锁定 Threshold Lock-in
	const tNodes = [
		archNode("tl_drive_a", "Fast Competing Rate", "Primary forward kinetic rate or positive-feedback adoption driver"),
		archNode("tl_drive_b", "Slow Relaxation Rate", "Competing dissipation, diffusion, or equilibration rate"),
		archNode("tl_ratio", "Critical Dimensionless Ratio", "Competing rate ratio crosses critical threshold (Damköhler / Peclet > 1)"),
		archNode("tl_boundary", "Irreversible Regime Boundary", "Non-linear feedback or topological arrest blocks reversal"),
		archNode("tl_locked", "Phase Lock-in State", "System arrests into a path-dependent locked structure"),
	];
	const tChains = [
		archChain("arg_tl_1", ["tl_drive_a", "tl_drive_b"], "tl_ratio"),
		archChain("arg_tl_2", ["tl_ratio", "tl_boundary"], "tl_locked"),
	];

	// 2. 负反馈稳态偏移 Homeostatic Shift
	const hNodes = [
		archNode("hs_perturb", "External Perturbation", "Sustained exogenous stress, flux load, or environmental shift"),
		archNode("hs_sense", "Compensatory Feedback", "Opposing restorative flux or negative-feedback counter-response"),
		archNode("hs_cap", "Buffering Capacity Constraint", "Finite regulatory gain or conservation constraint"),
		archNode("hs_shift", "Shifted Steady-State Setpoint", "System stabilizes at a displaced equilibrium offset"),
	];
	const hChains = [
		archChain("arg_hs_1", ["hs_perturb"], "hs_sense"),
		archChain("arg_hs_2", ["hs_sense", "hs_cap"], "hs_shift"),
	];

	// 3. 先验似然更新 Prior-Likelihood Gate
	const pNodes = [
		archNode("pl_prior", "Baseline Prior Distribution", "Pre-observation structural base rate or initial belief state"),
		archNode("pl_signal", "Diagnostic Observation", "New empirical measurement or noisy sensor evidence"),
		archNode("pl_like", "Likelihood Ratio", "Discriminative weight of observation under competing hypotheses"),
		archNode("pl_post", "Updated Posterior State", "Re-weighted conditional belief combining prior and likelihood"),
	];
	const pChains = [
		archChain("arg_pl_1", ["pl_signal"], "pl_like"),
		archChain("arg_pl_2", ["pl_prior", "pl_like"], "pl_post"),
	];

	// 4. 合取短板瓶颈 Conjunctive Bottleneck
	const cNodes = [
		archNode("cb_req_1", "Necessary Factor I", "First non-substitutable prerequisite resource or invariance"),
		archNode("cb_req_2", "Necessary Factor II", "Second non-substitutable prerequisite condition"),
		archNode("cb_req_3", "Necessary Factor III", "Third simultaneous constraint required for throughput"),
		archNode("cb_gate", "Conjunctive Bottleneck Limit", "Overall system output is strictly bounded by the scarcest co-premise"),
	];
	const cChains = [
		archChain("arg_cb_1", ["cb_req_1", "cb_req_2", "cb_req_3"], "cb_gate"),
	];

	const defs: Array<Omit<BuiltinMentalModelArchetype, "canonicalSignature"> & { sinkId: string }> = [
		{
			id: "threshold_lock_in",
			title: "Threshold Lock-in",
			zhTitle: "临界定型（跨过节点就不可逆）",
			fullLabel: "竞争速率与相变锁定 Threshold Lock-in",
			coreMechanism:
				"Two competing rates or feedback loops race toward a critical threshold; once crossed, non-linear arrest locks the system into an irreversible state.",
			crossDomainExamples: [
				"Polymer gelation vs. spinodal phase separation arresting morphology",
				"Population genetics drift vs. selection fixation across an adaptive valley",
				"Network-effect standards tipping into path-dependent market lock-in",
			],
			roles: [
				{ id: "tl_drive_a", name: "Fast Competing Rate", zhName: "推进更快的一方", description: "Driving growth or forward rate" },
				{ id: "tl_drive_b", name: "Slow Relaxation Rate", zhName: "来不及缓冲的一方", description: "Countervailing relaxation or diffusion rate" },
				{ id: "tl_ratio", name: "Critical Ratio Crossing", zhName: "跨过临界点", description: "Threshold ratio where fast process overtakes relaxation" },
				{ id: "tl_boundary", name: "Irreversible Arrest Condition", zhName: "不可逆约束", description: "Constraint preventing return to equilibrium" },
				{ id: "tl_locked", name: "Locked Phase Outcome", zhName: "最终被锁定的结果", description: "Path-dependent frozen structure" },
			],
			canonicalNodes: tNodes,
			canonicalChains: tChains,
			sinkId: "tl_locked",
		},
		{
			id: "homeostatic_shift",
			title: "Homeostatic Shift",
			zhTitle: "反向缓冲（受扰动后找新平衡）",
			fullLabel: "负反馈稳态偏移 Homeostatic Shift",
			coreMechanism:
				"An external perturbation triggers an opposing negative-feedback response that buffers collapse, settling at a displaced steady-state equilibrium.",
			crossDomainExamples: [
				"Le Chatelier chemical equilibrium shifting under pressure or temperature stress",
				"Lenz's law induced counter-current opposing magnetic flux change",
				"Physiological allostatic load shifting arterial baroreceptor setpoints",
			],
			roles: [
				{ id: "hs_perturb", name: "External Perturbation", zhName: "外部变化", description: "Initial disturbance pushing system off baseline" },
				{ id: "hs_sense", name: "Compensatory Feedback", zhName: "反向抵消作用", description: "Induced opposing response" },
				{ id: "hs_cap", name: "Buffering Constraint", zhName: "抵消能力上限", description: "Finite gain or conservation law" },
				{ id: "hs_shift", name: "Shifted Steady-State", zhName: "新的平衡位置", description: "New buffered equilibrium point" },
			],
			canonicalNodes: hNodes,
			canonicalChains: hChains,
			sinkId: "hs_shift",
		},
		{
			id: "prior_likelihood_gate",
			title: "Prior-Likelihood Gate",
			zhTitle: "结合底数看证据",
			fullLabel: "先验似然更新 Prior-Likelihood Gate",
			coreMechanism:
				"An existing structural baseline (prior) fuses with a diagnostic empirical signal (likelihood) at a conjunctive gate; neither input suffices alone.",
			crossDomainExamples: [
				"Bayesian posterior inference (Base Rate × Likelihood Ratio)",
				"Kalman filter state prediction fused with noisy sensor innovation",
				"Clinical diagnostic positive predictive value under rare disease prevalence",
			],
			roles: [
				{ id: "pl_prior", name: "Baseline Prior", zhName: "原本发生的概率", description: "Pre-existing base rate or model state" },
				{ id: "pl_signal", name: "Empirical Signal", zhName: "新观察到的迹象", description: "Fresh diagnostic evidence" },
				{ id: "pl_like", name: "Likelihood Weight", zhName: "证据的区分度", description: "Calibrated discriminative strength" },
				{ id: "pl_post", name: "Updated Posterior", zhName: "更新后的判断", description: "Jointly gated posterior state" },
			],
			canonicalNodes: pNodes,
			canonicalChains: pChains,
			sinkId: "pl_post",
		},
		{
			id: "conjunctive_bottleneck",
			title: "Conjunctive Bottleneck",
			zhTitle: "缺一不可（受最短板限制）",
			fullLabel: "合取短板瓶颈 Conjunctive Bottleneck",
			coreMechanism:
				"Multiple non-substitutable co-premises jointly gate one conclusion (logical AND); overall throughput or validity is governed by the single weakest premise.",
			crossDomainExamples: [
				"Liebig's Law of the Minimum in nutrient-limited ecological growth",
				"Amdahl's serial bottleneck capping parallel speedup",
				"Rate-determining step & simultaneous active-site co-factors in catalysis",
			],
			roles: [
				{ id: "cb_req_1", name: "Necessary Co-Premise I", zhName: "必备条件一", description: "First non-substitutable condition" },
				{ id: "cb_req_2", name: "Necessary Co-Premise II", zhName: "必备条件二", description: "Second non-substitutable condition" },
				{ id: "cb_req_3", name: "Necessary Co-Premise III", zhName: "必备条件三", description: "Additional simultaneous condition" },
				{ id: "cb_gate", name: "Bottleneck-Gated Outcome", zhName: "共同决定的结果", description: "Outcome failing if any single co-premise drops" },
			],
			canonicalNodes: cNodes,
			canonicalChains: cChains,
			sinkId: "cb_gate",
		},
	];

	return defs.map(({ sinkId, ...rest }) => ({
		...rest,
		canonicalSignature: computeTopologicalSignature(
			rest.canonicalNodes,
			rest.canonicalChains,
			sinkId,
		).signature,
	}));
}

export const BUILTIN_MENTAL_MODELS: readonly BuiltinMentalModelArchetype[] = buildBuiltinArchetypes();

function scoreConeAgainstArchetype(
	cone: ReasoningSubCone,
	archetype: BuiltinMentalModelArchetype,
): { exactWlMatch: boolean; score: number } {
	const base = compareTopologicalSignatures(cone.signature, archetype.canonicalSignature);
	if (base.exactWlMatch) return { exactWlMatch: true, score: 1 };

	const maxArity = Math.max(0, ...cone.signature.premiseArityMultiset);
	const multiPremiseCount = cone.signature.premiseArityMultiset.filter((a) => a >= 2).length;

	let traitBonus = 0;
	switch (archetype.id) {
		case "threshold_lock_in": {
			// Competing branches + downstream lock-in: prefers depth >= 2 and >= 2 chains with convergence
			if (cone.signature.maxLayer >= 2 && multiPremiseCount >= 1 && cone.chains.length >= 2) {
				traitBonus = 0.22;
			} else if (cone.signature.maxLayer >= 2 && cone.chains.length >= 3) {
				traitBonus = 0.14;
			} else {
				traitBonus = -0.15;
			}
			break;
		}
		case "homeostatic_shift": {
			// Multi-step serial/buffered propagation (`maxLayer >= 2`, `chains >= 2`)
			if (cone.signature.maxLayer >= 2 && cone.chains.length >= 2) {
				traitBonus = multiPremiseCount <= 1 ? 0.24 : 0.12;
			} else {
				traitBonus = -0.2;
			}
			break;
		}
		case "prior_likelihood_gate": {
			// Binary conjunctive gate (`arity === 2`)
			if (cone.signature.premiseArityMultiset.includes(2)) {
				traitBonus = cone.chains.length <= 2 ? 0.26 : 0.15;
			} else {
				traitBonus = -0.25;
			}
			break;
		}
		case "conjunctive_bottleneck": {
			// High-arity AND gate (`maxArity >= 3`, or pure conjunctive `[A,B,...] => C`)
			if (maxArity >= 3) {
				traitBonus = 0.3;
			} else if (maxArity === 2 && cone.chains.length === 1) {
				traitBonus = 0.22;
			} else {
				traitBonus = -0.2;
			}
			break;
		}
	}

	const combined = Math.max(0, Math.min(0.96, base.structuralScore * 0.75 + traitBonus));
	return { exactWlMatch: false, score: Number(combined.toFixed(4)) };
}

/**
 * Match learner sub-cones against the 4 built-in cross-disciplinary structural
 * archetypes so even single-domain graphs surface genuine structural analogies!
 */
export function matchBuiltinMentalModels(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
	options: { minScore?: number; focusNodeId?: string; limit?: number } = {},
): BuiltinMentalModelMatch[] {
	const minScore = options.minScore ?? 0.62;
	const limit = options.limit ?? 8;

	const cones = extractReasoningSubCones(nodes, chains, {
		maxDepth: 3,
		minNodes: 3,
		minChains: 1,
	});
	if (cones.length === 0) return [];

	const bestByArchetype = new Map<BuiltinArchetypeId, BuiltinMentalModelMatch>();

	for (const cone of cones) {
		if (options.focusNodeId && !cone.nodes.some((n) => n.id === options.focusNodeId)) {
			continue;
		}
		const zh = cone.nodes.some((n) => containsChinese(`${n.name} ${n.statement}`));

		for (const archetype of BUILTIN_MENTAL_MODELS) {
			const { exactWlMatch, score } = scoreConeAgainstArchetype(cone, archetype);
			if (score < minScore) continue;

			const archetypeCone: ReasoningSubCone = {
				id: `arch_${archetype.id}`,
				sinkNodeId: archetype.canonicalNodes[archetype.canonicalNodes.length - 1]!.id,
				sinkName: archetype.title,
				primarySource: `archetype_${archetype.id}`,
				sources: [`archetype_${archetype.id}`],
				nodes: archetype.canonicalNodes,
				chains: archetype.canonicalChains,
				...(() => {
					const computed = computeTopologicalSignature(
						archetype.canonicalNodes,
						archetype.canonicalChains,
						archetype.canonicalNodes[archetype.canonicalNodes.length - 1]!.id,
					);
					return {
						nodeLayers: computed.nodeLayers,
						nodeRoles: computed.nodeRoles,
						nodeWlColors: computed.nodeWlColors,
						signature: computed.signature,
					};
				})(),
			};

			const rawAlignments = alignSubConeNodes(archetypeCone, cone, zh);
			const roleById = new Map(archetype.roles.map((r) => [r.id, r]));
			const roleBindings: MentalModelRoleBinding[] = rawAlignments.map((al) => {
				const slot = roleById.get(al.nodeAId);
				return {
					archetypeRoleId: al.nodeAId,
					archetypeRoleName: slot ? (zh ? slot.zhName : slot.name) : al.nodeAName,
					learnerNodeId: al.nodeBId,
					learnerNodeName: al.nodeBName,
					structuralRole: cone.nodeRoles[al.nodeBId] ?? al.role,
				};
			});

			const example = archetype.crossDomainExamples[0]!;
			const analogySummary = zh
				? `推理子锥「${cone.sinkName}」在拓扑结构上映射至经典跨学科母型【${archetype.fullLabel}】（匹配度 ${(score * 100).toFixed(0)}%）：${archetype.coreMechanism} 跨学科同构对照：${example}。`
				: `Sub-cone "${cone.sinkName}" maps structurally onto [${archetype.fullLabel}] (${(score * 100).toFixed(0)}% match): ${archetype.coreMechanism} Cross-domain analogue: ${example}.`;

			const leadBinding = roleBindings[0];
			const transferQuestion = zh
				? `对照【${archetype.zhTitle}】模型：如果将「${leadBinding?.learnerNodeName ?? cone.sinkName}」（对应「${leadBinding?.archetypeRoleName ?? "关键驱动项"}」）推向极值或扰动反转，「${cone.sinkName}」会出现与「${example}」相同的相变或瓶颈转移吗？`
				: `Through the lens of ${archetype.title}: if "${leadBinding?.learnerNodeName ?? cone.sinkName}" (acting as ${leadBinding?.archetypeRoleName ?? "key driver"}) is pushed past its regime bound, does "${cone.sinkName}" exhibit the same transition seen in ${example}?`;

			const match: BuiltinMentalModelMatch = {
				id: `mm_${archetype.id}_${cone.sinkNodeId}`,
				archetype,
				cone,
				exactWlMatch,
				structuralScore: score,
				roleBindings,
				analogySummary,
				transferQuestion,
			};

			const prev = bestByArchetype.get(archetype.id);
			if (
				!prev ||
				match.structuralScore > prev.structuralScore ||
				(match.structuralScore === prev.structuralScore && match.cone.nodes.length > prev.cone.nodes.length)
			) {
				bestByArchetype.set(archetype.id, match);
			}
		}
	}

	return [...bestByArchetype.values()]
		.sort(
			(a, b) =>
				Number(b.exactWlMatch) - Number(a.exactWlMatch) ||
				b.structuralScore - a.structuralScore ||
				a.archetype.id.localeCompare(b.archetype.id),
		)
		.slice(0, limit);
}
