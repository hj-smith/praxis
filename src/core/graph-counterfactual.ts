/**
 * Leap #5 — Counterfactual "What-If" Graph Perturbation Engine
 *
 * Pure browser-safe TypeScript module (zero Node builtins, zero IO imports).
 * Propagates a counterfactual assumption (`assumptionText`) starting at
 * `targetNodeId` along directed reasoning `chains`:
 * - `"inverted"` at wave 0 (the perturbed target proposition)
 * - `"destabilized"` for downstream conclusions whose supporting chains have no
 *   surviving co-premises (e.g. single-premise entailments)
 * - `"reconfigured"` with `intactCoPremises` for multi-premise (`k >= 2`)
 *   conclusions where at least one co-premise survives intact — pinpointing
 *   creative invention & regime-design opportunities!
 * - `"unaffected"` count & IDs for untouched propositions, plus `suggestedPrompts`.
 */

import type { GraphChain, GraphNode } from "./contracts.ts";

export type PerturbationNodeStatus =
	| "inverted"
	| "destabilized"
	| "reconfigured"
	| "unaffected";

export interface PerturbedNodeImpact {
	nodeId: string;
	name: string;
	statement: string;
	status: Exclude<PerturbationNodeStatus, "unaffected">;
	wave: number;
	viaChainIds: string[];
	perturbedPremises: string[];
	intactCoPremises: string[];
	explanation: string;
}

export interface InventionOpportunity {
	nodeId: string;
	name: string;
	chainId: string;
	perturbedPremises: string[];
	intactCoPremises: string[];
	intactCoPremiseNames: string[];
	prompt: string;
}

export interface PerturbationWave {
	wave: number;
	nodes: PerturbedNodeImpact[];
}

export interface PerturbationResult {
	targetNodeId: string;
	targetNodeName: string;
	assumptionText: string;
	invertedNode: PerturbedNodeImpact | null;
	impacts: PerturbedNodeImpact[];
	waves: PerturbationWave[];
	nodeStates: Record<string, PerturbationNodeStatus>;
	inventionOpportunities: InventionOpportunity[];
	unaffectedCount: number;
	unaffectedNodeIds: string[];
	summary: {
		inverted: number;
		destabilized: number;
		reconfigured: number;
		unaffected: number;
		maxWave: number;
	};
	suggestedPrompts: string[];
}

function containsChinese(text: string): boolean {
	return /[\u4e00-\u9fff]/.test(text);
}

function uniqueSorted(ids: Iterable<string>): string[] {
	return [...new Set(ids)].sort();
}

function canonicalChainKey(premises: readonly string[], conclusion: string): string {
	return `${[...premises].sort().join("+")}>${conclusion}`;
}

/**
 * Propagate a counterfactual perturbation (`assumptionText`) from `targetNodeId`
 * across directed hypergraph `chains`.
 */
