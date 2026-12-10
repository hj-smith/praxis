/**
 * Three-layer orthogonal knowledge-graph partitioning (pure, browser-safe):
 *   L1 Continent (学科大陆): automatic data-driven clustering over source TF-IDF signatures
 *      and cross-source links (respecting explicit user top-level folders when present).
 *   L2 Plate (主题板块): small sources stay one plate; large sources (> LARGE_SOURCE_THRESHOLD)
 *      are subdivided by deterministic Leiden-style modularity optimization over logical edges
 *      plus local lexical affinity for isolated propositions.
 *   L3 Source (来源视图): provenance birth-session regions.
 *
 * Strictly generic: zero hardcoded subject vocabularies or project names.
 */

import type {
	GraphAnalogyBridge,
	GraphChain,
	GraphContinent,
	GraphEdge,
	GraphNode,
	GraphPlate,
	GraphRegionsPayload,
	GraphSourceRegion,
} from "./contracts/graph.ts";
import { attachImpToCommunities, birthSessionOf, birthSessionPartition } from "./session-clusters.ts";
import type { SourceOrganization } from "./source-organization.ts";
import { tokenize } from "./recall.ts";

export const GRAPH_REGIONS_VERSION = 1;
export const LARGE_SOURCE_THRESHOLD = 45;
const CONTINENT_MERGE_THRESHOLD = 0.17;

export interface RegionLabelCacheEntry {
	label: string;
	namedBy: "model" | "folder" | "source" | "auto";
	members?: string[];
	sourceIds?: string[];
}

export interface RegionLabelCache {
	version?: number;
	fingerprint?: string;
	continents: Record<string, RegionLabelCacheEntry>;
	plates: Record<string, RegionLabelCacheEntry>;
	updatedAt?: string;
}

export interface BuildGraphRegionsInput {
	propositions: readonly GraphNode[];
	chains: readonly GraphChain[];
	logicalEdges: readonly GraphEdge[];
	sessions: Readonly<Record<string, string>>;
	fileSources: Readonly<Record<string, string>>;
	fileSourceNames?: Readonly<Record<string, string>>;
	organization?: SourceOrganization;
	cachedLabels?: RegionLabelCache;
}

export interface LayoutRegionHierarchy {
	id: string;
	plates: Array<{ id: string; members: string[] }>;
}

// Generic function/discourse stop words only — never domain-specific nouns.
const EN_STOP = new Set((
	"a an the and or of to in on at by for from with as is are was were be been being " +
	"it its this that these those which who whose their them they we our you your " +
	"can could may might must will would should has have had does do did " +
	"such than then when where each every any all also into through about over under between " +
	"using used use based show shows shown result results study paper report version section chapter"
).split(" "));

const ZH_STOP = new Set((
	"的 地 得 了 着 过 吗 呢 吧 啊 哦 是 为 和 与 及 或 而 但 把 被 将 由 对 从 向 至 于 以 在 中 内 外 上 下 里 后 前 间 时 等 其 " +
	"这 那 它 他 她 我 你 您 们 此 该 某 每 各 个 种 项 类 所 者 之 并 则 也 都 就 又 再 更 还 仅 只 仍 已 尚 已经 且 使 随 会 按 当 如 " +
	"这个 这类 这种 这些 那个 那些 一个 一些 一种 一般 一定 所有 每个 其中 其余 其他 它们 它的 我们 你们 本身 自身 自己 另一 一份 " +
	"因此 所以 因为 由于 故而 此外 同时 以及 进而 从而 而且 然而 而是 但是 不过 例如 比如 即使 如果 假如 只要 只有 并且 还是 及其 " +
	"当中 之间 之中 以内 之外 以下 以上 相应 相关 有关 关于 方面 情况 条件 意义 基于 通过 按照 根据 对于 针对 给出 " +
	"可 可以 能够 需要 必须 应该 可能 想要 用于 用来 进行 表示 表明 说明 反映 存在 形成 产生 具有 导致 造成 影响 性的 " +
	"关系 结果 作用 特点 特征 方式 方法 步骤 过程 机制 调控 系统 效应 变化 程度 水平 趋势 参数 体系 类型 理论 报告 合订本 问题 分析 " +
	"增加 减少 不变 保持 直接 间接 固定 对应 必然 成立 抵消 转移 同步 反向 相同 不同 一致 大小 高低 多少 主要 具体 实际 外部 内部 整体 部分 等于 大于 小于 高于 低于"
).split(" "));

const zhSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

function isSubstantiveTerm(term: string): boolean {
	if (!term) return false;
	if (/^\p{Script=Han}$/u.test(term)) return false;
	if (/^[a-z0-9]$/i.test(term)) return false;
	if (/^[+-]?\d/.test(term)) return false;
	return true;
}

export function extractRegionTerms(text: string): string[] {
	const zh: string[] = [];
	const other = text.normalize("NFKC").replace(/\p{Script=Han}+/gu, (span) => {
		for (const { segment } of zhSegmenter.segment(span)) {
			if (!ZH_STOP.has(segment) && isSubstantiveTerm(segment)) zh.push(segment);
		}
		return " ";
	});
	const latin = tokenize(other).filter((w) => !EN_STOP.has(w) && isSubstantiveTerm(w));
	return [...zh, ...latin];
}

