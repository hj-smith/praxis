export interface RecallDocument {
	kind: "proposition" | "teaching" | "source";
	id: string;
	title: string;
	text: string;
	location?: { filePath: string; page?: number; heading?: string } | { chatId: string; messageId: string };
	groupId?: string;
}

export interface RecallReason {
	code:
		| "match" | "semantic" | "prerequisite" | "consequence" | "cooccur"
		| "bridge" | "expanded" | "evidence" | "weak" | "due";
	detail: string;
}

export interface RecallResult {
	kind: RecallDocument["kind"];
	id: string;
	title: string;
	snippet: string;
	sourceFigures?: string[];
	location?: RecallDocument["location"];
	score: number;
	reasons: RecallReason[];
}

export interface RecallIndex {
	documents: RecallDocument[];
	chains: Array<{ id: string; premises: string[]; conclusion: string }>;
}

export interface RecallFeedback {
	id: string;
	at: string;
	tokens: string[];
}

export interface LibraryFile {
	studySourceId?: string;
	filePath: string;
	mtimeMs: number;
	size: number;
	hash: string;
	status: "ready" | "skipped" | "failed";
	reason?: string;
	chunks: number;
	embedded: number;
}

export interface LibraryRoot {
	id: string;
	path: string;
	addedAt: string;
	sync: boolean;
	extract?: boolean;
	lastScan: string | null;
	status: "idle" | "scanning" | "embedding" | "failed";
	processed: number;
	total: number;
	changed: number;
	files: LibraryFile[];
	error?: string;
}

/** The adapter supplies embeddings; the core never loads or calls a model. */
export interface Embedder {
	embed(texts: string[]): Promise<number[][]>;
}

/** Vectors are supplied by document.id; missing entries have no semantic contribution. */
export interface RecallEmbeddings {
	queryVector: readonly number[];
	documentVectors: Readonly<Record<string, readonly number[]>>;
}

const CJK = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]";
const NUMBER = "[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?";
const UNIT = "(?:°[cfk]|[%‰]|(?:[numkmg]?pa|[numk]?hz|[numkcµμ]?m|[mk]?g|[mµμn]?mol|[mµμ]?l|ms|min|s|h|k|rpm)" +
	"(?:[23]|\\^[-+]?\\d+)?(?:/(?:[mµμn]?mol|[mµμ]?l|[numkcµμ]?m|s|h)(?:[23]|\\^[-+]?\\d+)?)?)" +
	"(?![\\p{Script=Latin}\\p{N}])";
const TOKENS = new RegExp(`${CJK}+|${NUMBER}(?:\\s*${UNIT})?|[\\p{Script=Latin}][\\p{Script=Latin}\\p{M}\\d]*`, "giu");
const IS_CJK = new RegExp(`^${CJK}`, "u");

function stem(word: string): string {
	if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
	if (/(?:ches|shes|sses|xes|zes|oes)$/.test(word)) word = word.slice(0, -2);
	else if (word.length > 3 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) word = word.slice(0, -1);
	if (word.length > 5 && word.endsWith("ing")) word = word.slice(0, -3);
	else if (word.length > 4 && word.endsWith("ed")) word = word.slice(0, -2);
	else return word;
	return word.replace(/([bdfgmnprt])\1$/, "$1");
}

export function tokenize(text: string): string[] {
	const tokens: string[] = [];
	for (const match of text.normalize("NFKC").toLowerCase().matchAll(TOKENS)) {
		const token = match[0];
		if (IS_CJK.test(token)) {
			const characters = Array.from(token);
			if (characters.length === 1) tokens.push(token);
			for (let i = 0; i < characters.length - 1; i++) tokens.push(characters[i]! + characters[i + 1]!);
		} else if (/^[+\-\d.]/.test(token)) tokens.push(token.replace(/\s+/g, ""));
		else tokens.push(stem(token));
	}
	return tokens;
}

interface Contribution extends RecallReason {
	score: number;
}

interface Candidate {
	document: RecallDocument;
	tokens: Set<string>;
	contributions: Contribution[];
}

function total(candidate: Candidate): number {
	return candidate.contributions.reduce((sum, contribution) => sum + contribution.score, 0);
}

