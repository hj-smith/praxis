/** Shared Markdown/TeX boundaries for legacy delimiter compatibility and
 * display-only tool-content recovery. Source arguments are never rewritten. */
import {
	canParseTex, knownTexCommand, mapMathContent, numericPercentEscape, outsideTexComments,
	readContentSpans, recoverDocumentLayout, texRanges,
} from "./content-reader.ts";

const escaped = (text: string, i: number) => {
	let n = 0; while (i > 0 && text[--i] === "\\") n++;
	return n % 2 === 1;
};

/** Preserve the legacy list-continuation policy: indented display math
 * degrades to inline rather than disrupting list structure. Literal code
 * indentation is already protected by the shared reader. */
function indented(text: string, i: number): boolean {
	const prefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
	return prefix.length > 0 && /^[ \t]+$/.test(prefix);
}
function blockPosition(text: string, i: number): boolean {
	return /^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", i - 1) + 1, i));
}

/** micromark closes native single-dollar spans at escaped dollars too.
 * Replace an intended literal dollar with equivalent dollar-free TeX before
 * tokenization. Code, prose, unbalanced spans and display dollars stay raw. */
function replaceEscapedDollars(content: string): string {
	let out = "";
	for (let i = 0; i < content.length; i++) {
		if (content[i] === "\\" && content[i + 1] === "$" && !escaped(content, i)) {
			out += "\\text{\\textdollar}"; i++;
		} else out += content[i];
	}
	return out;
}

/** Read old \(...\)/\[...\] syntax without touching literal content or
 * reparsing native math as Markdown. Dollar authoring remains native. */
export function transformMathDelimiters(markdown: string): string {
	let offset = 0;
	return readContentSpans(markdown).map(span => {
		const start = offset; offset += span.raw.length;
		if (span.kind !== "math") return span.raw;
		if (span.open === "$") return "$" + replaceEscapedDollars(span.body) + span.close;
		if (span.open !== "\\(" && span.open !== "\\[") return span.raw;
		const body = span.body.trim();
		if (!body) return span.raw;
		if (span.open === "\\(") return `$$${body}$$`;
		if (indented(markdown, start)) return `$$${body.replace(/\s*\n\s*/g, " ")}$$`;
		const before = blockPosition(markdown, start) ? "" : "\n\n";
		const end = start + span.raw.length;
		const after = end === markdown.length || markdown[end] === "\n" ? "" : "\n\n";
		return `${before}$$\n${body}\n$$${after}`;
	}).join("");
}

const DEBRIS: Record<string, string> = {
	"\b": "\\b", "\t": "\\t", "\v": "\\v", "\f": "\\f", "\r": "\\r",
};

/** Recover JSON-swallowed command prefixes only in recognized math, never
 * in code or genuine TeX comments. Restore all debris in one pass. Physical
 * display newlines and CRLF remain source whitespace. Inline LF recovery is
 * limited to complete known n-command names. Under the approved typical-
 * model-authoring policy this includes newline+u→nu in inline math only;
 * already-correct commands are never decoded into whitespace. */
export function restoreMathEscapes(text: string): string {
	if (!/[\b\t\n\v\f\r]/.test(text)) return text;
	return mapMathContent(text, (body, display) => outsideTexComments(body, part => {
		const restored = part.replace(/[\b\t\v\f\r]/g, (char, offset: number) => {
			if (char === "\r" && part[offset + 1] === "\n") return char;
			const suffix = /^[A-Za-z]+/.exec(part.slice(offset + 1))?.[0];
			return suffix && knownTexCommand(DEBRIS[char]!.slice(1) + suffix) ? DEBRIS[char]! : char;
		});
		if (display) return restored;
		return restored.replace(/\n([A-Za-z]+)/g, (whole, suffix: string) =>
			knownTexCommand("n" + suffix) ? "\\n" + suffix : whole);
	}));
}

const commandSymbol = /[,;:!|{}%]/;

/** Decode prefixes and row separators according to ORIGINAL TeX context.
 * A native pair is literal; an encoded pair supplies a factor, so an encoded
 * four-backslash row becomes TWO, never a command prefix. Unknown commands
 * without that structural evidence are left alone. */
