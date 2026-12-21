/**
 * Streaming repetition-loop guard: detects degenerate repetitive tails in
 * assistant `text` / `thinking` blocks and computes the exact trim index back
 * to clean prose while avoiding false positives on Markdown tables, fenced
 * code blocks (code / plot JSON / SVG / Mermaid), LaTeX math/matrices, normal
 * multi-section `---` prose, and varied lists.
 */

export const REPETITION_ABORT_MESSAGE =
	"检测到模型输出陷入复读循环，已自动中止并保留前文；请点击重试继续。";

export interface RepetitionGuardHit {
	triggered: true;
	trimIndex: number;
	reason: string;
}

const TAIL_WINDOW_CHARS = 8_192;
const MIN_PERIOD = 2;
const SHORT_PERIOD_MAX = 40;
const SHORT_PERIOD_MIN_REPS = 12;
const SHORT_PERIOD_MIN_TOTAL = 120;
const LONG_PERIOD_MAX = 240;
const LONG_PERIOD_MIN_REPS = 6;
const LONG_PERIOD_MIN_TOTAL = 260;
const SINGLE_CHAR_MIN_RUN = 200;
const HR_SHORT_LINE_MAX_CHARS = 20;
const HR_SHORT_MIN_GROUPS = 12;
const MIN_GUARD_LENGTH = 60;
const DEFAULT_MIN_CHECK_LENGTH = 64;
const DEFAULT_CHECK_STEP_CHARS = 64;

const HR_LINE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;
const TABLE_SEP_LINE_RE = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const MATH_ENV_BEGIN_RE = /\\begin\{(?:equation|align|aligned|gather|gathered|multline|eqnarray|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|smallmatrix|array|cases|split)\*?\}/g;
const MATH_ENV_END_RE = /\\end\{(?:equation|align|aligned|gather|gathered|multline|eqnarray|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix|smallmatrix|array|cases|split)\*?\}/g;

interface LineSpan {
	start: number;
	end: number;
	trimmed: string;
}

interface SyntaxContext {
	inCodeFence: boolean;
	inMathBlock: boolean;
}

function isHrLine(trimmed: string): boolean {
	return HR_LINE_RE.test(trimmed);
}

function isStallShortLine(trimmed: string): boolean {
	if (!trimmed || trimmed.length > HR_SHORT_LINE_MAX_CHARS) return false;
	if (isHrLine(trimmed)) return false;
	// Exclude tables, LaTeX/math fragments, headings, and code fences.
	if (trimmed.includes("|") || trimmed.includes("$") || trimmed.includes("\\") || trimmed.includes("&")) return false;
	if (trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed.startsWith("~~~")) return false;
	return true;
}

function splitLinesWithOffsets(text: string, baseOffset: number): LineSpan[] {
	const lines: LineSpan[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) {
			const end = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
			lines.push({
				start: baseOffset + start,
				end: baseOffset + end,
				trimmed: text.slice(start, end).trim(),
			});
			start = i + 1;
		}
	}
	if (start <= text.length) {
		const end = text.length > start && text.charCodeAt(text.length - 1) === 13 ? text.length - 1 : text.length;
		lines.push({
			start: baseOffset + start,
			end: baseOffset + end,
			trimmed: text.slice(start, end).trim(),
		});
	}
	return lines;
}

function trimTrailingWhitespaceIndex(text: string, index: number): number {
	let pos = Math.max(0, Math.min(index, text.length));
	while (pos > 0) {
		const code = text.charCodeAt(pos - 1);
		if (code === 32 || code === 9 || code === 10 || code === 13 || code === 0x3000) {
			pos--;
		} else {
			break;
		}
	}
	return pos;
}

/** Count unescaped occurrences of `$$` on one line. */
function countUnescapedDoubleDollar(line: string): number {
	let count = 0;
	for (let i = 0; i < line.length - 1; i++) {
		if (line.charCodeAt(i) === 92) {
			i++;
			continue;
		}
		if (line.charCodeAt(i) === 36 && line.charCodeAt(i + 1) === 36) {
			count++;
			i++;
		}
	}
	return count;
}

function countUnescapedToken(line: string, token: "\\[" | "\\]"): number {
	let count = 0;
	for (let i = 0; i < line.length - 1; i++) {
		if (line.charCodeAt(i) === 92 && line.charCodeAt(i + 1) === 92) {
			i++;
			continue;
		}
		if (line[i] === token[0] && line[i + 1] === token[1]) {
			count++;
			i++;
		}
	}
	return count;
}