/** A large source/session contributes its strongest anchor, rather than winning by its size. */
function boost(candidate: Candidate, code: RecallReason["code"], score: number, detail: string): void {
	const existing = candidate.contributions.find((contribution) => contribution.code === code);
	if (existing === undefined) candidate.contributions.push({ code, detail, score });
	else if (score > existing.score) Object.assign(existing, { score, detail });
}

export function cosine(left: readonly number[], right: readonly number[], zeroNorm: "product" | "component" = "product"): number {
	const dot = left.reduce((sum, value, i) => sum + value * right[i]!, 0);
	const leftSquared = left.reduce((sum, value) => sum + value * value, 0);
	const rightSquared = right.reduce((sum, value) => sum + value * value, 0);
	const magnitude = Math.sqrt(leftSquared * rightSquared);
	// Keep the callers' zero handling when two nonzero squared norms multiply to zero.
	const zero = zeroNorm === "product" ? magnitude === 0 : leftSquared === 0 || rightSquared === 0;
	return zero ? 0 : dot / magnitude;
}

/** Coverage of a proposition in a source, optionally supported by existing document vectors. */
function propositionAffinity(source: Candidate, proposition: Candidate, embeddings?: RecallEmbeddings): number {
	const shared = [...proposition.tokens].filter((token) => source.tokens.has(token)).length;
	const lexical = proposition.tokens.size === 0 ? 0 : shared / proposition.tokens.size;
	let similarity = lexical >= 0.5 ? lexical : 0;
	if (embeddings !== undefined) {
		const sourceVector = embeddings.documentVectors[source.document.id];
		const propositionVector = embeddings.documentVectors[proposition.document.id];
		if (sourceVector !== undefined && propositionVector !== undefined) {
			const semantic = cosine(sourceVector, propositionVector);
			if (semantic >= 0.6) similarity = Math.max(similarity, semantic);
		}
	}
	return similarity;
}

function sameSource(left: RecallDocument, right: RecallDocument): boolean {
	if (left.groupId !== undefined && left.groupId === right.groupId) return true;
	return left.location !== undefined && right.location !== undefined &&
		"filePath" in left.location && "filePath" in right.location && left.location.filePath === right.location.filePath;
}

function snippet(text: string, terms: readonly string[]): string {
	const compact = text.replace(/\s+/g, " ").trim();
	const lower = compact.toLowerCase();
	const positions = terms.map((term) => lower.indexOf(term)).filter((position) => position >= 0);
	const start = positions.length === 0 ? 0 : Math.max(0, Math.min(...positions) - 80);
	const end = start + 240;
	return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
}

/** Keep stable ties when selecting a small sorted prefix. Large requests (such
 * as suggestions) keep the complete ranking. */
function* rankedPrefix<T>(rankable: Iterable<T>, compare: (left: T, right: T) => number, limit: number): Generator<void, T[]> {
	const selected: T[] = [];
	const keepPrefix = Number.isInteger(limit) && limit > 0 && limit <= 32;
	let i = 0;
	for (const candidate of rankable) {
		if (!keepPrefix) selected.push(candidate);
		else if (selected.length < limit || compare(candidate, selected.at(-1)!) < 0) {
			let at = selected.length;
			while (at > 0 && compare(candidate, selected[at - 1]!) < 0) at--;
			selected.splice(at, 0, candidate);
			if (selected.length > limit) selected.pop();
		}
		if (++i % 128 === 0) yield;
	}
	return keepPrefix ? selected : selected.sort(compare).slice(0, limit);
}

