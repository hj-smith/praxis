import type { GraphNode } from "./contracts/graph.ts";

export interface GraphSourceAnchor {
	sourceId: string;
	page: number;
	paragraph: number;
	heading?: string;
	excerpt: string;
	/** UTF-16 range within the reader paragraph. */
	offset: number;
	length: number;
}

export interface SourcePassage {
	page: number;
	paragraph: number;
	heading?: string;
	text: string;
}

function terms(text: string) {
	return text.toLowerCase().match(/\p{Script=Han}+|[\p{L}\p{N}][\p{L}\p{N}-]+/gu) ?? [];
}

function fragments(text: string) {
	return new Set(terms(text).flatMap((term) => {
		if (!/\p{Script=Han}/u.test(term)) return term.length >= 3 ? [term] : [];
		const chars = [...term];
		return chars.slice(1).map((char, index) => chars[index]! + char);
	}));
}

export function matchGraphSource(
	node: Pick<GraphNode, "name" | "aliases" | "statement">, passages: readonly SourcePassage[],
): Omit<GraphSourceAnchor, "sourceId"> | undefined {
	return createGraphSourceMatcher(passages)(node);
}

export function createGraphSourceMatcher(passages: readonly SourcePassage[]) {
	const indexed = passages.map((passage) => ({ ...passage, lower: passage.text.toLowerCase() }));
	const postings = new Map<string, number[]>();
	for (const [i, passage] of indexed.entries()) {
		for (const word of fragments(passage.lower)) {
			const occurrences = postings.get(word);
			if (occurrences) occurrences.push(i);
			else postings.set(word, [i]);
		}
	}
	return (node: Pick<GraphNode, "name" | "aliases" | "statement">) => matchIndexedSource(node, indexed, postings);
}

function matchIndexedSource(
	node: Pick<GraphNode, "name" | "aliases" | "statement">,
	passages: readonly (SourcePassage & { lower: string })[],
	postings: ReadonlyMap<string, readonly number[]>,
): Omit<GraphSourceAnchor, "sourceId"> | undefined {
	const phrases = [node.name, ...node.aliases, node.statement].map((text) => text.trim().toLowerCase())
		.filter((text) => text.length >= 2);
	const names = fragments([node.name, ...node.aliases].join(" "));
	const context = fragments(node.statement);
	const firstWords = new Array<string | undefined>(passages.length);
	const overlaps = (words: ReadonlySet<string>) => {
		const counts = new Uint32Array(passages.length);
		for (const word of words) for (const i of postings.get(word) ?? []) {
			counts[i]!++;
			firstWords[i] ??= word;
		}
		return counts;
	};
	const nameCounts = overlaps(names);
	const contextCounts = overlaps(context);
	const nameScale = Math.sqrt(names.size || 1);
	const contextScale = Math.sqrt(context.size || 1);
	let best: Omit<GraphSourceAnchor, "sourceId"> | undefined;
	let bestScore = 0;
	for (const [i, { page, paragraph, heading, text, lower }] of passages.entries()) {
		let score = 0;
		let offset = -1, length = 0;
		for (const phrase of phrases) {
			const index = lower.indexOf(phrase);
			if (index < 0) continue;
			score += Math.min(24, phrase.length + 6);
			if (phrase.length > length) { offset = index; length = phrase.length; }
		}
		score += 3 * nameCounts[i]! / nameScale;
		score += contextCounts[i]! / contextScale;
		// An isolated generic word in a long file gives a poor anchor.
		if (score < 2 || score <= bestScore) continue;
		const word = firstWords[i];
		if (offset < 0 && word) { offset = lower.indexOf(word); length = word.length; }
		if (offset < 0) continue;
		bestScore = score;
		const start = Math.max(0, offset - 72);
		const end = Math.min(text.length, offset + Math.min(length, 180) + 150);
		const excerpt = (start ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
		best = { page, paragraph, heading, excerpt, offset, length };
	}
	return best;
}