function fnv1aHex(input: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

function cleanSourceLabel(raw: string): string {
	return raw
		.replace(/\s*[·•]\s*第\s*\d+\s*\/\s*\d+\s*步\s*$/u, "")
		.replace(/\s*\(\d+\)\s*$/u, "")
		.replace(/\.(html?|md|markdown|txt|pdf|docx?)$/i, "")
		.replace(/[_]+/g, " ")
		.replace(/\s+/g, " ")
		.trim() || raw;
}

function normalizeVector(counts: ReadonlyMap<string, number>, idf: (t: string) => number, limit?: number): Map<string, number> {
	const entries = [...counts.entries()].map(([t, c]): [string, number] => [t, (1 + Math.log(c)) * idf(t)]);
	entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
	const picked = limit === undefined ? entries : entries.slice(0, limit);
	let norm2 = 0;
	for (const [, w] of picked) norm2 += w * w;
	const norm = Math.sqrt(norm2);
	if (norm === 0) return new Map();
	return new Map(picked.map(([t, w]) => [t, w / norm]));
}

function cosineSim(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
	if (a.size === 0 || b.size === 0) return 0;
	const [small, large] = a.size <= b.size ? [a, b] : [b, a];
	let sum = 0;
	for (const [t, w] of small) {
		const o = large.get(t);
		if (o !== undefined) sum += w * o;
	}
	return sum;
}

function asymmetricContainment(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let sumA = 0;
	let sumB = 0;
	let sharedA = 0;
	let sharedB = 0;
	for (const [t, w] of a) {
		sumA += w;
		if (b.has(t)) sharedA += w;
	}
	for (const [t, w] of b) {
		sumB += w;
		if (a.has(t)) sharedB += w;
	}
	return Math.max(sumA > 0 ? sharedA / sumA : 0, sumB > 0 ? sharedB / sumB : 0);
}

const CONTINENT_HUES = [208, 34, 148, 282, 12, 178, 326, 84, 242, 52];

function continentHueAt(index: number): number {
	if (index < CONTINENT_HUES.length) return CONTINENT_HUES[index]!;
	return Math.round((CONTINENT_HUES[0]! + index * 137.508) % 360);
}

function plateHueFor(baseHue: number, index: number, total: number): number {
	if (total <= 1) return baseHue;
	const spread = Math.min(54, Math.max(20, (total - 1) * 11));
	const offset = -spread / 2 + (spread * index) / (total - 1);
	return ((Math.round(baseHue + offset) % 360) + 360) % 360;
}

const CACHE_REUSE_JACCARD = 0.7;
const FALLBACK_LABEL_MAX_CHARS = 10;

function jaccardOverlap(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
	if (a.length === 0 || b.length === 0) return 0;
	const setA = new Set(a);
	let inter = 0;
	for (const item of b) if (setA.has(item)) inter++;
	const union = setA.size + b.length - inter;
	return union === 0 ? 0 : inter / union;
}

/** Validate and normalize a model-generated region label. Rejects raw IDs and keyword-pair concatenations. */
export function sanitizeRegionLabel(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/^[「『《【"'`(\[]+|[」』》】"'`)\]]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const length = [...cleaned].length;
	if (length < 2 || length > 60) return "";
	if (/[·•|｜]/.test(cleaned)) return "";
	if (/^(?:cont|plate|src|chat|arg|n)_/i.test(cleaned)) return "";
	return cleaned;
}

function truncateFallbackLabel(raw: string, maxChars = FALLBACK_LABEL_MAX_CHARS): string {
	let cleaned = raw
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^[「『《【"'`]+|[」』》】"'`]+$/g, "")
		.trim();
	if (/[·•]/.test(cleaned)) {
		const head = cleaned.split(/[·•]/)[0]?.trim() ?? "";
		cleaned = head.length >= 2 ? head : cleaned.replace(/\s*[·•]\s*/g, " ").trim();
	}
	cleaned = cleaned.replace(/[，。、；：！？.,;:!?—\-（(\[]+$/u, "").trim();
	if (!cleaned) return "";
	const chars = Array.from(cleaned);
	if (chars.length <= maxChars) return cleaned;
	const sliced = chars
		.slice(0, Math.max(2, maxChars - 1))
		.join("")
		.replace(/[，。、；：！？.,;:!?—\-（(\[\s]+$/u, "");
	return `${sliced || chars.slice(0, maxChars - 1).join("")}…`;
}

/** Fallback label when the model is temporarily unavailable: pick the single most structurally
 *  central proposition title inside the region and truncate cleanly (never concatenate keyword pairs). */
export function representativePropositionFallback(
	memberIds: readonly string[],
	propById: ReadonlyMap<string, GraphNode>,
	logicalEdges: readonly GraphEdge[],
	sourceFallback?: string,
): string {
	const propIds = memberIds.filter((id) => !id.startsWith("arg_") && propById.has(id));
	if (propIds.length > 0) {
		const memberSet = new Set(propIds);
		const internalDeg = new Map<string, number>();
		const totalDeg = new Map<string, number>();
		for (const edge of logicalEdges) {
			const hasFrom = memberSet.has(edge.from);
			const hasTo = memberSet.has(edge.to);
			if (hasFrom) totalDeg.set(edge.from, (totalDeg.get(edge.from) ?? 0) + 1);
			if (hasTo) totalDeg.set(edge.to, (totalDeg.get(edge.to) ?? 0) + 1);
			if (hasFrom && hasTo) {
				internalDeg.set(edge.from, (internalDeg.get(edge.from) ?? 0) + 1);
				internalDeg.set(edge.to, (internalDeg.get(edge.to) ?? 0) + 1);
			}
		}
		const ranked = [...propIds].sort((a, b) => {
			const intDiff = (internalDeg.get(b) ?? 0) - (internalDeg.get(a) ?? 0);
			if (intDiff !== 0) return intDiff;
			const totDiff = (totalDeg.get(b) ?? 0) - (totalDeg.get(a) ?? 0);
			if (totDiff !== 0) return totDiff;
			const nameA = propById.get(a)!.name.trim();
			const nameB = propById.get(b)!.name.trim();
			const validA = nameA.length >= 2 && !/^(?:cont|plate|src|chat|arg|n)_/i.test(nameA) ? 1 : 0;
			const validB = nameB.length >= 2 && !/^(?:cont|plate|src|chat|arg|n)_/i.test(nameB) ? 1 : 0;
			if (validB !== validA) return validB - validA;
			return a < b ? -1 : 1;
		});
		for (const id of ranked) {
			const candidate = truncateFallbackLabel(propById.get(id)!.name);
			if (candidate) return candidate;
		}
	}
	if (sourceFallback) {
		const fromSource = truncateFallbackLabel(cleanSourceLabel(sourceFallback));
		if (fromSource) return fromSource;
	}
	return "知识区域";
}

function lookupCachedLabel(
	cache: Record<string, RegionLabelCacheEntry> | undefined,
	id: string,
	members: readonly string[],
	sourceIds?: readonly string[],
): (RegionLabelCacheEntry & { namedBy: "model" }) | undefined {
	if (!cache) return undefined;
	const propMembers = members.filter((m) => !m.startsWith("arg_"));
	const exact = cache[id];
	if (exact && exact.namedBy === "model") {
		const label = sanitizeRegionLabel(exact.label);
		if (label) {
			const cachedMembers = exact.members?.filter((m) => !m.startsWith("arg_"));
			if (!cachedMembers?.length || jaccardOverlap(propMembers, cachedMembers) >= CACHE_REUSE_JACCARD) {
				return { ...exact, label, namedBy: "model" };
			}
		}
	}
	let best: (RegionLabelCacheEntry & { namedBy: "model" }) | undefined;
	let bestScore = CACHE_REUSE_JACCARD;
	for (const entry of Object.values(cache)) {
		if (entry.namedBy !== "model") continue;
		const label = sanitizeRegionLabel(entry.label ?? "");
		if (!label) continue;
		const cachedMembers = entry.members?.filter((m) => !m.startsWith("arg_"));
		const memberScore = cachedMembers?.length ? jaccardOverlap(propMembers, cachedMembers) : 0;
		const sourceScore = sourceIds?.length && entry.sourceIds?.length
			? jaccardOverlap(sourceIds, entry.sourceIds)
			: 0;
		const score = cachedMembers?.length ? memberScore : sourceScore;
		if (score >= bestScore && (best === undefined || score > bestScore)) {
			bestScore = score;
			best = { ...entry, label, namedBy: "model" };
		}
	}
	return best;
}

/** Resolve top-level folder (if any) for each source from SourceOrganization. */
function topLevelFoldersBySource(org: SourceOrganization | undefined): Map<string, { id: string; name: string }> {
	const result = new Map<string, { id: string; name: string }>();
	if (!org) return result;
	const liveFolders = new Map(org.folders.filter((f) => !f.trashedAt).map((f) => [f.id, f]));
	for (const [sourceId, placement] of Object.entries(org.placements)) {
		if (!placement?.folderId) continue;
		let cur = liveFolders.get(placement.folderId);
		const guard = new Set<string>();
		while (cur?.parentId && liveFolders.has(cur.parentId) && !guard.has(cur.id)) {
			guard.add(cur.id);
			cur = liveFolders.get(cur.parentId);
		}
		if (cur) result.set(sourceId, { id: cur.id, name: cur.name });
	}
	return result;
}

// ─── Leiden-style Modularity Subdivision for Large Sources ──────────────────

interface WeightedAdj {
	neighbors: Map<number, number>;
	degree: number;
}

function connectedComponentsOf(indices: readonly number[], adj: readonly WeightedAdj[]): number[][] {
	const allowed = new Set(indices);
	const visited = new Set<number>();
	const comps: number[][] = [];
	for (const start of indices) {
		if (visited.has(start)) continue;
		const comp: number[] = [];
		const queue = [start];
		visited.add(start);
		for (let q = 0; q < queue.length; q++) {
			const u = queue[q]!;
			comp.push(u);
			for (const v of adj[u]!.neighbors.keys()) {
				if (allowed.has(v) && !visited.has(v)) {
					visited.add(v);
					queue.push(v);
				}
			}
		}
		comps.push(comp);
	}
	return comps;
}

/** Deterministic Leiden-inspired modularity optimization (Local Moving + Connectedness Refinement). */
function runLeidenCommunities(adj: readonly WeightedAdj[], gamma: number): number[][] {
	const n = adj.length;
	if (n === 0) return [];
	let totalWeight = 0;
	for (const entry of adj) totalWeight += entry.degree;
	const twoM = Math.max(1e-9, totalWeight);

	const comm = new Int32Array(n);
	const commWeight = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		comm[i] = i;
		commWeight[i] = adj[i]!.degree;
	}

	// Phase 1: Local greedy modularity moves (deterministic order)
	for (let iter = 0; iter < 25; iter++) {
		let moved = false;
		for (let u = 0; u < n; u++) {
			const ku = adj[u]!.degree;
			if (ku <= 0) continue;
			const oldC = comm[u]!;
			const weightsToComm = new Map<number, number>();
			for (const [v, w] of adj[u]!.neighbors) {
				const cv = comm[v]!;
				weightsToComm.set(cv, (weightsToComm.get(cv) ?? 0) + w);
			}
			commWeight[oldC] = commWeight[oldC]! - ku;
			const oldGain = (weightsToComm.get(oldC) ?? 0) - (gamma * ku * commWeight[oldC]!) / twoM;
			let bestC = oldC;
			let bestGain = oldGain;
			for (const [candC, kIn] of weightsToComm) {
				const gain = kIn - (gamma * ku * commWeight[candC]!) / twoM;
				if (gain > bestGain + 1e-9 || (Math.abs(gain - bestGain) <= 1e-9 && candC < bestC && gain > oldGain + 1e-9)) {
					bestGain = gain;
					bestC = candC;
				}
			}
			comm[u] = bestC;
			commWeight[bestC] = commWeight[bestC]! + ku;
			if (bestC !== oldC) moved = true;
		}
		if (!moved) break;
	}

	// Group by community and refine connected components (Leiden connectedness guarantee)
	const buckets = new Map<number, number[]>();
	for (let i = 0; i < n; i++) {
		const c = comm[i]!;
		const list = buckets.get(c);
		if (list) list.push(i);
		else buckets.set(c, [i]);
	}
	const refined: number[][] = [];
	for (const members of buckets.values()) {
		if (members.length <= 1) {
			refined.push(members);
		} else {
			for (const comp of connectedComponentsOf(members, adj)) refined.push(comp);
		}
	}
	return refined;
}

/** Subdivide a large source into 4..8 coherent topic plates using logical edges + local lexical affinity. */
function subdivideLargeSource(
	sourceNodes: readonly GraphNode[],
	logicalEdges: readonly GraphEdge[],
): Array<{ members: string[]; topics: string[] }> {
	const sortedNodes = [...sourceNodes].sort((a, b) => (a.id < b.id ? -1 : 1));
	const n = sortedNodes.length;
	const idxById = new Map(sortedNodes.map((node, i) => [node.id, i]));

	// Build local TF-IDF vectors for every proposition in this source
	const nodeTermCounts = sortedNodes.map((node) => {
		const counts = new Map<string, number>();
		for (const term of extractRegionTerms(node.name)) counts.set(term, (counts.get(term) ?? 0) + 2);
		for (const term of extractRegionTerms(`${node.statement} ${node.aliases.join(" ")}`)) {
			counts.set(term, (counts.get(term) ?? 0) + 1);
		}
		return counts;
	});
	const df = new Map<string, number>();
	for (const counts of nodeTermCounts) {
		for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
	}
	const localIdf = (t: string) => Math.log(1 + (n + 1) / ((df.get(t) ?? 0) + 0.5));
	const nodeVecs = nodeTermCounts.map((counts) => normalizeVector(counts, localIdf, 40));

	// Build weighted undirected graph: logical edges (weight 3.0) + lexical attachment for low-degree / orphan nodes
	const adj: WeightedAdj[] = Array.from({ length: n }, () => ({ neighbors: new Map(), degree: 0 }));
	const addEdge = (u: number, v: number, w: number) => {
		if (u === v || w <= 0) return;
		const prev = adj[u]!.neighbors.get(v) ?? 0;
		const next = prev + w;
		adj[u]!.neighbors.set(v, next);
		adj[v]!.neighbors.set(u, next);
		adj[u]!.degree += w;
		adj[v]!.degree += w;
	};
	for (const edge of logicalEdges) {
		const u = idxById.get(edge.from);
		const v = idxById.get(edge.to);
		if (u !== undefined && v !== undefined) addEdge(u, v, 3.0);
	}

	// Build inverted index over nodeVecs to attach isolated / tiny-component nodes quickly in O(n * avgPostings)
	const postings = new Map<string, Array<{ idx: number; w: number }>>();
	for (let i = 0; i < n; i++) {
		for (const [t, w] of nodeVecs[i]!) {
			if ((df.get(t) ?? 0) > n * 0.45) continue; // skip ubiquitous source-wide terms
			const list = postings.get(t);
			if (list) list.push({ idx: i, w });
			else postings.set(t, [{ idx: i, w }]);
		}
	}

	const initialComps = connectedComponentsOf(Array.from({ length: n }, (_, i) => i), adj);
	const smallCompNodes = new Set<number>();
	for (const comp of initialComps) {
		if (comp.length <= 4) for (const idx of comp) smallCompNodes.add(idx);
	}
	for (const u of smallCompNodes) {
		const vec = nodeVecs[u]!;
		if (vec.size === 0) continue;
		const scores = new Map<number, number>();
		for (const [t, w] of vec) {
			for (const entry of postings.get(t) ?? []) {
				if (entry.idx === u) continue;
				scores.set(entry.idx, (scores.get(entry.idx) ?? 0) + w * entry.w);
			}
		}
		const top = [...scores.entries()]
			.filter(([, sim]) => sim >= 0.12)
			.sort((a, b) => b[1] - a[1] || a[0] - b[0])
			.slice(0, 3);
		for (const [v, sim] of top) addEdge(u, v, 1.8 * sim);
	}

	// Run Leiden community detection
	let communities = runLeidenCommunities(adj, 1.15);

	// Split any single oversized community (> 42% of source) at higher resolution
	const maxPlateSize = Math.max(24, Math.ceil(n * 0.42));
	const splitResult: number[][] = [];
	for (const comp of communities) {
		if (comp.length > maxPlateSize) {
			const localMap = new Map(comp.map((orig, li) => [orig, li]));
			const subAdj: WeightedAdj[] = comp.map((orig) => {
				const neighbors = new Map<number, number>();
				let degree = 0;
				for (const [v, w] of adj[orig]!.neighbors) {
					const lv = localMap.get(v);
					if (lv !== undefined) {
						neighbors.set(lv, w);
						degree += w;
					}
				}
				return { neighbors, degree };
			});
			const subComms = runLeidenCommunities(subAdj, 1.65);
			for (const sub of subComms) splitResult.push(sub.map((li) => comp[li]!));
		} else {
			splitResult.push(comp);
		}
	}
	communities = splitResult;

	// Compute target plate count in [4, 8] scaled gently with sqrt(N)
	const targetPlates = Math.max(4, Math.min(8, Math.round(Math.sqrt(n / 18))));

	// Helper: build centroid TF-IDF vector of a community
	const centroidOf = (members: readonly number[]): Map<string, number> => {
		const bag = new Map<string, number>();
		for (const idx of members) {
			for (const [t, c] of nodeTermCounts[idx]!) bag.set(t, (bag.get(t) ?? 0) + c);
		}
		return normalizeVector(bag, localIdf, 60);
	};

	const edgeWeightBetween = (a: readonly number[], b: readonly number[]): number => {
		const setB = new Set(b);
		let sum = 0;
		for (const u of a) {
			for (const [v, w] of adj[u]!.neighbors) {
				if (setB.has(v)) sum += w;
			}
		}
		return sum;
	};

	// Agglomeratively fold smallest communities into their best-matching partner until <= targetPlates
	// Separate genuine multi-node communities from pure 0-edge orphans first so orphans attach cleanly
	let plates = communities.filter((c) => c.length >= 2);
	const orphans = communities.filter((c) => c.length === 1).flat();

	if (plates.length === 0) {
		plates = [Array.from({ length: n }, (_, i) => i)];
	} else {
		let centroids = plates.map(centroidOf);
		const mergeCap = Math.ceil(n * 0.46);
		while (plates.length > targetPlates) {
			// Pick smallest plate
			let smallIdx = 0;
			for (let i = 1; i < plates.length; i++) {
				if (plates[i]!.length < plates[smallIdx]!.length) smallIdx = i;
			}
			let bestPartner = -1;
			let bestScore = -Infinity;
			for (let j = 0; j < plates.length; j++) {
				if (j === smallIdx) continue;
				const combinedSize = plates[smallIdx]!.length + plates[j]!.length;
				const sizePenalty = combinedSize > mergeCap ? 0.35 : 1;
				const eWeight = edgeWeightBetween(plates[smallIdx]!, plates[j]!);
				const lexSim = cosineSim(centroids[smallIdx]!, centroids[j]!);
				// Prefer merging small fragments into topologically or lexically close plates,
				// slightly balancing size when affinities tie.
				const score = (eWeight * 0.5 + lexSim * 3.0 + 0.01 / Math.sqrt(plates[j]!.length)) * sizePenalty;
				if (score > bestScore) {
					bestScore = score;
					bestPartner = j;
				}
			}
			if (bestPartner < 0) break;
			plates[bestPartner] = [...plates[bestPartner]!, ...plates[smallIdx]!];
			centroids[bestPartner] = centroidOf(plates[bestPartner]!);
			plates.splice(smallIdx, 1);
			centroids.splice(smallIdx, 1);
		}

		// Attach any remaining pure orphans to the lexically closest plate
		for (const u of orphans) {
			const vec = nodeVecs[u]!;
			let bestPlate = 0;
			let bestSim = -1;
			for (let i = 0; i < plates.length; i++) {
				const sim = cosineSim(vec, centroids[i]!);
				if (sim > bestSim || (sim === bestSim && plates[i]!.length < plates[bestPlate]!.length)) {
					bestSim = sim;
					bestPlate = i;
				}
			}
			plates[bestPlate]!.push(u);
		}
	}

	// Sort plates by size desc, deterministic tie-break
	plates.sort((a, b) => b.length - a.length || Math.min(...a) - Math.min(...b));

	// Compute inter-plate discriminative TF-IDF topics (screens out terms shared by every plate in the source)
	const plateBags = plates.map((members) => {
		const bag = new Map<string, number>();
		for (const idx of members) {
			for (const [t, c] of nodeTermCounts[idx]!) bag.set(t, (bag.get(t) ?? 0) + c);
		}
		return bag;
	});
	const plateDf = new Map<string, number>();
	for (const bag of plateBags) {
		for (const t of bag.keys()) plateDf.set(t, (plateDf.get(t) ?? 0) + 1);
	}
	const plateCount = Math.max(1, plates.length);
	const plateIdf = (t: string) => Math.log(1 + (plateCount + 0.5) / ((plateDf.get(t) ?? 0) + 0.5));

	return plates.map((members, i) => {
		const vec = normalizeVector(plateBags[i]!, plateIdf, 6);
		const topics = [...vec.keys()].slice(0, 6);
		return {
			members: members.map((idx) => sortedNodes[idx]!.id).sort(),
			topics,
		};
	});
}

// ─── Main Three-Layer Partition Builder ─────────────────────────────────────

export function computeRegionsFingerprint(
	propositions: readonly GraphNode[],
	chains: readonly GraphChain[],
	organization?: SourceOrganization,
): string {
	const nodePart = propositions.map((n) => `${n.id}:${birthSessionOf(n) ?? ""}`).sort().join("|");
	const chainPart = chains.map((c) => `${c.id}:${c.premises.length}`).sort().join("|");
	const folderPart = organization
		? organization.folders.filter((f) => !f.trashedAt).map((f) => `${f.id}:${f.name}:${f.parentId ?? ""}`).sort().join("|")
			+ "::"
			+ Object.entries(organization.placements).map(([k, v]) => `${k}:${v.folderId ?? ""}:${v.name ?? ""}`).sort().join("|")
		: "";
	return fnv1aHex(`${GRAPH_REGIONS_VERSION}#${nodePart}#${chainPart}#${folderPart}`);
}

export function buildGraphRegions(input: BuildGraphRegionsInput): GraphRegionsPayload {
	const { propositions, chains, logicalEdges, sessions, fileSources, fileSourceNames, organization, cachedLabels } = input;
	const fingerprint = computeRegionsFingerprint(propositions, chains, organization);
	if (propositions.length === 0) {
		return { version: GRAPH_REGIONS_VERSION, fingerprint, continents: [], plates: [], sources: [] };
	}

	const birthGroups = birthSessionPartition(propositions);
	const propById = new Map(propositions.map((n) => [n.id, n]));
	const birthOf = new Map(propositions.map((n) => [n.id, birthSessionOf(n)]));

	const sourceRawLabel = (id: string): string => {
		const placedName = organization?.placements[id]?.name;
		if (placedName) return placedName;
		if (sessions[id]) return sessions[id]!;
		if (fileSourceNames?.[id]) return fileSourceNames[id]!;
		if (fileSources[id]) {
			const parts = fileSources[id]!.split(/[\\/]/);
			return parts[parts.length - 1] || id;
		}
		return id;
	};

	const sourceKind = (id: string): "chat" | "file" => (Object.hasOwn(fileSources, id) ? "file" : "chat");

	// 1. Build full substantive TF-IDF vectors per birth source (untruncated for accurate containment)
	const sourceTermCounts = new Map<string, Map<string, number>>();
	for (const group of birthGroups) {
		const bag = new Map<string, number>();
		for (const term of extractRegionTerms(cleanSourceLabel(sourceRawLabel(group.id)))) {
			bag.set(term, (bag.get(term) ?? 0) + 2);
		}
		for (const nodeId of group.members) {
			const node = propById.get(nodeId);
			if (!node) continue;
			const terms = new Set(extractRegionTerms(`${node.name} ${node.name} ${node.statement} ${node.aliases.join(" ")}`));
			for (const term of terms) bag.set(term, (bag.get(term) ?? 0) + 1);
		}
		sourceTermCounts.set(group.id, bag);
	}
	const srcDf = new Map<string, number>();
	for (const bag of sourceTermCounts.values()) {
		for (const t of bag.keys()) srcDf.set(t, (srcDf.get(t) ?? 0) + 1);
	}
	const totalSources = Math.max(1, birthGroups.length);
	const srcIdf = (t: string) => Math.log(1 + (totalSources + 1) / ((srcDf.get(t) ?? 0) + 0.5));
	const sourceVecs = new Map<string, Map<string, number>>();
	const sourceTopics = new Map<string, string[]>();
	for (const [id, bag] of sourceTermCounts) {
		const vec = normalizeVector(bag, srcIdf);
		sourceVecs.set(id, vec);
		sourceTopics.set(id, [...vec.keys()].slice(0, 6));
	}

	// Count cross-source logical edges & shared-provenance nodes
	const crossLinks = new Map<string, number>();
	const pairKey = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
	for (const edge of logicalEdges) {
		const sa = birthOf.get(edge.from);
		const sb = birthOf.get(edge.to);
		if (sa && sb && sa !== sb) {
			const key = pairKey(sa, sb);
			crossLinks.set(key, (crossLinks.get(key) ?? 0) + 1);
		}
	}
	for (const node of propositions) {
		const srcs = [...new Set(node.provenance.map((p) => p.chatId))];
		for (let i = 0; i < srcs.length; i++) {
			for (let j = i + 1; j < srcs.length; j++) {
				const key = pairKey(srcs[i]!, srcs[j]!);
				crossLinks.set(key, (crossLinks.get(key) ?? 0) + 1);
			}
		}
	}

	const groupSizeById = new Map(birthGroups.map((g) => [g.id, g.members.length]));

	// 2. Layer 1: Continents — explicit top-level folders first, then agglomerative clustering
	const folderMap = topLevelFoldersBySource(organization);
	const folderBuckets = new Map<string, { folderId: string; folderName: string; sourceIds: string[] }>();
	const unfiledSourceIds: string[] = [];
	for (const group of birthGroups) {
		const folder = folderMap.get(group.id);
		if (folder) {
			let bucket = folderBuckets.get(folder.id);
			if (!bucket) {
				bucket = { folderId: folder.id, folderName: folder.name, sourceIds: [] };
				folderBuckets.set(folder.id, bucket);
			}
			bucket.sourceIds.push(group.id);
		} else {
			unfiledSourceIds.push(group.id);
		}
	}

	// Centroid-linkage agglomerative clustering over unfiled sources:
	// comparing merged continent centroids handles hub-and-spoke collections
	// (one broad document + several specialized sessions in the same discipline)
	// without pulling unrelated disciplines together.
	const autoClusters: string[][] = unfiledSourceIds.map((id) => [id]);
	const clusterVectors = new WeakMap<readonly string[], Map<string, number>>();
	const clusterVec = (sids: readonly string[]): Map<string, number> => {
		if (sids.length === 1) return sourceVecs.get(sids[0]!) ?? new Map();
		const cached = clusterVectors.get(sids);
		if (cached) return cached;
		const merged = new Map<string, number>();
		for (const sid of sids) {
			for (const [t, c] of sourceTermCounts.get(sid) ?? []) merged.set(t, (merged.get(t) ?? 0) + c);
		}
		const vector = normalizeVector(merged, srcIdf);
		clusterVectors.set(sids, vector);
		return vector;
	};
	// Merging replaces one member array and removes the other, so scores for surviving pairs stay valid.
	const affinities = new WeakMap<readonly string[], WeakMap<readonly string[], number>>();
	const clusterAffinity = (aIds: readonly string[], bIds: readonly string[]): number => {
		let scores = affinities.get(aIds);
		if (!scores) affinities.set(aIds, scores = new WeakMap());
		const cached = scores.get(bIds);
		if (cached !== undefined) return cached;
		const va = clusterVec(aIds);
		const vb = clusterVec(bIds);
		const cos = cosineSim(va, vb);
		const contain = asymmetricContainment(va, vb);
		let links = 0;
		let sizeA = 0;
		let sizeB = 0;
		for (const sa of aIds) sizeA += groupSizeById.get(sa) ?? 0;
		for (const sb of bIds) sizeB += groupSizeById.get(sb) ?? 0;
		for (const sa of aIds) for (const sb of bIds) links += crossLinks.get(pairKey(sa, sb)) ?? 0;
		const linkBonus = Math.min(0.45, (links / Math.max(1, Math.min(sizeA, sizeB))) * 1.5);
		const score = 0.65 * cos + 0.35 * contain * Math.min(1, cos / 0.08) + linkBonus;
		scores.set(bIds, score);
		return score;
	};
	while (autoClusters.length > 1) {
		let bestI = -1;
		let bestJ = -1;
		let bestScore = -1;
		for (let i = 0; i < autoClusters.length; i++) {
			for (let j = i + 1; j < autoClusters.length; j++) {
				const score = clusterAffinity(autoClusters[i]!, autoClusters[j]!);
				if (score >= CONTINENT_MERGE_THRESHOLD && score > bestScore) {
					bestScore = score;
					bestI = i;
					bestJ = j;
				}
			}
		}
		if (bestI < 0 || bestJ < 0) break;
		autoClusters[bestI] = [...autoClusters[bestI]!, ...autoClusters[bestJ]!];
		autoClusters.splice(bestJ, 1);
	}

	interface RawContinent {
		id: string;
		sourceIds: string[];
		folderName?: string;
		propMembers: string[];
	}
	const rawContinents: RawContinent[] = [];
	const groupMembersById = new Map(birthGroups.map((g) => [g.id, g.members]));

	for (const bucket of folderBuckets.values()) {
		const sourceIds = [...bucket.sourceIds].sort();
		const propMembers = sourceIds.flatMap((id) => groupMembersById.get(id) ?? []).sort();
		rawContinents.push({ id: `folder:${bucket.folderId}`, sourceIds, folderName: bucket.folderName, propMembers });
	}
	for (const clusterSources of autoClusters) {
		const sourceIds = [...clusterSources].sort();
		const propMembers = sourceIds.flatMap((id) => groupMembersById.get(id) ?? []).sort();
		rawContinents.push({ id: `cont_${fnv1aHex(sourceIds.join("|"))}`, sourceIds, propMembers });
	}

	// Include any unclustered (no provenance) propositions in a fallback continent only if needed
	const coveredProps = new Set(rawContinents.flatMap((c) => c.propMembers));
	const strayProps = propositions.filter((p) => !coveredProps.has(p.id)).map((p) => p.id).sort();
	if (strayProps.length > 0) {
		rawContinents.push({ id: "cont_unassigned", sourceIds: [], propMembers: strayProps });
	}

	rawContinents.sort((a, b) => b.propMembers.length - a.propMembers.length || (a.id < b.id ? -1 : 1));

	// Compute continent-level discriminative topics
	const continentBags = rawContinents.map((cont) => {
		const bag = new Map<string, number>();
		for (const sid of cont.sourceIds) {
			for (const [t, c] of sourceTermCounts.get(sid) ?? []) bag.set(t, (bag.get(t) ?? 0) + c);
		}
		return bag;
	});
	const contDf = new Map<string, number>();
	for (const bag of continentBags) {
		for (const t of bag.keys()) contDf.set(t, (contDf.get(t) ?? 0) + 1);
	}
	const contCount = Math.max(1, rawContinents.length);
	const contIdf = (t: string) => Math.log(1 + (contCount + 0.5) / ((contDf.get(t) ?? 0) + 0.5));

	const continents: GraphContinent[] = [];
	const plates: GraphPlate[] = [];
	const sourceContinent = new Map<string, string>();
	const propPlate = new Map<string, string>();

	rawContinents.forEach((raw, ci) => {
		const hue = continentHueAt(ci);
		const topics = [...normalizeVector(continentBags[ci]!, contIdf, 6).keys()].slice(0, 6);
		let label: string;
		let namedBy: GraphContinent["namedBy"];
		if (raw.folderName) {
			label = raw.folderName;
			namedBy = "folder";
		} else {
			const cached = lookupCachedLabel(cachedLabels?.continents, raw.id, raw.propMembers, raw.sourceIds);
			if (cached) {
				label = cached.label;
				namedBy = cached.namedBy;
			} else {
				const sourceHint = raw.sourceIds[0] ? sourceRawLabel(raw.sourceIds[0]) : undefined;
				label = representativePropositionFallback(raw.propMembers, propById, logicalEdges, sourceHint);
				namedBy = "auto";
			}
		}

		const continentPlates: GraphPlate[] = [];
		const sortedSources = [...raw.sourceIds].sort(
			(a, b) => (groupSizeById.get(b) ?? 0) - (groupSizeById.get(a) ?? 0) || (a < b ? -1 : 1),
		);

		for (const sid of sortedSources) {
			sourceContinent.set(sid, raw.id);
			const memberIds = groupMembersById.get(sid) ?? [];
			if (memberIds.length === 0) continue;
			if (memberIds.length > LARGE_SOURCE_THRESHOLD) {
				const sourceNodes = memberIds.flatMap((id) => {
					const n = propById.get(id);
					return n ? [n] : [];
				});
				const subPlates = subdivideLargeSource(sourceNodes, logicalEdges);
				subPlates.forEach((sub) => {
					const plateId = `plate_${sid}_${fnv1aHex(sub.members.slice(0, 6).join("|") + "|" + sub.topics.slice(0, 3).join("|"))}`;
					const cached = lookupCachedLabel(cachedLabels?.plates, plateId, sub.members);
					const fallbackLabel = representativePropositionFallback(
						sub.members,
						propById,
						logicalEdges,
						sourceRawLabel(sid),
					);
					continentPlates.push({
						id: plateId,
						continentId: raw.id,
						sourceId: sid,
						label: cached?.label ?? fallbackLabel,
						members: [...sub.members],
						topics: sub.topics,
						hue,
						subdivided: true,
						namedBy: cached?.namedBy ?? "auto",
					});
				});
			} else {
				const plateId = `plate_${sid}`;
				const cached = lookupCachedLabel(cachedLabels?.plates, plateId, memberIds);
				const fallbackLabel = representativePropositionFallback(
					memberIds,
					propById,
					logicalEdges,
					sourceRawLabel(sid),
				);
				continentPlates.push({
					id: plateId,
					continentId: raw.id,
					sourceId: sid,
					label: cached?.label ?? fallbackLabel,
					members: [...memberIds],
					topics: sourceTopics.get(sid) ?? [],
					hue,
					subdivided: false,
					namedBy: cached?.namedBy ?? "auto",
				});
			}
		}

		// Fallback plate for stray propositions with no provenance
		if (raw.id === "cont_unassigned" && raw.propMembers.length > 0) {
			const cached = lookupCachedLabel(cachedLabels?.plates, "plate_unassigned", raw.propMembers);
			const fallbackLabel = representativePropositionFallback(raw.propMembers, propById, logicalEdges);
			continentPlates.push({
				id: "plate_unassigned",
				continentId: raw.id,
				sourceId: "",
				label: cached?.label ?? fallbackLabel,
				members: [...raw.propMembers],
				topics: [],
				hue,
				subdivided: false,
				namedBy: cached?.namedBy ?? "auto",
			});
		}

		// Assign harmonized hues within this continent
		continentPlates.forEach((plate, pi) => {
			plate.hue = plateHueFor(hue, pi, continentPlates.length);
			for (const memberId of plate.members) propPlate.set(memberId, plate.id);
		});

		plates.push(...continentPlates);
		continents.push({
			id: raw.id,
			label,
			sourceIds: sortedSources,
			plateIds: continentPlates.map((p) => p.id),
			members: [...raw.propMembers],
			topics,
			hue,
			namedBy,
		});
	});

	// Attach EVERY multi-premise arg_ implication node to a real plate & continent:
	// majority vote across premises; tie-break by conclusion's plate, then largest/first winning plate.
	// Never falls back to raw chatId (which would miss plateById and strand arg_ nodes outside the map).
	const plateById = new Map(plates.map((p) => [p.id, p]));
	const continentById = new Map(continents.map((c) => [c.id, c]));
	const liveProps = new Set(propositions.map((n) => n.id));
	for (const chain of chains) {
		if (chain.premises.length < 2) continue;
		if (!liveProps.has(chain.conclusion) || !chain.premises.every((p) => liveProps.has(p))) continue;
		const counts = new Map<string, number>();
		for (const premise of chain.premises) {
			const pid = propPlate.get(premise);
			if (pid) counts.set(pid, (counts.get(pid) ?? 0) + 1);
		}
		let plateId: string | undefined;
		if (counts.size > 0) {
			let max = 0;
			for (const c of counts.values()) if (c > max) max = c;
			const winners = [...counts.entries()].filter(([, c]) => c === max).map(([id]) => id);
			if (winners.length === 1) {
				plateId = winners[0];
			} else {
				const concPlate = propPlate.get(chain.conclusion);
				plateId = concPlate && winners.includes(concPlate)
					? concPlate
					: winners.sort(
						(a, b) => (plateById.get(b)?.members.length ?? 0) - (plateById.get(a)?.members.length ?? 0) || (a < b ? -1 : 1),
					)[0];
			}
		} else {
			plateId = propPlate.get(chain.conclusion);
		}
		const plate = plateId ? plateById.get(plateId) : undefined;
		if (plate) {
			plate.members.push(chain.id);
			continentById.get(plate.continentId)?.members.push(chain.id);
		}
	}
	for (const plate of plates) plate.members.sort();
	for (const cont of continents) cont.members.sort();

	// 3. Layer 3: Source regions (birth-session view)
	const sourceClusters = birthGroups.map((group) => ({ id: group.id, members: [...group.members] }));
	attachImpToCommunities(sourceClusters, propositions, chains);
	const sources: GraphSourceRegion[] = sourceClusters.map((cluster, idx) => {
		const continentId = sourceContinent.get(cluster.id) ?? continents[0]?.id ?? "cont_unassigned";
		const contHue = continentById.get(continentId)?.hue ?? continentHueAt(idx);
		return {
			id: cluster.id,
			continentId,
			label: cleanSourceLabel(sourceRawLabel(cluster.id)),
			kind: sourceKind(cluster.id),
			members: cluster.members,
			hue: plateHueFor(contHue, idx, Math.max(1, sourceClusters.length)),
		};
	});

	return {
		version: GRAPH_REGIONS_VERSION,
		fingerprint,
		continents,
		plates,
		sources,
	};
}

export function regionHierarchyForLayout(regions: GraphRegionsPayload): LayoutRegionHierarchy[] {
	const plateById = new Map(regions.plates.map((p) => [p.id, p]));
	return regions.continents.map((cont) => ({
		id: cont.id,
		plates: cont.plateIds
			.map((pid) => plateById.get(pid))
			.filter((p): p is GraphPlate => p !== undefined && p.members.length > 0)
			.map((p) => ({ id: p.id, members: p.members })),
	})).filter((c) => c.plates.length > 0);
}

export function continentByNodeId(regions: GraphRegionsPayload | undefined): Map<string, GraphContinent> {
	const map = new Map<string, GraphContinent>();
	if (!regions) return map;
	for (const cont of regions.continents) {
		for (const id of cont.members) if (!map.has(id)) map.set(id, cont);
	}
	return map;
}

export function plateByNodeId(regions: GraphRegionsPayload | undefined): Map<string, GraphPlate> {
	const map = new Map<string, GraphPlate>();
	if (!regions) return map;
	for (const plate of regions.plates) {
		for (const id of plate.members) if (!map.has(id)) map.set(id, plate);
	}
	return map;
}

export function filterValidAnalogies(
	analogies: readonly GraphAnalogyBridge[],
	liveNodeIds: ReadonlySet<string>,
	regions?: GraphRegionsPayload,
): GraphAnalogyBridge[] {
	const contOf = continentByNodeId(regions);
	const seen = new Set<string>();
	const out: GraphAnalogyBridge[] = [];
	for (const bridge of analogies) {
		if (!bridge.from || !bridge.to || bridge.from === bridge.to) continue;
		if (!liveNodeIds.has(bridge.from) || !liveNodeIds.has(bridge.to)) continue;
		const ca = contOf.get(bridge.from);
		const cb = contOf.get(bridge.to);
		if (seen.has(bridge.id)) continue;
		seen.add(bridge.id);
		out.push({
			...bridge,
			fromContinentId: regions ? ca?.id : bridge.fromContinentId,
			toContinentId: regions ? cb?.id : bridge.toContinentId,
		});
	}
	return out;
}