/**
 * Compute whether `offset` sits inside an open fenced code block or block math
 * environment by scanning lines in `text.slice(0, offset)`. Only invoked after
 * a tail repetition candidate is found, so normal streaming pays zero cost.
 */
function syntaxContextAt(text: string, offset: number): SyntaxContext {
	const prefix = text.slice(0, offset);
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;
	let inDollarBlock = false;
	let bracketMathDepth = 0;
	let envMathDepth = 0;

	let lineStart = 0;
	while (lineStart <= prefix.length) {
		const nl = prefix.indexOf("\n", lineStart);
		const lineEnd = nl === -1 ? prefix.length : nl;
		const line = prefix.slice(lineStart, lineEnd).replace(/\r$/, "");
		lineStart = nl === -1 ? prefix.length + 1 : nl + 1;

		if (fenceChar !== null) {
			const trimmed = line.trim();
			if (trimmed.length >= fenceLen && trimmed[0] === fenceChar) {
				let allFence = true;
				for (let i = 1; i < trimmed.length; i++) {
					if (trimmed[i] !== fenceChar) {
						allFence = false;
						break;
					}
				}
				if (allFence) {
					fenceChar = null;
					fenceLen = 0;
				}
			}
			continue;
		}

		const openMatch = FENCE_OPEN_RE.exec(line);
		if (openMatch) {
			const marker = openMatch[1]!;
			const info = openMatch[2] ?? "";
			const ch = marker[0] as "`" | "~";
			// CommonMark: backtick fence info strings cannot contain backticks
			// (avoids mistaking inline ```code``` for an unclosed multiline fence).
			if (ch === "~" || !info.includes("`")) {
				fenceChar = ch;
				fenceLen = marker.length;
				continue;
			}
		}

		if (countUnescapedDoubleDollar(line) % 2 === 1) {
			inDollarBlock = !inDollarBlock;
		}
		bracketMathDepth = Math.max(0, bracketMathDepth + countUnescapedToken(line, "\\[") - countUnescapedToken(line, "\\]"));
		const begins = line.match(MATH_ENV_BEGIN_RE)?.length ?? 0;
		const ends = line.match(MATH_ENV_END_RE)?.length ?? 0;
		envMathDepth = Math.max(0, envMathDepth + begins - ends);
	}

	return {
		inCodeFence: fenceChar !== null,
		inMathBlock: inDollarBlock || bracketMathDepth > 0 || envMathDepth > 0,
	};
}

function isMarkdownTableRegion(slice: string): boolean {
	const rawLines = slice.split(/\r?\n/);
	let nonEmpty = 0;
	let pipeLines = 0;
	let multiPipeOrSep = false;
	for (const raw of rawLines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		nonEmpty++;
		if (TABLE_SEP_LINE_RE.test(trimmed)) {
			pipeLines++;
			multiPipeOrSep = true;
			continue;
		}
		const pipes = trimmed.split("|").length - 1;
		if (pipes >= 1) {
			pipeLines++;
			if (pipes >= 2) multiPipeOrSep = true;
		}
	}
	return nonEmpty > 0 && multiPipeOrSep && pipeLines * 2 >= nonEmpty;
}

function isLatexMathRegion(slice: string): boolean {
	if (slice.includes("$$") || slice.includes("\\begin{") || slice.includes("\\end{")) return true;
	if (slice.includes("\\\\") && slice.includes("&")) return true;
	return false;
}

function containsHrLine(slice: string): boolean {
	for (const raw of slice.split(/\r?\n/)) {
		if (isHrLine(raw.trim())) return true;
	}
	return false;
}

/**
 * Walk backwards over trailing `HR + optional 1 short non-formula non-table line`
 * stall groups in `text.slice(0, endOffset)`.
 */
function scanTrailingHrShortGroups(text: string, endOffset: number): { groups: number; startOffset: number } {
	const lines = splitLinesWithOffsets(text.slice(0, endOffset), 0);
	let i = lines.length - 1;
	while (i >= 0 && lines[i]!.trimmed === "") i--;
	if (i < 0) return { groups: 0, startOffset: endOffset };

	let groups = 0;
	let earliestHrStart = endOffset;

	while (i >= 0) {
		const line = lines[i]!;
		if (line.trimmed === "") {
			i--;
			continue;
		}
		if (isHrLine(line.trimmed)) {
			groups++;
			earliestHrStart = line.start;
			i--;
			continue;
		}
		if (isStallShortLine(line.trimmed)) {
			let j = i - 1;
			while (j >= 0 && lines[j]!.trimmed === "") j--;
			if (j >= 0 && isHrLine(lines[j]!.trimmed)) {
				groups++;
				earliestHrStart = lines[j]!.start;
				i = j - 1;
				continue;
			}
		}
		break;
	}

	return { groups, startOffset: earliestHrStart };
}