export function propagatePerturbation(
	targetNodeId: string,
	assumptionText: string,
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[],
): PerturbationResult {
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	const byId = new Map(propositions.map((n) => [n.id, n]));
	const trimmedAssumption = assumptionText.trim();
	const targetNode = byId.get(targetNodeId);

	if (!targetNode) {
		const nodeStates: Record<string, PerturbationNodeStatus> = {};
		for (const n of propositions) nodeStates[n.id] = "unaffected";
		const unaffectedNodeIds = propositions.map((n) => n.id).sort();
		return {
			targetNodeId,
			targetNodeName: targetNodeId,
			assumptionText: trimmedAssumption,
			invertedNode: null,
			impacts: [],
			waves: [],
			nodeStates,
			inventionOpportunities: [],
			unaffectedCount: unaffectedNodeIds.length,
			unaffectedNodeIds,
			summary: {
				inverted: 0,
				destabilized: 0,
				reconfigured: 0,
				unaffected: unaffectedNodeIds.length,
				maxWave: 0,
			},
			suggestedPrompts: [],
		};
	}

	// Deduplicate live chains whose endpoints exist in propositions
	const seenChainKeys = new Set<string>();
	const liveChains: GraphChain[] = [];
	for (const ch of chains) {
		if (ch.premises.length === 0) continue;
		if (!byId.has(ch.conclusion) || !ch.premises.every((p) => byId.has(p))) continue;
		const key = canonicalChainKey(ch.premises, ch.conclusion);
		if (seenChainKeys.has(key)) continue;
		seenChainKeys.add(key);
		liveChains.push({
			...ch,
			premises: uniqueSorted(ch.premises),
		});
	}

	// Phase 1: Exact downstream reachability + BFS wave assignment from `targetNodeId`
	const chainsByPremise = new Map<string, GraphChain[]>();
	const chainsByConclusion = new Map<string, GraphChain[]>();
	for (const ch of liveChains) {
		const concList = chainsByConclusion.get(ch.conclusion);
		if (concList) concList.push(ch);
		else chainsByConclusion.set(ch.conclusion, [ch]);
		for (const p of ch.premises) {
			const premList = chainsByPremise.get(p);
			if (premList) premList.push(ch);
			else chainsByPremise.set(p, [ch]);
		}
	}

	const waveOf = new Map<string, number>([[targetNodeId, 0]]);
	const queue: string[] = [targetNodeId];
	while (queue.length > 0) {
		const current = queue.shift()!;
		const currentWave = waveOf.get(current)!;
		for (const ch of chainsByPremise.get(current) ?? []) {
			if (!waveOf.has(ch.conclusion)) {
				waveOf.set(ch.conclusion, currentWave + 1);
				queue.push(ch.conclusion);
			}
		}
	}

	// Refine DAG wave depths so multi-step perturbed premises settle before downstream conclusions
	// (capped at propositions.length iterations so cycles remain strictly bounded)
	for (let iter = 0; iter < propositions.length; iter++) {
		let changed = false;
		for (const [nodeId] of waveOf) {
			if (nodeId === targetNodeId) continue;
			const incomingAffected = (chainsByConclusion.get(nodeId) ?? []).filter((ch) =>
				ch.premises.some((p) => waveOf.has(p)),
			);
			if (incomingAffected.length === 0) continue;

			// Earliest wave among affected incoming chains, where each chain fires after its perturbed premises
			let candidateWave = Infinity;
			for (const ch of incomingAffected) {
				let maxPremWave = 0;
				let cyclicBackEdge = false;
				for (const p of ch.premises) {
					const pw = waveOf.get(p);
					if (pw === undefined) continue;
					if (p === nodeId) {
						cyclicBackEdge = true;
						continue;
					}
					if (pw > maxPremWave) maxPremWave = pw;
				}
				if (!cyclicBackEdge) {
					candidateWave = Math.min(candidateWave, Math.min(propositions.length, maxPremWave + 1));
				}
			}
			const prevWave = waveOf.get(nodeId)!;
			if (Number.isFinite(candidateWave) && candidateWave > prevWave) {
				waveOf.set(nodeId, candidateWave);
				changed = true;
			}
		}
		if (!changed) break;
	}

	const zh = containsChinese(`${targetNode.name} ${targetNode.statement} ${trimmedAssumption}`);

	// Phase 2: Classify every perturbed node ("inverted" | "destabilized" | "reconfigured")
	const impacts: PerturbedNodeImpact[] = [];
	const inventionOpportunities: InventionOpportunity[] = [];
	const nodeStates: Record<string, PerturbationNodeStatus> = {};

	const invertedImpact: PerturbedNodeImpact = {
		nodeId: targetNode.id,
		name: targetNode.name,
		statement: targetNode.statement,
		status: "inverted",
		wave: 0,
		viaChainIds: [],
		perturbedPremises: [],
		intactCoPremises: [],
		explanation: zh
			? `第 0 波反事实设定：将命题「${targetNode.name}」翻转为假定条件「${trimmedAssumption}」。`
			: `Wave 0 counterfactual seed: "${targetNode.name}" is inverted to "${trimmedAssumption}".`,
	};
	impacts.push(invertedImpact);
	nodeStates[targetNode.id] = "inverted";

	for (const prop of propositions) {
		if (prop.id === targetNode.id) continue;
		const w = waveOf.get(prop.id);
		if (w === undefined) {
			nodeStates[prop.id] = "unaffected";
			continue;
		}

		const affectedChains = (chainsByConclusion.get(prop.id) ?? []).filter((ch) =>
			ch.premises.some((p) => waveOf.has(p)),
		);

		const allPerturbedPremises = new Set<string>();
		const allIntactCoPremises = new Set<string>();
		const viaChainIds: string[] = [];
		let hasReconfiguredChain = false;

		for (const ch of affectedChains) {
			viaChainIds.push(ch.id);
			const pert = ch.premises.filter((p) => waveOf.has(p));
			const intact = ch.premises.filter((p) => !waveOf.has(p));
			for (const p of pert) allPerturbedPremises.add(p);
			if (ch.premises.length >= 2 && intact.length >= 1) {
				hasReconfiguredChain = true;
				for (const ic of intact) allIntactCoPremises.add(ic);

				const intactNames = intact.map((id) => byId.get(id)?.name ?? id);
				const pertNames = pert.map((id) => byId.get(id)?.name ?? id);
				const opportunityPrompt = zh
					? `发明契机：在推导「${prop.name}」的合取链中，共前提「${intactNames.join("、")}」依然完好成立，唯独「${pertNames.join("、")}」随「${trimmedAssumption}」发生反转——能否利用存活的「${intactNames.join("、")}」设计出新的替代机制或新稳态？`
					: `Invention opportunity: in deriving "${prop.name}", co-premise(s) "${intactNames.join(", ")}" survive intact while "${pertNames.join(", ")}" shifts under "${trimmedAssumption}". What novel mechanism or regime emerges when "${intactNames.join(", ")}" operates under this new condition?`;

				inventionOpportunities.push({
					nodeId: prop.id,
					name: prop.name,
					chainId: ch.id,
					perturbedPremises: pert,
					intactCoPremises: intact,
					intactCoPremiseNames: intactNames,
					prompt: opportunityPrompt,
				});
			}
		}

		const sortedPerturbed = [...allPerturbedPremises].sort();
		const sortedIntact = [...allIntactCoPremises].sort();
		const status: "destabilized" | "reconfigured" = hasReconfiguredChain
			? "reconfigured"
			: "destabilized";
		nodeStates[prop.id] = status;

		const intactNamesLabel = sortedIntact.map((id) => byId.get(id)?.name ?? id).join(zh ? "、" : ", ");
		const pertNamesLabel = sortedPerturbed.map((id) => byId.get(id)?.name ?? id).join(zh ? "、" : ", ");

		const explanation =
			status === "reconfigured"
				? zh
					? `第 ${w} 波结构重组：前置条件「${pertNamesLabel}」受扰动，但合取共前提「${intactNamesLabel}」依然存活，原结论「${prop.name}」进入可重构创新区间。`
					: `Wave ${w} reconfiguration: premise(s) "${pertNamesLabel}" shifted, while co-premise(s) "${intactNamesLabel}" remain intact — "${prop.name}" enters a reconfigurable invention regime.`
				: zh
					? `第 ${w} 波失稳动摇：支撑「${prop.name}」的前置前提「${pertNamesLabel}」已失效且无独立存活共前提缓冲，原结论直接动摇。`
					: `Wave ${w} destabilization: supporting premise(s) "${pertNamesLabel}" collapsed with no surviving co-premise buffer, destabilizing "${prop.name}".`;

		impacts.push({
			nodeId: prop.id,
			name: prop.name,
			statement: prop.statement,
			status,
			wave: w,
			viaChainIds: uniqueSorted(viaChainIds),
			perturbedPremises: sortedPerturbed,
			intactCoPremises: sortedIntact,
			explanation,
		});
	}

	impacts.sort((a, b) => a.wave - b.wave || a.nodeId.localeCompare(b.nodeId));
	inventionOpportunities.sort(
		(a, b) => a.nodeId.localeCompare(b.nodeId) || a.chainId.localeCompare(b.chainId),
	);

	const waveBuckets = new Map<number, PerturbedNodeImpact[]>();
	let maxWave = 0;
	let destabilizedCount = 0;
	let reconfiguredCount = 0;

	for (const impact of impacts) {
		if (impact.wave > maxWave) maxWave = impact.wave;
		if (impact.status === "destabilized") destabilizedCount++;
		if (impact.status === "reconfigured") reconfiguredCount++;
		const bucket = waveBuckets.get(impact.wave);
		if (bucket) bucket.push(impact);
		else waveBuckets.set(impact.wave, [impact]);
	}

	const waves: PerturbationWave[] = [...waveBuckets.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([wave, list]) => ({ wave, nodes: list }));

	const unaffectedNodeIds = propositions
		.filter((n) => nodeStates[n.id] === "unaffected")
		.map((n) => n.id)
		.sort();

	// Build concrete, context-grounded suggested follow-up prompts
	const suggestedPrompts: string[] = [];
	if (inventionOpportunities.length > 0) {
		suggestedPrompts.push(inventionOpportunities[0]!.prompt);
	}
	const firstDestabilized = impacts.find((i) => i.status === "destabilized");
	if (firstDestabilized) {
		suggestedPrompts.push(
			zh
				? `如果「${trimmedAssumption}」成立导致「${firstDestabilized.name}」失稳，需要引入什么外部补偿条件才能恢复或替代「${firstDestabilized.name}」的功能？`
				: `If "${trimmedAssumption}" destabilizes "${firstDestabilized.name}", what compensatory mechanism or boundary constraint would restore or replace "${firstDestabilized.name}"?`,
		);
	}
	suggestedPrompts.push(
		zh
			? `在何种真实物理/工程极端工况下，「${targetNode.name}」会自然退化为「${trimmedAssumption}」？此时第 ${maxWave} 波下游会发生什么可观测信号？`
			: `Under what extreme real-world operating regime does "${targetNode.name}" naturally break toward "${trimmedAssumption}", and what observable signature appears at wave ${maxWave}?`,
	);
	if (unaffectedNodeIds.length > 0) {
		const anchorName = byId.get(unaffectedNodeIds[0]!)?.name ?? unaffectedNodeIds[0]!;
		suggestedPrompts.push(
			zh
				? `「${anchorName}」等 ${unaffectedNodeIds.length} 个未受波及命题在「${trimmedAssumption}」下依然成立——能否以它们为守恒锚点重建新的推理链？`
				: `"${anchorName}" and ${unaffectedNodeIds.length - 1} other proposition(s) remain unaffected under "${trimmedAssumption}" — how can they anchor a new derivation path?`,
		);
	}

	return {
		targetNodeId: targetNode.id,
		targetNodeName: targetNode.name,
		assumptionText: trimmedAssumption,
		invertedNode: invertedImpact,
		impacts,
		waves,
		nodeStates,
		inventionOpportunities,
		unaffectedCount: unaffectedNodeIds.length,
		unaffectedNodeIds,
		summary: {
			inverted: 1,
			destabilized: destabilizedCount,
			reconfigured: reconfiguredCount,
			unaffected: unaffectedNodeIds.length,
			maxWave,
		},
		suggestedPrompts,
	};
}
