import { Type, type Static } from "typebox";
import { DOMParser } from "linkedom/worker";
import { cleanSvgMarkup, fitSvgWithoutWidth } from "../../plugins/rich-code-blocks/src/svg-markup.ts";

/**
 * Multimodal Visual-First Blocks (`chem` / `smiles`, inline `svg`, and `illustrate` contracts).
 * Pure browser-safe TypeScript — zero Node builtins, zero store/server/agent imports.
 */

export interface ChemSpecies {
	smiles: string;
	label?: string;
	formulaHint?: string;
}

export interface ParsedChemBlock {
	kind: "molecule" | "reaction";
	title?: string;
	conditions?: string;
	note?: string;
	reactants: ChemSpecies[];
	products: ChemSpecies[];
}

/** Curated dictionary so common polymer/organic/inorganic names & shorthands resolve to valid SMILES. */
const COMMON_CHEM_ALIASES: Record<string, { smiles: string; label: string }> = {
	oxirane: { smiles: "C1CO1", label: "环氧基 / 环氧乙烷环 (Oxirane)" },
	epoxide: { smiles: "CC1CO1", label: "环氧基团 (Epoxide)" },
	"环氧": { smiles: "CC1CO1", label: "环氧基团" },
	"环氧基": { smiles: "CC1CO1", label: "环氧基三元环" },
	dgeba: {
		smiles: "CC(C)(c1ccc(OCC2CO2)cc1)c3ccc(OCC4CO4)cc3",
		label: "双酚A二缩水甘油醚 (DGEBA)",
	},
	"双酚a型环氧树脂": {
		smiles: "CC(C)(c1ccc(OCC2CO2)cc1)c3ccc(OCC4CO4)cc3",
		label: "双酚A二缩水甘油醚 (DGEBA)",
	},
	bisphenol_a: { smiles: "CC(C)(c1ccc(O)cc1)c2ccc(O)cc2", label: "双酚A (BPA)" },
	epichlorohydrin: { smiles: "ClCC1CO1", label: "环氧氯丙烷" },
	primary_amine: { smiles: "CCN", label: "伯胺 (R-NH₂)" },
	"伯胺": { smiles: "CCN", label: "伯胺 (R-NH₂)" },
	rnh2: { smiles: "CCN", label: "伯胺 (R-NH₂)" },
	amino_alcohol: { smiles: "CCNCC(C)O", label: "开环 β-羟基仲胺" },
	mma: { smiles: "CC(=C)C(=O)OC", label: "甲基丙烯酸甲酯 (MMA)" },
	acrylate: { smiles: "C=CC(=O)OC", label: "丙烯酸酯 (Acrylate)" },
	"丙烯酸酯": { smiles: "C=CC(=O)OC", label: "丙烯酸酯 (C=C 双键单体)" },
	styrene: { smiles: "C=Cc1ccccc1", label: "苯乙烯 (Styrene)" },
	benzene: { smiles: "c1ccccc1", label: "苯环 (Benzene)" },
	ethanol: { smiles: "CCO", label: "乙醇 (Ethanol)" },
	acetic_acid: { smiles: "CC(=O)O", label: "乙酸 (Acetic acid)" },
	water: { smiles: "O", label: "水 (H₂O)" },
	ammonia: { smiles: "N", label: "氨 (NH₃)" },
};

export function resolveCommonChemSmiles(token: string): { smiles: string; defaultLabel?: string } {
	const raw = token.trim();
	const key = raw.toLowerCase().replace(/[\s-]+/g, "_");
	const hit = COMMON_CHEM_ALIASES[key] ?? COMMON_CHEM_ALIASES[raw.toLowerCase()];
	if (hit) return { smiles: hit.smiles, defaultLabel: hit.label };
	return { smiles: raw };
}

function parseSpeciesItem(raw: string): ChemSpecies | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	// Supports `SMILES (Label)` or `SMILES [Label]` or `Label: SMILES`
	const parenMatch = /^([^\s()[\]]+)\s*(?:\(([^)]+)\)|\[([^\]]+)\])$/.exec(trimmed);
	if (parenMatch) {
		const resolved = resolveCommonChemSmiles(parenMatch[1]!);
		return {
			smiles: resolved.smiles,
			label: (parenMatch[2] ?? parenMatch[3] ?? resolved.defaultLabel)?.trim(),
		};
	}
	const resolved = resolveCommonChemSmiles(trimmed);
	return {
		smiles: resolved.smiles,
		...(resolved.defaultLabel ? { label: resolved.defaultLabel } : {}),
	};
}

function splitSpeciesList(side: string): ChemSpecies[] {
	// Split on ` + ` (surrounded by spaces so `+` formal charges like `[NH4+]` are preserved!)
	return side
		.split(/\s+\+\s+/)
		.map(parseSpeciesItem)
		.filter((item): item is ChemSpecies => item !== null);
}

/**
 * Parses a ```chem or ```smiles fenced code block.
 * Supports:
 * 1. Single-line SMILES or `SMILES | Title | Note`
 * 2. Reaction syntax: `Reactant1 + Reactant2 >> Product1 + Product2 | Title | Conditions`
 *    (also accepts `->` or `⟶` surrounded by spaces)
 * 3. Key-value lines (`title:`, `conditions:`, `note:`, `reaction:` / `smiles:`)
 */
