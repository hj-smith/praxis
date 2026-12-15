import type { GraphNode } from "./contracts/graph.ts";
import { tokenize } from "./recall.ts";

/** Retrieval only: scores rank lexical candidates, never decide identity. */
export interface CandidateProposition {
	id: string;
	name: string;
	statement: string;
	aliases: readonly string[];
}

export interface CandidateRequest {
	id: string;
	hints?: readonly string[];
	offset?: number;
}

export interface CandidateBatch {
	matches: Array<{
		propositionId: string;
		candidateIds: string[];
		offset: number;
		totalCandidates: number;
		hasMore: boolean;
		nextOffset: number | null;
	}>;
	candidates: Array<{
		id: string;
		name: string;
		statement: string;
		matchedAliases: string[];
		sessions: string[];
	}>;
}

export const CANDIDATE_PAGE_SIZE = 8;

// Keep negation and domain vocabulary. Remove discourse words that carry
// little evidence that two statements express the same proposition.
const STOP_WORDS = new Set((
	"a an the and or of to in on at by for from with as is are was were be been being " +
	"it its this that these those which who whose their them they we our you your " +
	"can could may might must will would should has have had does do did " +
	"such than then when where each every any all also into through"
).split(" "));

const CHINESE_STOP_WORDS = new Set((
	"的 地 得 了 着 过 吗 呢 吧 啊 哦 是 为 和 与 及 或 而 但 把 被 将 由 对 从 向 至 于 以 在 中 内 外 上 下 里 后 前 间 时 等 其 " +
	"这 那 它 他 她 我 你 您 们 此 该 某 每 各 个 种 项 类 所 者 之 并 则 也 都 就 又 再 更 还 仅 只 仍 已 尚 已经 且 使 随 会 按 当 如 " +
	"这个 这类 这种 这些 那个 那些 一个 一些 一种 一般 一定 所有 每个 其中 其余 其他 它们 它的 我们 你们 本身 自身 自己 另一 一份 " +
	"因此 所以 因为 由于 故而 此外 同时 以及 进而 从而 而且 然而 而是 但是 不过 例如 比如 即使 如果 假如 只要 只有 并且 还是 及其 " +
	"当中 之间 之中 以内 之外 以下 以上 相应 相关 有关 关于 方面 情况 条件 意义 基于 通过 按照 根据 对于 针对 给出 " +
	"可 可以 能够 需要 必须 应该 可能 想要 用于 用来 进行 表示 表明 说明 反映 存在 形成 产生 具有 导致 造成 影响 性的 " +
	"关系 结果 作用 特点 特征 方式 方法 步骤 过程 机制 调控 系统 效应 变化 程度 水平 趋势 参数 体系 类型 " +
	"增加 减少 不变 保持 直接 间接 固定 对应 必然 成立 抵消 转移 同步 反向 相同 不同 一致 大小 高低 多少 主要 具体 实际 外部 内部 整体 部分 等于 大于 小于 高于 低于"
).split(" "));
const chineseWords = new Intl.Segmenter("zh", { granularity: "word" });

function words(text: string): string[] {
	const chinese: string[] = [];
	const other = text.normalize("NFKC").replace(/\p{Script=Han}+/gu, (span) => {
		for (const { segment } of chineseWords.segment(span)) {
			if (!CHINESE_STOP_WORDS.has(segment)) chinese.push(segment);
		}
		return " ";
	});
	return [...chinese, ...tokenize(other).filter((word) => !STOP_WORDS.has(word))];
}

const SOURCE_SIGNATURE_LIMIT = 80;
const SOURCE_TOPICS_LIMIT = 6;
const LOW_SIMILARITY_THRESHOLD = 0.06;

const isSubstantive = (term: string) => !/^\p{Script=Han}$/u.test(term) && !/^[a-z0-9]$/i.test(term);

export interface CandidateSource { title: string; folder?: string; topics?: string[] }

/** Build source metadata without any hardcoded domain rules. */
export function candidateSource(title: string, folder?: string): CandidateSource {
	return { title, ...(folder ? { folder } : {}) };
}