function recoverCommandRuns(inner: string, display: boolean): string {
	const ranges = texRanges(inner);
	const hasOverescapedCommand = [...inner.matchAll(/(?:^|[^\\])((?:\\\\)+)([A-Za-z]{2,})/g)]
		.some((match) => knownTexCommand(match[2]!));
	const recovered = inner.replace(/\\+/g, (run: string, offset: number) => {
		const contexts = ranges.filter(r => offset >= r.start && offset < r.end);
		if (contexts.some(r => r.kind === "row" || r.kind === "comment") || run.length % 2 !== 0) return run;
		const next = inner[offset + run.length] ?? "";
		const encoded = contexts.filter(r => r.kind === "encoded").at(-1);
		const word = /^[A-Za-z]+/.exec(inner.slice(offset + run.length))?.[0];
		const afterSpaceCmd = next === " "
			? /^\\+([A-Za-z]{2,})/.exec(inner.slice(offset + run.length + 1))?.[1]
			: undefined;
		const followsCommand = Boolean(afterSpaceCmd && knownTexCommand(afterSpaceCmd));
		if (encoded) {
			const factor = encoded.factor!;
			const rows = run.length % (2 * factor) === 0;
			const controlSpace = next === " " && followsCommand && run.length === factor;
			const command = word ? knownTexCommand(word) : (commandSymbol.test(next) || controlSpace);
			if (run.length % factor === 0 && (rows || command)) return "\\".repeat(run.length / factor);
			return run;
		}
		if (next === "%") return numericPercentEscape(inner, offset + run.length) ? "\\" : run;
		if (word) return word.length > 1 && knownTexCommand(word) ? "\\" : run;
		if (next === " ") {
			const tailAfterSpace = inner.slice(offset + run.length + 1);
			if (followsCommand || (!display && hasOverescapedCommand && tailAfterSpace.length > 0 && !/^[ \t]*[\r\n&[\]]/.test(tailAfterSpace))) {
				return "\\";
			}
			return run;
		}
		return next && commandSymbol.test(next) ? "\\" : run;
	});
	// Structural evidence is primary (parse success cannot prove row
	// preservation). As an additional guard, never turn parseable source into
	// a parse failure through partial command recovery.
	if (recovered !== inner && !canParseTex(recovered, display) && canParseTex(inner, display)) return inner;
	return recovered;
}

export function healOverescapedCommands(text: string): string {
	return text.includes("\\\\") ? mapMathContent(text, recoverCommandRuns) : text;
}

const SHORT_SUBSCRIPT_WORDS = /^(?:obs|max|min|eq|eff|tot|cat|rxn|avg|std|net|rel|abs|int|ext|rev|fwd|deg|gel|sol|liq|gas|ads|des|TS|H2O|N2)$/i;

function formatScriptAtom(raw: string): string {
	if (raw.startsWith("{") && raw.endsWith("}")) return raw;
	if (/^[\u4e00-\u9fff]+$/.test(raw)) return `{\\text{${raw}}}`;
	if (raw === "H2O") return `{\\text{H}_2\\text{O}}`;
	if (raw === "N2") return `{\\text{N}2}`;
	if (raw.length > 1) return `{\\text{${raw}}}`;
	return raw;
}

function formatScriptPair(script: string): string {
	return script.replace(/([_^])(\{[^}\s]+\}|[\u4e00-\u9fff]{1,4}|[A-Za-z0-9]+)/g, (_m, op: string, atom: string) =>
		`${op}${formatScriptAtom(atom)}`);
}

function safeInlineTex(tex: string, raw: string): string {
	return canParseTex(tex, false) ? `$${tex}$` : raw;
}

