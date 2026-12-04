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
	const phrases = [node.name, ...node.aliases, node.statement].map((text) => text.trim().toLowerCase())
		.filter((text) => text.length >= 2);
	const names = fragments([node.name, ...node.aliases].join(" "));
	const context = fragments(node.statement);
	let best: Omit<GraphSourceAnchor, "sourceId"> | undefined;
	let bestScore = 0;
	for (const { page, paragraph, heading, text } of passages) {
		const lower = text.toLowerCase();
		const words = fragments(text);
		let score = 0;
		let offset = -1, length = 0;
		for (const phrase of phrases) {
			const index = lower.indexOf(phrase);
			if (index < 0) continue;
			score += Math.min(24, phrase.length + 6);
			if (phrase.length > length) { offset = index; length = phrase.length; }
		}
		for (const fragments of [names, context]) {
			const weight = fragments === names ? 3 : 1;
			let matched = 0;
			for (const word of fragments) if (words.has(word)) {
				matched++;
				const index = lower.indexOf(word);
				if (offset === -1 && index >= 0) { offset = index; length = word.length; }
			}
			score += matched ? weight * matched / Math.sqrt(fragments.size) : 0;
		}
		// An isolated generic word in a long file gives a poor anchor.
		if (score < 2 || score <= bestScore || offset < 0) continue;
		bestScore = score;
		const start = Math.max(0, offset - 72);
		const end = Math.min(text.length, offset + Math.min(length, 180) + 150);
		const excerpt = (start ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
		best = { page, paragraph, heading, excerpt, offset, length };
	}
	return best;
}