function normalizedVector(counts: ReadonlyMap<string, number>, idf: (term: string) => number, limit?: number): Map<string, number> {
	const entries = [...counts.entries()].map(([term, count]): [string, number] => [term, (1 + Math.log(count)) * idf(term)]);
	entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	const selected = limit === undefined ? entries : entries.slice(0, limit);
	const norm = Math.hypot(...selected.map(([, weight]) => weight));
	if (norm === 0) return new Map();
	return new Map(selected.map(([term, weight]) => [term, weight / norm]));
}

function cosineSimilarity(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
	if (a.size === 0 || b.size === 0) return 0;
	const [small, large] = a.size <= b.size ? [a, b] : [b, a];
	let sum = 0;
	for (const [term, weight] of small) {
		const other = large.get(term);
		if (other !== undefined) sum += weight * other;
	}
	return sum;
}

/** Build per-source TF-IDF topic signatures automatically from existing graph
 *  nodes, source titles/folders, and optional incoming propositions. */
export function buildSourceSignatures(
	nodes: readonly GraphNode[],
	sources?: ReadonlyMap<string, CandidateSource>,
	sourceId?: string,
	incoming?: readonly CandidateProposition[],
) {
	const termCounts = new Map<string, Map<string, number>>();
	const bump = (id: string, text: string, weight: number) => {
		const terms = new Set(words(text).filter(isSubstantive));
		if (terms.size === 0) return;
		let counts = termCounts.get(id);
		if (!counts) {
			counts = new Map();
			termCounts.set(id, counts);
		}
		for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + weight);
	};
	for (const node of nodes) {
		const ids = new Set(node.provenance.map(({ chatId }) => chatId));
		const body = [node.statement, ...node.aliases].join(" ");
		for (const id of ids) {
			bump(id, node.name, 2);
			bump(id, body, 1);
		}
	}
	if (sourceId && incoming?.length) {
		for (const proposition of incoming) {
			bump(sourceId, proposition.name, 2);
			bump(sourceId, [proposition.statement, ...proposition.aliases].join(" "), 1);
		}
	}
	if (sources) {
		for (const [id, meta] of sources) {
			if (meta.title) bump(id, meta.title, 2);
			if (meta.folder) bump(id, meta.folder, 2);
		}
	}
	const df = new Map<string, number>();
	for (const counts of termCounts.values()) {
		for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
	}
	const sourceCount = Math.max(1, termCounts.size);
	const sourceIdf = (term: string) => Math.log(1 + (sourceCount + 1) / ((df.get(term) ?? 0) + 0.5));
	const signatures = new Map<string, Map<string, number>>();
	const topics = new Map<string, string[]>();
	for (const [id, counts] of termCounts) {
		const vector = normalizedVector(counts, sourceIdf, SOURCE_SIGNATURE_LIMIT);
		if (vector.size === 0) continue;
		signatures.set(id, vector);
		topics.set(id, [...vector.keys()].slice(0, SOURCE_TOPICS_LIMIT));
	}
	return { signatures, topics, sourceIdf };
}

const comparable = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, "");

interface TextIndex {
	terms: Map<string, number>;
	length: number;
	alias?: string;
}

function indexText(text: string, alias?: string): TextIndex {
	const tokens = words(text);
	const terms = new Map<string, number>();
	for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + 1);
	return { terms, length: tokens.length, alias };
}

/** One immutable, in-memory index per audit. Each canonical/alias phrasing is
 * scored separately so a node is not penalized for accumulating many aliases.
 * Document frequency counts NODES, not aliases; repeated phrasings cannot
 * inflate a term's frequency or produce duplicate candidates.
 *
 * BM25 uses the standard k1=1.2, b=0.75. Query words are a union (not an exact
 * phrase or an AND condition). Hints add vocabulary to the actual proposition;
 * they never replace it. There is no network, embedding model, persistent cache,
 * equivalence threshold, or cross-call "already seen" filtering.
 */
