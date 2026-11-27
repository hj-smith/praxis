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

function cosine(left: readonly number[], right: readonly number[]): number {
	const dot = left.reduce((sum, value, i) => sum + value * right[i]!, 0);
	const magnitude = Math.sqrt(left.reduce((sum, value) => sum + value * value, 0) *
		right.reduce((sum, value) => sum + value * value, 0));
	return magnitude === 0 ? 0 : dot / magnitude;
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

/** BM25 plus bounded structure, co-occurrence, source bridges, optional vectors and one lexical expansion pass. */
export function searchRecall(
	index: RecallIndex,
	query: string,
	limit = 6,
	feedback: readonly RecallFeedback[] = [],
	embeddings?: RecallEmbeddings,
): RecallResult[] {
	const terms = [...new Set(tokenize(query))];
	if (terms.length === 0) return [];
	const excluded = new Set(feedback.map((entry) => entry.id));
	const frequencies = index.documents.map((document) => {
		const frequency = new Map<string, number>();
		for (const token of tokenize(`${document.title}\n${document.text}`)) {
			frequency.set(token, (frequency.get(token) ?? 0) + 1);
		}
		return frequency;
	});
	const lengths = frequencies.map((frequency) => [...frequency.values()].reduce((sum, count) => sum + count, 0));
	const averageLength = lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
	const documentCounts = new Map<string, number>();
	for (const frequency of frequencies) {
		for (const token of frequency.keys()) documentCounts.set(token, (documentCounts.get(token) ?? 0) + 1);
	}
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
	const candidates: Candidate[] = index.documents.map((document, i) => {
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
		return { document, tokens: new Set(frequencies[i]!.keys()), contributions };
	});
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
	for (const seed of seeds) {
		const group = seed.candidate.document.groupId;
		if (group !== undefined) {
			const anchors = groups.get(group);
			if (anchors === undefined) groups.set(group, [seed]);
			else anchors.push(seed);
		}
	}
	for (const anchors of groups.values()) anchors.sort((left, right) => right.score - left.score);
	for (const candidate of candidates) {
		const group = candidate.document.groupId;
		const anchors = group === undefined ? undefined : groups.get(group);
		const anchor = anchors?.find((seed) => seed.candidate !== candidate);
		if (anchor !== undefined) {
			boost(candidate, "cooccur", anchor.score * 0.15,
				`In the same session or source as “${anchor.candidate.document.title}” (${group})`);
		}
	}
	// Only original hits can start a bridge. Each path has exactly source -> proposition -> source.
	const sources = candidates.filter((candidate) => candidate.document.kind === "source" && !excluded.has(candidate.document.id));
	const sourceAnchors = seeds.filter(({ candidate }) => candidate.document.kind === "source")
		.sort((left, right) => right.score - left.score || left.candidate.document.id.localeCompare(right.candidate.document.id))
		.slice(0, 6);
	for (const anchor of sourceAnchors) {
		const via = [...propositions.values()].filter((candidate) => !excluded.has(candidate.document.id))
			.map((candidate) => ({ candidate, similarity: propositionAffinity(anchor.candidate, candidate, embeddings) }))
			.filter(({ similarity }) => similarity > 0)
			.sort((left, right) => right.similarity - left.similarity ||
				left.candidate.document.id.localeCompare(right.candidate.document.id)).slice(0, 3);
		for (const proposition of via) {
			const targets = sources.filter((candidate) => candidate !== anchor.candidate &&
				!sameSource(candidate.document, anchor.candidate.document))
				.map((candidate) => ({ candidate, similarity: propositionAffinity(candidate, proposition.candidate, embeddings) }))
				.filter(({ similarity }) => similarity > 0)
				.sort((left, right) => right.similarity - left.similarity ||
					left.candidate.document.id.localeCompare(right.candidate.document.id)).slice(0, 3);
			for (const target of targets) {
				boost(target.candidate, "bridge", anchor.score * 0.2 * proposition.similarity * target.similarity,
					`Via proposition “${proposition.candidate.document.title}” from “${anchor.candidate.document.title}”`);
			}
		}
	}
	const rejectedTokens = feedback.map((entry) => new Set(entry.tokens));
	const penalties = new Map(candidates.map((candidate) => {
		let similarity = 0;
		for (const rejected of rejectedTokens) {
			const shared = [...candidate.tokens].filter((token) => rejected.has(token)).length;
			const union = candidate.tokens.size + rejected.size - shared;
			if (union > 0) similarity = Math.max(similarity, shared / union);
		}
		return [candidate, 1 - 0.8 * similarity] as const;
	}));
	function compare(left: Candidate, right: Candidate): number {
		return total(right) * penalties.get(right)! - total(left) * penalties.get(left)! ||
			left.document.kind.localeCompare(right.document.kind) || left.document.id.localeCompare(right.document.id);
	}
	const firstRound = candidates.filter((candidate) => !excluded.has(candidate.document.id) && total(candidate) > 0)
		.sort(compare).slice(0, 5);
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
	}
	return candidates.filter((candidate) => !excluded.has(candidate.document.id) && total(candidate) > 0).sort(compare)
		.slice(0, limit).map((candidate) => {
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

export function chunkSource(text: string, size = 800): Array<{ text: string; heading?: string; page?: number }> {
	const chunks: Array<{ text: string; heading?: string; page?: number }> = [];
	const headings: Array<{ depth: number; title: string }> = [];
	let page: number | undefined = text.includes("\f") ? 1 : undefined;
	let lines: string[] = [];
	let fence = "";
	function flush(): void {
		let characters = Array.from(lines.join("\n").trim());
		const heading = headings.map((entry) => entry.title).join(" / ");
		while (characters.length > 0) {
			let end = Math.min(size, characters.length);
			if (characters.length > size) {
				const sentences: number[] = [];
				const words: number[] = [];
				for (let i = Math.floor(size * 0.4); i < size; i++) {
					if (/[。！？]/u.test(characters[i]!) || (/[.!?]/.test(characters[i]!) && /\s/.test(characters[i + 1]!))) {
						sentences.push(i + 1);
					} else if (i >= size * 0.6 && /\s/.test(characters[i]!)) words.push(i + 1);
				}
				if (sentences.length > 0) end = sentences[sentences.length - 1]!;
				else if (words.length > 0) end = words[words.length - 1]!;
			}
			const content = characters.slice(0, end).join("").trim();
			if (content.length > 0) {
				chunks.push({ text: content, ...(heading === "" ? {} : { heading }), ...(page === undefined ? {} : { page }) });
			}
			characters = characters.slice(end);
		}
		lines = [];
	}
	for (const line of text.replace(/\r\n?/g, "\n").replace(/\f/g, "\n\f\n").split("\n")) {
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
				flush();
				page = pageMarker === null ? (page === undefined ? 1 : page) + 1 : Number(pageMarker[1]);
				continue;
			}
			const heading = /^\s{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
			if (heading !== null) {
				flush();
				const depth = heading[1]!.length;
				while (headings.length > 0 && headings[headings.length - 1]!.depth >= depth) headings.pop();
				headings.push({ depth, title: heading[2]! });
			}
		}
		lines.push(line);
	}
	flush();
	return chunks;
}