/** BM25 plus bounded structure, co-occurrence, source bridges, optional vectors and one lexical expansion pass. */
function* searchRecallSteps(
	index: RecallIndex,
	query: string,
	limit: number,
	feedback: readonly RecallFeedback[],
	embeddings?: RecallEmbeddings,
): Generator<void, RecallResult[]> {
	const terms = [...new Set(tokenize(query))];
	if (terms.length === 0) return [];
	const excluded = new Set(feedback.map((entry) => entry.id));
	const frequencies: Map<string, number>[] = [];
	const lengths: number[] = [];
	const documentCounts = new Map<string, number>();
	for (const document of index.documents) {
		const frequency = new Map<string, number>();
		const tokens = tokenize(`${document.title}\n${document.text}`);
		for (const token of tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
		for (const token of frequency.keys()) documentCounts.set(token, (documentCounts.get(token) ?? 0) + 1);
		frequencies.push(frequency);
		lengths.push(tokens.length);
		if (frequencies.length % 128 === 0) yield;
	}
	const averageLength = lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
	function idf(term: string): number {
		const count = documentCounts.get(term)!;
		return Math.log(1 + (index.documents.length - count + 0.5) / (count + 0.5));
	}
	function bm25(i: number, searchTerms: readonly string[]): { score: number; matched: string[] } {
		const frequency = frequencies[i]!;
		const matched: string[] = [];
		let score = 0;
		for (const term of searchTerms) {
			const count = frequency.get(term);
			if (count !== undefined) {
				score += idf(term) * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * lengths[i]! / averageLength));
				matched.push(term);
			}
		}
		return { score, matched };
	}
	const candidates: Candidate[] = [];
	for (const [i, document] of index.documents.entries()) {
		const { score, matched } = bm25(i, terms);
		const contributions: Contribution[] = [];
		if (score > 0) contributions.push({ code: "match", score, detail: `Matched: ${matched.slice(0, 8).join(", ")}` });
		if (embeddings !== undefined) {
			const vector = embeddings.documentVectors[document.id];
			if (vector !== undefined) {
				const similarity = cosine(embeddings.queryVector, vector);
				if (similarity > 0) {
					contributions.push({ code: "semantic", score: similarity * 0.5, detail: `Semantic similarity: ${similarity.toFixed(3)}` });
				}
			}
		}
		candidates.push({ document, tokens: new Set(frequencies[i]!.keys()), contributions });
		if (candidates.length % 128 === 0) yield;
	}
	// Freeze direct-match scores before expansion: inferred neighbors never become new seeds.
	const seeds = candidates.filter((candidate) => !excluded.has(candidate.document.id) && total(candidate) > 0)
		.map((candidate) => ({ candidate, score: total(candidate) }));
	const propositions = new Map(candidates.filter((candidate) => candidate.document.kind === "proposition")
		.map((candidate) => [candidate.document.id, candidate]));
	const seedScores = new Map(seeds.map(({ candidate, score }) => [candidate, score]));
	for (const chain of index.chains) {
		const conclusion = propositions.get(chain.conclusion);
		for (const id of chain.premises) {
			const premise = propositions.get(id);
			if (premise === undefined || conclusion === undefined) continue;
			const forward = seedScores.get(premise);
			const backward = seedScores.get(conclusion);
			if (backward !== undefined && !excluded.has(id)) {
				boost(premise, "prerequisite", backward * 0.45,
					`Prerequisite of “${conclusion.document.title}” (chain ${chain.id})`);
			}
			if (forward !== undefined && !excluded.has(chain.conclusion)) {
				boost(conclusion, "consequence", forward * 0.35,
					`Follows from “${premise.document.title}” (chain ${chain.id})`);
			}
		}
	}
	const groups = new Map<string, typeof seeds>();
	for (const [i, seed] of seeds.entries()) {
		const group = seed.candidate.document.groupId;
		if (group !== undefined) {
			let anchors = groups.get(group);
			if (anchors === undefined) groups.set(group, anchors = []);
			const at = anchors.findIndex((anchor) => seed.score > anchor.score);
			if (at !== -1) anchors.splice(at, 0, seed);
			else if (anchors.length < 2) anchors.push(seed);
			if (anchors.length > 2) anchors.pop();
		}
		if (i % 128 === 127) yield;
	}
	for (const [i, candidate] of candidates.entries()) {
		const group = candidate.document.groupId;
		const anchors = group === undefined ? undefined : groups.get(group);
		const anchor = anchors?.find((seed) => seed.candidate !== candidate);
		if (anchor !== undefined) {
			boost(candidate, "cooccur", anchor.score * 0.15,
				`In the same session or source as “${anchor.candidate.document.title}” (${group})`);
		}
		if (i % 128 === 127) yield;
	}
	// Only original hits can start a bridge. Each path has exactly source -> proposition -> source.
	const sources = candidates.filter((candidate) => candidate.document.kind === "source" && !excluded.has(candidate.document.id));
	const sourceAnchors = yield* rankedPrefix(seeds.filter(({ candidate }) => candidate.document.kind === "source"),
		(left, right) => right.score - left.score || left.candidate.document.id.localeCompare(right.candidate.document.id), 6);
	for (const anchor of sourceAnchors) {
		const via = [...propositions.values()].filter((candidate) => !excluded.has(candidate.document.id))
			.map((candidate) => ({ candidate, similarity: propositionAffinity(anchor.candidate, candidate, embeddings) }))
			.filter(({ similarity }) => similarity > 0)
			.sort((left, right) => right.similarity - left.similarity ||
				left.candidate.document.id.localeCompare(right.candidate.document.id)).slice(0, 3);
		for (const proposition of via) {
			const scoredSources: Array<{ candidate: Candidate; similarity: number }> = [];
			for (const [i, candidate] of sources.entries()) {
				if (candidate !== anchor.candidate && !sameSource(candidate.document, anchor.candidate.document)) {
					const similarity = propositionAffinity(candidate, proposition.candidate, embeddings);
					if (similarity > 0) scoredSources.push({ candidate, similarity });
				}
				if (i % 128 === 127) yield;
			}
			const targets = scoredSources.sort((left, right) => right.similarity - left.similarity ||
				left.candidate.document.id.localeCompare(right.candidate.document.id)).slice(0, 3);
			for (const target of targets) {
				boost(target.candidate, "bridge", anchor.score * 0.2 * proposition.similarity * target.similarity,
					`Via proposition “${proposition.candidate.document.title}” from “${anchor.candidate.document.title}”`);
			}
		}
	}
	const rejectedTokens = feedback.map((entry) => new Set(entry.tokens));
	const penalties = new Map<Candidate, number>();
	for (const [i, candidate] of candidates.entries()) {
		let similarity = 0;
		for (const rejected of rejectedTokens) {
			const shared = [...candidate.tokens].filter((token) => rejected.has(token)).length;
			const union = candidate.tokens.size + rejected.size - shared;
			if (union > 0) similarity = Math.max(similarity, shared / union);
		}
		penalties.set(candidate, 1 - 0.8 * similarity);
		if (i % 128 === 127) yield;
	}
	function compare(left: Candidate, right: Candidate): number {
		return total(right) * penalties.get(right)! - total(left) * penalties.get(left)! ||
			left.document.kind.localeCompare(right.document.kind) || left.document.id.localeCompare(right.document.id);
	}
	const firstRound = yield* rankedPrefix(candidates.filter((candidate) => !excluded.has(candidate.document.id) && total(candidate) > 0), compare, 5);
	const sharedTerms = new Map<string, number>();
	for (const candidate of firstRound) {
		for (const token of candidate.tokens) sharedTerms.set(token, (sharedTerms.get(token) ?? 0) + 1);
	}
	// Shared means at least two first-round documents; high IDF excludes terms in over half the corpus.
	const expandedTerms = [...sharedTerms].filter(([term, count]) => count >= 2 && !terms.includes(term) &&
		idf(term) >= Math.LN2 && (IS_CJK.test(term) ? Array.from(term).length === 2 : /^[\p{Script=Latin}\p{M}]+$/u.test(term)))
		.sort((left, right) => idf(right[0]) - idf(left[0]) || right[1] - left[1] || left[0].localeCompare(right[0]))
		.slice(0, 6).map(([term]) => term);
	// Exactly one second pass: its hits never seed graph, group, bridge or further query expansion.
	for (let i = 0; i < candidates.length; i++) {
		const candidate = candidates[i]!;
		if (excluded.has(candidate.document.id)) continue;
		const { score, matched } = bm25(i, expandedTerms);
		if (score > 0) boost(candidate, "expanded", score * 0.2, `Expanded with: ${matched.join(", ")}`);
		if (i % 128 === 127) yield;
	}
	const ranked = yield* rankedPrefix(candidates.filter((candidate) => !excluded.has(candidate.document.id) && total(candidate) > 0), compare, limit);
	return ranked.map((candidate) => {
			const document = candidate.document;
			return {
				kind: document.kind,
				id: document.id,
				title: document.title,
				snippet: snippet(document.text, terms),
				...(document.location === undefined ? {} : { location: document.location }),
				score: total(candidate) * penalties.get(candidate)!,
				reasons: candidate.contributions.map(({ code, detail }) => ({ code, detail })),
			};
		});
}

