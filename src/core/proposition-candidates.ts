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

export interface CandidateSource { title: string; domain?: string; folder?: string }

/** Infer a broad subject domain from folder, title, or optional source proposition names. */
export function candidateSource(title: string, folder?: string, sample?: string): CandidateSource {
	const domains = [
		["宏观经济与金融", /央行|量化宽松|货币政策|宏观经济|微观经济|金融|现金流|债券|利率|贴现|资产负债|商业银行|通胀|通货|财政|汇率|收益率|信贷|存款|准备金|贴现率|\b(?:economics?|central bank|quantitative easing|monetary policy|bond market|cash flow|finance)\b/i],
		["材料化学", /(?:^|[^A-Za-z0-9])PANA\s*[-‐‑–—]\s*NA(?:$|[^A-Za-z0-9])|材料化学|聚合|高分子|树脂|环氧|催化|缩合|核磁|(?:^|[^A-Za-z0-9])NMR(?:$|[^A-Za-z0-9])|波谱|分子|反应机理|溶剂|密度泛函|缩聚|凝胶|\b(?:polymer|epoxy|condensation chemistry|catalysis|spectroscopy)\b/i],
		["量子物理", /波函数|量子力学|薛定谔|算符|本征态|轨道|\b(?:wavefunction|quantum mechanics|schrodinger)\b/i],
	] as const;
	const classify = (text: string) => {
		const matched = domains.filter(([, pattern]) => pattern.test(text));
		return matched.length === 1 ? matched[0]![0] : undefined;
	};
	const classifyByScore = (text: string) => {
		const counts = domains.map(([name, pattern]) => {
			const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
			return { name, count: [...text.matchAll(global)].length };
		}).filter(({ count }) => count > 0).sort((a, b) => b.count - a.count);
		if (!counts.length) return undefined;
		if (counts.length === 1 || counts[0]!.count >= counts[1]!.count * 2) return counts[0]!.name;
		return undefined;
	};
	return {
		title,
		folder,
		domain: (folder ? classify(folder) : undefined) ?? classify(title) ?? (sample ? classifyByScore(sample) : undefined),
	};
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
export function createPropositionCandidateSearch(nodes: readonly GraphNode[], sourceId?: string, sources?: ReadonlyMap<string, CandidateSource>) {
	const source = sourceId === undefined ? undefined : sources?.get(sourceId);
	const domain = source?.domain;
	const indexed = nodes.map((node) => {
		const sameSource = node.provenance.some(({ chatId }) => chatId === sourceId);
		const provenance = node.provenance.map(({ chatId }) => sources?.get(chatId));
		const domains = provenance.map((item) => item?.domain);
		const sameDomain = domain !== undefined && domains.includes(domain);
		const sameFolder = source?.folder !== undefined && provenance.some((item) => item?.folder === source.folder);
		const crossDomain = !sameSource && domain !== undefined && domains.length > 0 && domains.every((other) => other !== undefined && other !== domain);
		return {
			node, crossDomain,
			sourceWeight: sameSource ? 1.4 : crossDomain ? 0.65 : sameDomain || sameFolder ? 1.15 : 1,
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
		const query = new Set(words([proposition.name, proposition.statement, ...proposition.aliases, ...hints].join(" ")));
		const queryTerms = [...query].map((term) => ({ term, weight: idf(term), substantive: !/^\p{Script=Han}$/u.test(term) }));
		const queryWeight = queryTerms.reduce((sum, { weight, substantive }) => sum + (substantive ? weight : 0), 0);
		const wording = new Set([proposition.statement, ...proposition.aliases].map(comparable).filter(Boolean));
		const hits: Array<{ node: GraphNode; score: number; matchedAlias?: string }> = [];
		for (const { node, sourceWeight, crossDomain, texts } of indexed) {
			const sharedWording = crossDomain && [node.statement, ...node.aliases].some((text) => wording.has(comparable(text)));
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
				// A cross-domain candidate needs shared subject vocabulary or the
				// same assertion, even when a page has fewer than eight matches.
				if (crossDomain && !sharedWording && (sharedTerms < 3 || sharedWeight < queryWeight * 0.25)) continue;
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
		const hits = search(byId.get(request.id)!, request.hints);
		const offset = request.offset ?? 0;
		const page = hits.slice(offset, offset + CANDIDATE_PAGE_SIZE);
		for (const { node, matchedAlias } of page) {
			let candidate = candidates.get(node.id);
			if (!candidate) {
				candidate = {
					id: node.id, name: node.name, statement: node.statement, matchedAliases: [],
					sessions: [...new Set(node.provenance.map((point) => point.chatId))],
				};
				candidates.set(node.id, candidate);
			}
			if (matchedAlias && !candidate.matchedAliases.includes(matchedAlias)) candidate.matchedAliases.push(matchedAlias);
		}
		const hasMore = offset + page.length < hits.length;
		return {
			propositionId: request.id, candidateIds: page.map((hit) => hit.node.id), offset,
			totalCandidates: hits.length, hasMore, nextOffset: hasMore ? offset + page.length : null,
		};
	});
	return { matches, candidates: [...candidates.values()] };
}