/**
 * Trim any trailing dangling separator line (`---`/`***`/`___`) at `offset`
 * so clean prose never ends with a half-broken divider.
 */
function stripDanglingHrAtEnd(text: string, offset: number): number {
	const trimmedEnd = trimTrailingWhitespaceIndex(text, offset);
	if (trimmedEnd === 0) return 0;
	const lastNl = text.lastIndexOf("\n", trimmedEnd - 1);
	const lineStart = lastNl === -1 ? 0 : lastNl + 1;
	const lastLine = text.slice(lineStart, trimmedEnd).trim();
	if (isHrLine(lastLine)) {
		return trimTrailingWhitespaceIndex(text, lineStart);
	}
	return trimmedEnd;
}

function detectSingleCharRun(text: string, win: string, baseOffset: number): RepetitionGuardHit | null {
	const n = win.length;
	if (n < SINGLE_CHAR_MIN_RUN) return null;
	const ch = win.charCodeAt(n - 1);
	let run = 1;
	while (run < n && win.charCodeAt(n - 1 - run) === ch) run++;
	if (run < SINGLE_CHAR_MIN_RUN) return null;

	let loopStart = baseOffset + (n - run);
	while (loopStart > 0 && text.charCodeAt(loopStart - 1) === ch) loopStart--;

	const ctx = syntaxContextAt(text, loopStart);
	if (ctx.inCodeFence || ctx.inMathBlock) return null;

	// Exempt table separator/padding lines containing pipes.
	const lineStart = text.lastIndexOf("\n", Math.max(0, loopStart - 1)) + 1;
	const lineSlice = text.slice(lineStart);
	if (lineSlice.includes("|")) return null;

	return {
		triggered: true,
		trimIndex: stripDanglingHrAtEnd(text, loopStart),
		reason: "single-char-run",
	};
}

function detectHrShortLineStall(text: string, baseOffset: number): RepetitionGuardHit | null {
	// Quick scan on the tail window first; expand to full text only if the stall
	// reaches the window boundary.
	const winSlice = text.slice(baseOffset);
	const winScan = scanTrailingHrShortGroups(winSlice, winSlice.length);
	if (winScan.groups < HR_SHORT_MIN_GROUPS) return null;

	let startOffset = baseOffset + winScan.startOffset;
	if (baseOffset > 0 && winScan.startOffset <= 64) {
		const fullScan = scanTrailingHrShortGroups(text, text.length);
		startOffset = fullScan.startOffset;
	}

	const ctx = syntaxContextAt(text, startOffset);
	if (ctx.inCodeFence || ctx.inMathBlock) return null;

	return {
		triggered: true,
		trimIndex: trimTrailingWhitespaceIndex(text, startOffset),
		reason: "hr-short-line-stall",
	};
}