export function createPropositionCandidateSearch(
	nodes: readonly GraphNode[],
	sourceId?: string,
	sources?: ReadonlyMap<string, CandidateSource>,
	incoming?: readonly CandidateProposition[],
) {
	const source = sourceId === undefined ? undefined : sources?.get(sourceId);
	const { signatures, sourceIdf } = buildSourceSignatures(nodes, sources, sourceId, incoming);
	const currentSignature = sourceId === undefined ? undefined : signatures.get(sourceId);
	const indexed = nodes.map((node) => {
		const provenanceIds = [...new Set(node.provenance.map(({ chatId }) => chatId))];
		const sameSource = sourceId !== undefined && provenanceIds.includes(sourceId);
		const sameFolder = !sameSource && source?.folder !== undefined && provenanceIds.some((id) => sources?.get(id)?.folder === source.folder);
		const nodeSignatures = provenanceIds.flatMap((id) => {
			const sig = signatures.get(id);
			return sig ? [sig] : [];
		});
		const sourceSimilarity = currentSignature && nodeSignatures.length > 0
			? Math.max(...nodeSignatures.map((sig) => cosineSimilarity(currentSignature, sig)))
			: 0;
		return {
			node, sameSource, sameFolder, nodeSignatures, sourceSimilarity,
			texts: [
				indexText(`${node.name} ${node.statement}`),
				...[...new Set(node.aliases)].filter((alias) => alias !== node.statement)
					.map((alias) => indexText(`${node.name} ${alias}`, alias)),
			],
		};
	});
	const frequency = new Map<string, number>();
	let totalLength = 0;
	let textCount = 0;
	for (const entry of indexed) {
		const nodeTerms = new Set<string>();
		for (const text of entry.texts) {
			totalLength += text.length;
			textCount++;
			for (const term of text.terms.keys()) nodeTerms.add(term);
		}
		for (const term of nodeTerms) frequency.set(term, (frequency.get(term) ?? 0) + 1);
	}
	const averageLength = totalLength / textCount || 1;
	const idf = (term: string) => {
		const df = frequency.get(term) ?? 0;
		return Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5));
	};

	return (proposition: CandidateProposition, hints: readonly string[] = []) => {
		const queryWordList = words([proposition.name, proposition.statement, ...proposition.aliases, ...hints].join(" "));
		const query = new Set(queryWordList);
		const queryTerms = [...query].map((term) => ({ term, weight: idf(term), substantive: isSubstantive(term) }));
		const queryWeight = queryTerms.reduce((sum, { weight, substantive }) => sum + (substantive ? weight : 0), 0);
		const queryCounts = new Map<string, number>();
		for (const term of queryWordList) {
			if (isSubstantive(term)) queryCounts.set(term, (queryCounts.get(term) ?? 0) + 1);
		}
		const queryVector = normalizedVector(queryCounts, sourceIdf);
		const wording = new Set([proposition.statement, ...proposition.aliases].map(comparable).filter(Boolean));
		const queryName = comparable(proposition.name);
		const hits: Array<{ node: GraphNode; score: number; matchedAlias?: string }> = [];
		for (const { node, sameSource, sameFolder, nodeSignatures, sourceSimilarity, texts } of indexed) {
			let sourceWeight = 1;
			let lowSimilarity = false;
			if (sameSource) {
				sourceWeight = 1.4;
			} else if (sameFolder) {
				sourceWeight = 1.15;
			} else if (sourceId !== undefined && nodeSignatures.length > 0 && queryWeight > 0) {
				const propSimilarity = Math.max(...nodeSignatures.map((sig) => cosineSimilarity(queryVector, sig)));
				const similarity = Math.max(propSimilarity, sourceSimilarity);
				if (similarity < LOW_SIMILARITY_THRESHOLD) {
					lowSimilarity = true;
					sourceWeight = 0.65;
				}
			}
			const sharedWording = lowSimilarity && (
				(queryName.length > 0 && comparable(node.name) === queryName) ||
				[node.statement, ...node.aliases].some((text) => wording.has(comparable(text)))
			);
			let bestScore = 0;
			let matchedAlias: string | undefined;
			for (const text of texts) {
				let score = 0;
				let sharedTerms = 0;
				let sharedWeight = 0;
				for (const { term, weight, substantive } of queryTerms) {
					const tf = text.terms.get(term) ?? 0;
					if (tf === 0) continue;
					if (substantive) {
						sharedTerms++;
						sharedWeight += weight;
					}
					score += weight * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * text.length / averageLength));
				}
				// A cross-source low-similarity candidate needs shared subject vocabulary
				// or the same assertion, even when a page has fewer than eight matches.
				if (lowSimilarity && !sharedWording && (sharedTerms < 3 || sharedWeight < queryWeight * 0.25)) continue;
				if (score > bestScore) {
					bestScore = score;
					// An alias is useful evidence only when its own wording
					// matched, rather than just the repeated canonical name.
					matchedAlias = text.alias && words(text.alias).some((term) => query.has(term)) ? text.alias : undefined;
				}
			}
			if (bestScore > 0) hits.push({ node, score: bestScore * sourceWeight, matchedAlias });
		}
		return hits.sort((a, b) => b.score - a.score || (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0));
	};
}