function wrapBareMathInProse(prose: string): string {
	if (!/[_^]/.test(prose)) return prose;
	// 1. Concentration-time / bracketed species with scripts, e.g. t[cat]_T^n, [cat]_T^n, [A]_0
	let out = prose.replace(
		/(?<![A-Za-z0-9_/$\\])([A-Za-z]?)\[([A-Za-z0-9+\-·]{1,6})\]((?:[_^](?:\{[^}\s]+\}|[\u4e00-\u9fff]{1,4}|[A-Za-z0-9]{1,4})){1,2})(?![A-Za-z0-9_])/g,
		(raw, lead: string, inner: string, scripts: string) => {
			const species = /^[A-Za-z]{2,}$/.test(inner) ? `\\text{${inner}}` : inner;
			return safeInlineTex(`${lead}[${species}]${formatScriptPair(scripts)}`, raw);
		},
	);
	// 2. Free-energy / thermodynamic delta symbols with scripts, e.g. ΔG‡_翻盘, ΔG‡_max
	out = out.replace(
		/(?<![A-Za-z0-9_/$\\])([Δ∆])([GHSAEF])(‡)?((?:[_^](?:\{[^}\s]+\}|[\u4e00-\u9fff]{1,4}|[A-Za-z0-9]{1,6})){1,2})(?![A-Za-z0-9_])/g,
		(raw, _delta: string, sym: string, dagger: string | undefined, scripts: string) => {
			const tex = `\\Delta ${sym}${dagger ? "^\\ddagger" : ""}${formatScriptPair(scripts)}`;
			return safeInlineTex(tex, raw);
		},
	);
	// 3. Function-wrapped transition state terms, e.g. G(TS_Y), G(TS_X)
	out = out.replace(
		/(?<![A-Za-z0-9_/$\\])([GHSEAF])\(TS_([A-Za-z0-9]{1,4})\)(?![A-Za-z0-9_])/g,
		(raw, fn: string, sub: string) => safeInlineTex(`${fn}(\\text{TS}_${formatScriptAtom(sub)})`, raw),
	);
	// 4. Standalone transition-state symbols, e.g. TS_X, TS_Y, TS_1
	out = out.replace(
		/(?<![A-Za-z0-9_/$\\])TS_([A-Za-z0-9]{1,4})(?![A-Za-z0-9_])/g,
		(raw, sub: string) => safeInlineTex(`\\text{TS}_${formatScriptAtom(sub)}`, raw),
	);
	// 5. Single-letter math/phys-chem symbols with scripts (strictly excluding snake_case code words & URLs)
	out = out.replace(
		/(?<![A-Za-z0-9_./$\\:])([A-Za-z])((?:[_^](?:\{[^}\s]+\}|[\u4e00-\u9fff]{1,3}|[A-Za-z0-9]{1,4})){1,2})(?![A-Za-z0-9_./])/g,
		(raw, sym: string, scripts: string) => {
			// Guard against multi-letter lowercase words or non-scientific abbreviations after underscore
			const subMatch = /^_([A-Za-z0-9]{2,})$/.exec(scripts);
			if (subMatch && !SHORT_SUBSCRIPT_WORDS.test(subMatch[1]!) && !/^\d+$/.test(subMatch[1]!)) return raw;
			return safeInlineTex(`${sym}${formatScriptPair(scripts)}`, raw);
		},
	);
	return out;
}

/** Promote unescaped ASCII chemistry/physics script formulas (e.g. t[cat]_T^n,
 * G(TS_Y), ΔG‡_翻盘) in prose — and inline backtick spans that clearly wrap a
 * bare concentration/thermodynamic formula — to standard inline KaTeX.
 * Fenced code, existing math, URLs and snake_case identifiers stay untouched. */
export function wrapBareMathFormulas(text: string): string {
	if (!/[_^]/.test(text)) return text;
	return readContentSpans(text).map((span) => {
		if (span.kind === "prose") return wrapBareMathInProse(span.raw);
		if (span.kind === "code" && span.raw.startsWith("`") && !span.raw.startsWith("```") && span.raw.endsWith("`")) {
			const inner = span.raw.slice(1, -1);
			if (!/[\s$\\]/.test(inner) && (/^[A-Za-z]?\[[A-Za-z0-9+\-·]{1,6}\](?:[_^](?:\{[^}\s]+\}|[A-Za-z0-9]{1,4})){1,2}$/.test(inner)
				|| /^[Δ∆][GHSAEF]‡?(?:[_^](?:\{[^}\s]+\}|[\u4e00-\u9fff]{1,4}|[A-Za-z0-9]{1,6})){1,2}$/.test(inner))) {
				return wrapBareMathInProse(inner);
			}
		}
		return span.raw;
	}).join("");
}

/** Presentation-only, language-independent recovery. Shape parsing, saved
 * identities, grading and model history must use the unprojected source. */
export function repairMathForDisplay(text: string): string {
	return wrapBareMathFormulas(healOverescapedCommands(restoreMathEscapes(recoverDocumentLayout(text))));
}
