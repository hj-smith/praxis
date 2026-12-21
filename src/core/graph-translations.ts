import { createHash } from "node:crypto";
import type { GraphNode } from "./contracts.ts";
import type { ResolvedGraphLanguage } from "./settings.ts";

export type TargetTranslationLanguage = "zh-CN" | "en";

export interface GraphNodeTranslation {
	name: string;
	statement: string;
	sourceHash: string;
	updatedAt: string;
}

export interface GraphTranslationsFileData {
	version: 1;
	languages: Partial<Record<TargetTranslationLanguage, Record<string, GraphNodeTranslation>>>;
}

const HAS_HAN = /\p{Script=Han}/u;

/** Stable content hash for a node's display text; changes invalidate cached translations. */
export function nodeSourceHash(node: Pick<GraphNode, "name" | "statement">): string {
	return createHash("sha256")
		.update(`${node.name}\n${node.statement}`)
		.digest("hex")
		.slice(0, 24);
}

/** Strip inline/block LaTeX math and URLs before checking natural-language prose. */
function stripFormulasAndUrls(text: string): string {
	return text
		.replace(/\$\$[\s\S]*?\$\$/g, " ")
		.replace(/\$[^$\n]+\$/g, " ")
		.replace(/\\\([\s\S]*?\\\)/g, " ")
		.replace(/\\\[[\s\S]*?\\\]/g, " ")
		.replace(/https?:\/\/\S+/gi, " ");
}

/**
 * True for tokens that are chemical formulas, pH/pKa notation, metal-ligand
 * abbreviations, or all-caps acronyms (e.g., VTNA, NMR, GIAO, TsOH, pH, Co-salen,
 * H2O, PANA-NA) rather than natural English words needing translation.
 */
function isSymbolOrChemicalToken(token: string): boolean {
	if (token.length <= 2) return true;
	// Pure uppercase / digits / hyphens acronym (VTNA, NMR, GIAO, PANA-NA, CO2, DFT)
	if (!/[a-z]/.test(token)) return true;
	// pH, pKa, pKb, dG, k1, etc.
	if (/^p[A-Z][a-z]?$/.test(token)) return true;
	if (/^[a-z]\d+$/.test(token)) return true;
	// Chemical formulas / reagent abbreviations made of CamelCase element blocks (TsOH, AcOH, MeOH, NaCl, NaOH, HCl, tBuOK)
	if (/^(?:[a-z]?[A-Z][a-z]?\d*){2,}$/.test(token)) return true;
	// Metal-ligand or substituent-prefixed shorthand (Co-salen, Ni-dppe, p-TsOH, n-BuLi, tert-BuOH)
	if (/^[A-Za-z]{1,4}-[A-Za-z0-9]+$/.test(token) && (/[A-Z]/.test(token.slice(0, token.indexOf("-"))) || token.indexOf("-") <= 2)) {
		return true;
	}
	return false;
}

function naturalEnglishWords(text: string): string[] {
	const cleaned = stripFormulasAndUrls(text);
	const rawTokens = cleaned.match(/[A-Za-z][A-Za-z0-9-]*/g) ?? [];
	const words: string[] = [];
	for (const token of rawTokens) {
		if (isSymbolOrChemicalToken(token)) continue;
		// Keep words with at least one lowercase letter and 2+ letters.
		if (/[a-z]/.test(token) && /[A-Za-z]{2,}/.test(token)) {
			words.push(token);
		}
	}
	return words;
}

export function nameNeedsZhTranslation(name: string): boolean {
	const trimmed = name.trim();
	if (!trimmed || trimmed === "⟹" || HAS_HAN.test(trimmed)) return false;
	const words = naturalEnglishWords(trimmed);
	if (words.length >= 2) return true;
	if (words.length === 1) {
		const only = words[0]!;
		// Single natural English word (e.g. "Catalyst", "Equilibrium"), excluding short codes or digits.
		return only.length >= 4 && !/\d/.test(only) && !/^[a-z]+[A-Z]/.test(only);
	}
	return false;
}

export function statementNeedsZhTranslation(statement: string): boolean {
	const trimmed = statement.trim();
	if (!trimmed || HAS_HAN.test(trimmed)) return false;
	const words = naturalEnglishWords(trimmed);
	return words.length >= 2;
}

/**
 * Pure predicate: whether a graph proposition needs translation for `targetLang`.
 * - "source": never translates.
 * - "zh-CN": true when name or statement lacks Chinese characters and contains
 *   natural English phrases/sentences (excluding pure formulas, numbers, or
 *   short chemical symbols / acronyms like pH, TsOH, GIAO, VTNA, Co-salen).
 * - "en": true when name or statement contains Chinese characters.
 */
export function nodeNeedsTranslation(
	node: Pick<GraphNode, "name" | "statement">,
	targetLang: ResolvedGraphLanguage,
): boolean {
	if (targetLang === "source") return false;
	if (targetLang === "en") {
		return HAS_HAN.test(node.name) || HAS_HAN.test(node.statement);
	}
	return nameNeedsZhTranslation(node.name) || statementNeedsZhTranslation(node.statement);
}

/**
 * Apply a valid cached translation to a single node without mutating the source node.
 * Preserves the original node name inside `aliases` (deduplicated) so both original
 * and localized terms remain searchable.
 */
export function localizeGraphNode(
	node: GraphNode,
	translations: Readonly<Record<string, GraphNodeTranslation>> | undefined,
	targetLang: ResolvedGraphLanguage,
): GraphNode {
	if (targetLang === "source" || !translations) return node;
	const entry = translations[node.id];
	if (!entry) return node;
	const nextName = entry.name.trim();
	const nextStatement = entry.statement.trim();
	if (!nextName || !nextStatement) return node;
	if (entry.sourceHash !== nodeSourceHash(node)) return node;

	const origName = node.name.trim();
	const aliases = [...node.aliases];
	if (origName && origName !== nextName && !aliases.includes(origName)) {
		aliases.push(origName);
	}
	return {
		...node,
		name: nextName,
		statement: nextStatement,
		aliases,
	};
}

export function localizeGraphNodes(
	nodes: readonly GraphNode[],
	translations: Readonly<Record<string, GraphNodeTranslation>> | undefined,
	targetLang: ResolvedGraphLanguage,
): GraphNode[] {
	if (targetLang === "source" || !translations) return [...nodes];
	return nodes.map((node) => localizeGraphNode(node, translations, targetLang));
}

export function hasHanCharacters(text: string): boolean {
	return HAS_HAN.test(text);
}