export function searchRecall(
	index: RecallIndex,
	query: string,
	limit = 6,
	feedback: readonly RecallFeedback[] = [],
	embeddings?: RecallEmbeddings,
): RecallResult[] {
	const steps = searchRecallSteps(index, query, limit, feedback, embeddings);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

export async function searchRecallAsync(
	index: RecallIndex,
	query: string,
	limit: number,
	feedback: readonly RecallFeedback[],
	embeddings: RecallEmbeddings | undefined,
	pause: () => Promise<unknown>,
): Promise<RecallResult[]> {
	const steps = searchRecallSteps(index, query, limit, feedback, embeddings);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
		await pause();
	}
}

type SourceChunk = { text: string; heading?: string; page?: number };

function* sourceLines(text: string): IterableIterator<string> {
	let start = 0;
	for (const boundary of text.matchAll(/\r\n?|\n|\f/g)) {
		yield text.slice(start, boundary.index);
		if (boundary[0] === "\f") yield "\f";
		start = boundary.index + boundary[0].length;
	}
	yield text.slice(start);
}

export function* iterateSourceChunks(text: string, size = 800): IterableIterator<SourceChunk> {
	const headings: Array<{ depth: number; title: string }> = [];
	let page: number | undefined = text.includes("\f") ? 1 : undefined;
	let lines: string[] = [];
	let fence = "";
	function* flush(): IterableIterator<SourceChunk> {
		const characters = lines.join("\n").trim()[Symbol.iterator]();
		lines = [];
		const heading = headings.map((entry) => entry.title).join(" / ");
		let window: string[] = [];
		for (;;) {
			while (window.length <= size) {
				const next = characters.next();
				if (next.done) break;
				window.push(next.value);
			}
			if (window.length === 0) return;
			let end = Math.min(size, window.length);
			if (window.length > size) {
				let sentenceEnd = 0, wordEnd = 0;
				for (let i = Math.floor(size * 0.4); i < size; i++) {
					if (/[。！？]/u.test(window[i]!) || (/[.!?]/.test(window[i]!) && /\s/.test(window[i + 1]!))) {
						sentenceEnd = i + 1;
					} else if (i >= size * 0.6 && /\s/.test(window[i]!)) wordEnd = i + 1;
				}
				end = sentenceEnd || wordEnd || end;
			}
			const content = window.slice(0, end).join("").trim();
			window = window.slice(end);
			if (content.length > 0) yield { text: content, ...(heading === "" ? {} : { heading }), ...(page === undefined ? {} : { page }) };
		}
	}
	for (const line of sourceLines(text)) {
		const boundary = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
		if (boundary !== null) {
			const marker = boundary[1]!;
			if (fence === "") fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
			lines.push(line);
			continue;
		}
		if (fence === "") {
			const pageMarker = /^\s*---\s*Page\s+(\d+)\s*---\s*$/i.exec(line);
			if (pageMarker !== null || line === "\f") {
				yield* flush();
				page = pageMarker === null ? (page === undefined ? 1 : page) + 1 : Number(pageMarker[1]);
				continue;
			}
			const heading = /^\s{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
			if (heading !== null) {
				yield* flush();
				const depth = heading[1]!.length;
				while (headings.length > 0 && headings[headings.length - 1]!.depth >= depth) headings.pop();
				headings.push({ depth, title: heading[2]! });
			}
		}
		lines.push(line);
	}
	yield* flush();
}

export function chunkSource(text: string, size = 800): SourceChunk[] {
	return [...iterateSourceChunks(text, size)];
}