function detectExactPeriodLoop(text: string, win: string, baseOffset: number): RepetitionGuardHit | null {
	const n = win.length;
	const maxPeriod = Math.min(LONG_PERIOD_MAX, Math.floor(n / LONG_PERIOD_MIN_REPS));

	for (let p = MIN_PERIOD; p <= maxPeriod; p++) {
		const minReps = p <= SHORT_PERIOD_MAX ? SHORT_PERIOD_MIN_REPS : LONG_PERIOD_MIN_REPS;
		const minTotal = p <= SHORT_PERIOD_MAX ? SHORT_PERIOD_MIN_TOTAL : LONG_PERIOD_MIN_TOTAL;
		const needLen = Math.max(minTotal, p * minReps);
		if (n < needLen) continue;

		// Fast O(1) rejection before scanning backwards.
		if (
			win.charCodeAt(n - 1) !== win.charCodeAt(n - 1 - p) ||
			win.charCodeAt(n - p) !== win.charCodeAt(n - 2 * p)
		) {
			continue;
		}

		let i = n - 1;
		while (i >= p && win.charCodeAt(i) === win.charCodeAt(i - p)) i--;
		// `i` is the first index where win[i] !== win[i - p] (or i < p), so the
		// periodic suffix starts at `startWin = i - p + 1` (clamped at 0).
		const startWin = Math.max(0, i - p + 1);
		const totalLen = n - startWin;
		const reps = Math.floor(totalLen / p);
		if (reps < minReps || totalLen < minTotal) continue;

		let loopStart = baseOffset + startWin;
		if (startWin === 0 && baseOffset > 0) {
			while (loopStart > 0 && text.charCodeAt(loopStart - 1) === text.charCodeAt(loopStart - 1 + p)) {
				loopStart--;
			}
		}
		// If backwards periodic extension greedily ate a short matching suffix at
		// the end of the preceding clean line (e.g. a trailing "." before "\n"),
		// snap `loopStart` forward to the start of the first repeated line.
		if (loopStart > 0 && text.charCodeAt(loopStart - 1) !== 10) {
			const lineStart = text.lastIndexOf("\n", loopStart - 1) + 1;
			const nextNl = text.indexOf("\n", loopStart);
			if (
				nextNl !== -1 &&
				nextNl - loopStart < p / 2 &&
				text.slice(lineStart, loopStart).trim().length > 0 &&
				text.length - (nextNl + 1) >= needLen
			) {
				loopStart = nextNl + 1;
			}
		}

		const ctx = syntaxContextAt(text, loopStart);
		if (ctx.inCodeFence || ctx.inMathBlock) continue;

		const matched = text.slice(loopStart);
		if (isMarkdownTableRegion(matched) || isLatexMathRegion(matched)) continue;

		// Backtrack over immediately preceding divider + short-line stall groups
		// (e.g. `---\n\n作答如下：\n\n---\n\n请作答：` right before `---\n\n.`).
		let trimStart = loopStart;
		const matchedHasHr = containsHrLine(matched);
		const prefixBacktrack = scanTrailingHrShortGroups(text, loopStart);
		if (prefixBacktrack.groups >= 2 || (matchedHasHr && prefixBacktrack.groups >= 1)) {
			const backCtx = syntaxContextAt(text, prefixBacktrack.startOffset);
			if (!backCtx.inCodeFence && !backCtx.inMathBlock) {
				trimStart = prefixBacktrack.startOffset;
			}
		}

		return {
			triggered: true,
			trimIndex: stripDanglingHrAtEnd(text, trimStart),
			reason: `exact-period:${p}x${reps}`,
		};
	}

	return null;
}

/**
 * Inspect the tail of a streaming assistant `text` or `thinking` string for a
 * repetition loop. Returns `null` when clean, or `{ triggered: true, trimIndex, reason }`.
 */
export function detectRepetitionLoop(text: string): RepetitionGuardHit | null {
	if (text.length < MIN_GUARD_LENGTH) return null;
	const baseOffset = Math.max(0, text.length - TAIL_WINDOW_CHARS);
	const win = baseOffset === 0 ? text : text.slice(baseOffset);

	return (
		detectSingleCharRun(text, win, baseOffset) ??
		detectHrShortLineStall(text, baseOffset) ??
		detectExactPeriodLoop(text, win, baseOffset)
	);
}

export interface RepetitionStreamGuardOptions {
	minCheckLength?: number;
	stepChars?: number;
}

export interface RepetitionStreamGuard {
	reset(): void;
	checkBlock(blockIndex: number, blockType: "text" | "thinking", content: string): RepetitionGuardHit | null;
}

/**
 * Throttled per-block guard for high-frequency streaming `message_update` events.
 * Only scans a block once it crosses `minCheckLength` and grows by at least `stepChars`.
 */
export function createRepetitionStreamGuard(options: RepetitionStreamGuardOptions = {}): RepetitionStreamGuard {
	const minCheckLength = options.minCheckLength ?? DEFAULT_MIN_CHECK_LENGTH;
	const stepChars = options.stepChars ?? DEFAULT_CHECK_STEP_CHARS;
	const lastChecked = new Map<string, number>();

	return {
		reset() {
			lastChecked.clear();
		},
		checkBlock(blockIndex, blockType, content) {
			if (content.length < minCheckLength) return null;
			const key = `${blockIndex}:${blockType}`;
			const prev = lastChecked.get(key) ?? 0;
			if (content.length - prev < stepChars) return null;
			lastChecked.set(key, content.length);
			return detectRepetitionLoop(content);
		},
	};
}