export function parseChemFence(source: string): ParsedChemBlock {
	const lines = source
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("//"));

	let title: string | undefined;
	let conditions: string | undefined;
	let note: string | undefined;
	const exprLines: string[] = [];

	for (const line of lines) {
		const kv = /^(title|caption|conditions?|catalyst|note|summary|smiles|reaction)\s*:\s*(.+)$/i.exec(line);
		if (kv) {
			const k = kv[1]!.toLowerCase();
			const v = kv[2]!.trim();
			if (k === "title" || k === "caption") title = v;
			else if (k.startsWith("condition") || k === "catalyst") conditions = v;
			else if (k === "note" || k === "summary") note = v;
			else exprLines.push(v);
		} else {
			exprLines.push(line);
		}
	}

	const mainLine = exprLines[0] ?? "";
	const pipeParts = mainLine.split("|").map((p) => p.trim());
	const chemExpr = pipeParts[0] ?? "";
	if (!title && pipeParts[1]) title = pipeParts[1];
	if (!note && pipeParts[2]) note = pipeParts[2];
	if (!note && exprLines.length > 1) {
		// Multiple species lines: treat each line as an independent molecule in a comparison row
		const multi = exprLines
			.map((l) => {
				const [s, lbl] = l.split("|").map((p) => p.trim());
				const sp = parseSpeciesItem(s ?? "");
				if (!sp) return null;
				return lbl ? { ...sp, label: lbl } : sp;
			})
			.filter((x): x is ChemSpecies => x !== null);
		if (multi.length > 1 && !chemExpr.includes(">>") && !/\s(?:->|⟶)\s/.test(chemExpr)) {
			return {
				kind: "molecule",
				...(title ? { title } : {}),
				...(conditions ? { conditions } : {}),
				...(note ? { note } : {}),
				reactants: multi,
				products: [],
			};
		}
	}

	const reactionSplit = chemExpr.includes(">>")
		? chemExpr.split(">>")
		: /\s(?:->|⟶|=>)\s/.test(chemExpr)
			? chemExpr.split(/\s(?:->|⟶|=>)\s/)
			: null;

	if (reactionSplit && reactionSplit.length >= 2) {
		const left = splitSpeciesList(reactionSplit[0]!);
		const right = splitSpeciesList(reactionSplit.slice(1).join(" + "));
		return {
			kind: "reaction",
			...(title ? { title } : {}),
			...(conditions ? { conditions } : {}),
			...(note ? { note } : {}),
			reactants: left,
			products: right,
		};
	}

	const single = splitSpeciesList(chemExpr);
	return {
		kind: "molecule",
		...(title ? { title } : {}),
		...(conditions ? { conditions } : {}),
		...(note ? { note } : {}),
		reactants: single,
		products: [],
	};
}

/** Clean the first SVG document in a diagram block, including in Node exports. */
export function sanitizeInlineSvg(raw: string): string | null {
	const svgStart = raw.search(/<svg(?=[\s/>])/i);
	if (svgStart < 0) return null;
	const source = raw.slice(svgStart);
	const close = Math.max(source.toLowerCase().lastIndexOf("</svg>"), -1);
	const markup = close >= 0 ? source.slice(0, close + 6) : /^<svg\s[^<>]*\/>/i.exec(source)?.[0];
	if (!markup) return null;
	const doc = new DOMParser().parseFromString(markup, "image/svg+xml") as unknown as Document;
	const svg = doc.documentElement;
	if (svg?.localName !== "svg") return null;
	cleanSvgMarkup(svg);
	fitSvgWithoutWidth(svg);
	return svg.outerHTML;
}

export const illustrateInputSchema = Type.Object({
	mode: Type.Union([Type.Literal("generate"), Type.Literal("search")], {
		description:
			"'generate' creates a bespoke educational diagram/illustration using the configured image generation model (default codex/gpt-image-2 via Magpie); 'search' retrieves verified open-license scientific figures from Wikimedia Commons / PubChem.",
	}),
	promptOrQuery: Type.String({
		minLength: 1,
		description:
			"For 'generate': detailed visual prompt describing the scientific/engineering illustration, clean white/light background, clear visual structure, minimal text clutter. For 'search': concise English scientific search keywords (e.g. 'epoxide ring opening mechanism' or 'bisphenol A diglycidyl ether').",
	}),
	caption: Type.String({
		minLength: 1,
		description: "Clear caption in the learner's language explaining what to observe in the illustration.",
	}),
	model: Type.Optional(
		Type.Union([
			Type.Literal("codex/gpt-image-2"),
			Type.Literal("ai-studio/gemini-3.1-flash-image"),
			Type.Literal("ai-studio/gemini-nano-banana-2.1"),
		]),
	),
});

export type IllustrateInput = Static<typeof illustrateInputSchema>;

export interface IllustrateItem {
	id: string;
	imageUrl: string;
	caption: string;
	mode: "generate" | "search";
	sourceLabel: string;
	attributionUrl?: string;
	modelUsed?: string;
}

export interface IllustrateToolDetails {
	kind: "illustrate";
	items: IllustrateItem[];
}