/** Reject bad ids/offsets before returning any part of a batch. Every call is
 * stateless: repeating a request returns the same page, never a hidden miss. */
export function propositionCandidateBatch(
	search: ReturnType<typeof createPropositionCandidateSearch>,
	propositions: readonly CandidateProposition[],
	requests: readonly CandidateRequest[],
): CandidateBatch {
	// Match mergeFindings: accepted repeated ids refer to their FIRST finding.
	// Searching the last occurrence could return a verdict for another claim.
	const byId = new Map<string, CandidateProposition>();
	for (const proposition of propositions) {
		if (!byId.has(proposition.id)) byId.set(proposition.id, proposition);
	}
	const seen = new Set<string>();
	for (const request of requests) {
		if (!byId.has(request.id)) throw new Error(`Unknown proposition id "${request.id}". Use an id from the proposed findings.`);
		if (seen.has(request.id)) throw new Error(`Repeated proposition id "${request.id}". Combine its hints in one request.`);
		if (!Number.isSafeInteger(request.offset ?? 0) || (request.offset ?? 0) < 0) throw new Error("offset must be a nonnegative safe integer.");
		seen.add(request.id);
	}
	const candidates = new Map<string, CandidateBatch["candidates"][number]>();
	const matches = requests.map((request) => {
		const proposition = byId.get(request.id)!;
		const whole = search(proposition, request.hints);
		const clauses = proposition.statement.split(/[；。]/u).map((clause) => clause.trim())
			.filter((clause) => clause.replace(/\s/g, "").length > 0);
		const byClause = clauses.length >= 2 ? clauses.map((statement) =>
			search({ id: proposition.id, name: "", statement, aliases: [] }, request.hints),
		) : [];
		const ranked = new Map<string, GraphNode>();
		const matchedAliases = new Map<string, Set<string>>();
		const add = ({ node, matchedAlias }: (typeof whole)[number]) => {
			ranked.set(node.id, node);
			if (!matchedAlias) return;
			if (!matchedAliases.has(node.id)) matchedAliases.set(node.id, new Set());
			matchedAliases.get(node.id)!.add(matchedAlias);
		};
		// Give each clause two chances before filling the page with whole-statement hits,
		// then merge all remaining clause and whole-statement hits so later pages remain reachable.
		for (const rank of [0, 1]) {
			for (const hits of byClause) {
				if (hits[rank]) add(hits[rank]);
			}
		}
		for (const hit of whole.slice(0, 4)) add(hit);
		const remaining = [
			...byClause.flatMap((hits) => hits.slice(2)),
			...whole.slice(4),
		].sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));
		for (const hit of remaining) add(hit);
		const offset = request.offset ?? 0;
		const page = [...ranked.values()].slice(offset, offset + CANDIDATE_PAGE_SIZE);
		for (const node of page) {
			let candidate = candidates.get(node.id);
			if (!candidate) {
				candidate = {
					id: node.id, name: node.name, statement: node.statement, matchedAliases: [],
					sessions: [...new Set(node.provenance.map((point) => point.chatId))],
				};
				candidates.set(node.id, candidate);
			}
			for (const alias of matchedAliases.get(node.id) ?? []) {
				if (!candidate.matchedAliases.includes(alias)) candidate.matchedAliases.push(alias);
			}
		}
		const hasMore = offset + page.length < ranked.size;
		return {
			propositionId: request.id, candidateIds: page.map((node) => node.id), offset,
			totalCandidates: ranked.size, hasMore, nextOffset: hasMore ? offset + page.length : null,
		};
	});
	return { matches, candidates: [...candidates.values()] };
}
