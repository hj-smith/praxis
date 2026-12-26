import type { GraphNode } from "./contracts/graph.ts";
import { createGraphSourceMatcher, type SourcePassage } from "./graph-source-anchor.ts";
import type { NodeLearnMemory, NodeLearnState } from "./graph-terrain.ts";
import type { ReviewEvent } from "./review.ts";

const THREE_DAYS = 3 * 86_400_000;
export const SOURCE_STUDY_MASTERY = 0.8;
export const sourceStudyHref = (id: string) => `/sources/${encodeURIComponent(id)}`;
export const sourceReaderHref = (filePath: string) => `/read?filePath=${encodeURIComponent(filePath)}`;

export type SourceStudyStatus = "steady" | "fresh" | "taught" | "unseen" | "stuck";
export const emptyStudyCounts = (): Record<SourceStudyStatus, number> => ({ steady: 0, fresh: 0, taught: 0, unseen: 0, stuck: 0 });

export type SourceStudyPacing = "fast" | "standard" | "deep";
export const SOURCE_LESSON_POINTS_FAST = 3;
export const SOURCE_LESSON_POINTS = 4;
export const SOURCE_LESSON_POINTS_DEEP = 8;
export const SOURCE_POINT_MINUTES = 2.5;

export function sourceLessonPointLimit(pacing: SourceStudyPacing = "standard"): number {
	return pacing === "fast" ? SOURCE_LESSON_POINTS_FAST : pacing === "deep" ? SOURCE_LESSON_POINTS_DEEP : SOURCE_LESSON_POINTS;
}

export function estimateSourceLessonMinutes(points: number): number {
	return Math.round(Math.max(1, points) * SOURCE_POINT_MINUTES * 10) / 10;
}

export const studyAnswerCorrect = ({ correct, grade }: ReviewEvent) => correct ?? grade >= 3;

export function sourceStudyStatus(
	state: NodeLearnState | undefined, memory: NodeLearnMemory | undefined, events: readonly ReviewEvent[],
): SourceStudyStatus {
	const last = events.at(-1);
	if (state?.struggling || (last && !studyAnswerCorrect(last))) return "stuck";
	if (last) {
		const passedSpacedReview = events.some((event, i) => i > 0 && studyAnswerCorrect(event) && event.at - events[i - 1]!.at >= THREE_DAYS);
		return passedSpacedReview && (memory?.retrievability ?? 0) >= SOURCE_STUDY_MASTERY ? "steady" : "fresh";
	}
	return state?.stage === "seen" || (state?.indirectGlow ?? 0) > 0 ? "taught" : "unseen";
}

const headingLine = /^(#{1,6})[ \t]+([^\n]+)|^(.+)\n(={3,}|-{3,})[ \t]*$/;
const frontMatter = /^(?:摘要|摘要与结论|前言|序言|引言|abstract|preface|introduction)$/i;
const contents = /^(?:目录|tableofcontents|contents)$/i;
const appendix = /^(?:附录|appendix)$/i;

export function sourceStudyChapters(nodes: readonly GraphNode[], passages: readonly SourcePassage[]) {
	const headings = passages.flatMap((passage, index) => {
		const match = headingLine.exec(passage.text.trim());
		return match ? [{ index, depth: match[1]?.length ?? (match[4]!.startsWith("=") ? 1 : 2),
			title: (match[2] ?? match[3]!).replace(/\s+#+\s*$/, "").trim() }] : [];
	});
	const normalized = (title: string) => title.replace(/\s/g, "");
	const first = headings[0];
	const rest = headings.slice(1);
	const minimum = Math.min(...rest.map(({ depth }) => depth));
	// A document title may precede both the abstract and the actual chapter headings.
	const hasDocumentTitle = first && !frontMatter.test(normalized(first.title)) && (
		first.depth < minimum && rest.length > 0 ||
		rest.some(({ depth, title }) => depth > first.depth && (frontMatter.test(normalized(title)) || contents.test(normalized(title)))) &&
		first.index < (rest.find(({ depth }) => depth === first.depth)?.index ?? Infinity));
	const body = hasDocumentTitle ? rest : headings;
	const level = Math.min(...body.filter(({ title }) => !contents.test(normalized(title))).map(({ depth }) => depth));
	const groups: { id: string; title: string; original?: { page: number; paragraph: number }; nodes: GraphNode[] }[] = [];
	const byPassage = new Map<string, (typeof groups)[number]>();
	const indexed: SourcePassage[] = [];
	const byIndex = new Map(body.map((heading) => [heading.index, heading]));
	let group: (typeof groups)[number] | undefined;
	let inAppendix = false;
	for (const [index, passage] of passages.entries()) {
		const heading = byIndex.get(index);
		if (heading) {
			const title = normalized(heading.title);
			if (contents.test(title)) group = undefined;
			else if (heading.depth === level || (!inAppendix && heading.depth === level + 1 &&
				((groups.length === 0 && frontMatter.test(title)) || appendix.test(title)))) {
				inAppendix = appendix.test(title);
				group = { id: `chapter-${groups.length + 1}`, title: heading.title,
					original: { page: passage.page, paragraph: passage.paragraph }, nodes: [] };
				groups.push(group);
			}
		}
		if (group) {
			indexed.push(passage);
			byPassage.set(`${passage.page}:${passage.paragraph}`, group);
		}
	}
	const match = createGraphSourceMatcher(indexed);
	const unplaced: (typeof groups)[number] = { id: "unplaced", title: "未定位", nodes: [] };
	for (const node of nodes) {
		const anchor = match(node);
		const chapter = anchor ? byPassage.get(`${anchor.page}:${anchor.paragraph}`)! : unplaced;
		chapter.nodes.push(node);
	}
	if (unplaced.nodes.length) groups.push(unplaced);
	return groups;
}

export function suggestSourceStudy(
	chapters: readonly { id: string; mastery: number; blindSpotNodeIds: readonly string[]; parked?: boolean }[],
	orderedReviewIds: readonly string[],
) {
	const reviewNodeIds = orderedReviewIds.slice(0, 2);
	const review = new Set(reviewNodeIds);
	const chapter = chapters.find(({ mastery, blindSpotNodeIds, parked }) => !parked && mastery < 80 && blindSpotNodeIds.some((id) => !review.has(id)));
	const blindSpotNodeIds = chapter?.blindSpotNodeIds.filter((id) => !review.has(id)) ?? [];
	if (!reviewNodeIds.length && !blindSpotNodeIds.length) return null;
	const points = Math.min(SOURCE_LESSON_POINTS, blindSpotNodeIds.length + reviewNodeIds.length || 1);
	return { chapterId: chapter?.id ?? null, reviewNodeIds, blindSpotNodeIds,
		minutes: estimateSourceLessonMinutes(points) };
}

export function chapterBlindSpots(
	conclusionIds: readonly string[], nodeIds: readonly string[], premises: (id: string) => readonly string[],
	available: (id: string) => boolean,
) {
	const target = conclusionIds.find(available);
	const route = target ? [...premises(target).filter(available).slice(-4), target] : [];
	return [...new Set([...route, ...nodeIds.filter(available)])].slice(0, 5);
}

const DOC_EXT_RE = /\.(?:pdf|md|markdown|txt|docx?|pptx?|xlsx?|html?|epub|rtf|tex|csv)$/i;
const DOI_TOKEN_RE = /(?:^|[\s_-])(?:doi[\s_:-]*)?10\.\d{4,9}[/_-][A-Za-z0-9._;()/:+-]+/gi;
const ARXIV_TOKEN_RE = /(?:^|[\s_-])arxiv[\s_:-]*\d{4}\.\d{4,5}(?:v\d+)?/gi;

/** Clean a raw source filename or title for human display: strips extensions,
 * copy counters, DOI/arXiv noise, and underscore separators without losing author/year/topic. */
export function formatSourceDisplayTitle(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const base = trimmed.split(/[\\/]/).pop() || trimmed;
	let title = base.replace(DOC_EXT_RE, "").replace(/(?:\s*\(\d+\))+\s*$/, "").trim();
	const withoutDoi = title.replace(DOI_TOKEN_RE, " ").replace(ARXIV_TOKEN_RE, " ").trim();
	if (withoutDoi) title = withoutDoi;
	title = title
		.replace(/_+/g, " ")
		.replace(/^[\s\-·_]+|[\s\-·_]+$/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
	const paperLead = /^([A-Z][A-Za-z'-]{1,24})\s+((?:19|20)\d{2})\s+(.+)$/.exec(title);
	if (paperLead) {
		title = `${paperLead[1]} (${paperLead[2]}) ${paperLead[3]}`;
	}
	return title || base.replace(DOC_EXT_RE, "") || trimmed;
}

const SECTION_ZH_MAP: ReadonlyArray<{ pattern: RegExp; name: string; mark: string }> = [
	{ pattern: /^(?:abstract|summary)$/i, name: "摘要", mark: "摘要" },
	{ pattern: /^(?:introduction|background|overview)$/i, name: "引言", mark: "引言" },
	{ pattern: /^(?:results?\s*(?:and|&)\s*discussion)$/i, name: "结果与讨论", mark: "结果" },
	{ pattern: /^(?:results?)$/i, name: "结果", mark: "结果" },
	{ pattern: /^(?:discussion)$/i, name: "讨论", mark: "讨论" },
	{ pattern: /^(?:experimental(?:\s+section)?|methods?|materials?\s*(?:and|&)\s*methods?|methodology)$/i, name: "实验方法", mark: "方法" },
	{ pattern: /^(?:conclusions?(?:\s*(?:and|&)\s*outlook)?)$/i, name: "结论", mark: "结论" },
	{ pattern: /^(?:supporting\s+information|supplementary\s+(?:information|material|materials|data))$/i, name: "附录", mark: "附录" },
	{ pattern: /^(?:appendix(?:\s+[A-Z0-9]+)?)$/i, name: "附录", mark: "附录" },
	{ pattern: /^(?:references|bibliography)$/i, name: "参考文献", mark: "文献" },
	{ pattern: /^(?:acknowledg(?:e)?ments?)$/i, name: "致谢", mark: "致谢" },
];

const DANGLING_ENGLISH_END = /\b(?:have|has|had|been|become|becomes|became|is|are|was|were|be|being|can|could|may|might|will|would|shall|should|of|in|to|for|with|by|on|at|from|that|which|who|and|or|but|the|a|an|as|into|upon|over|under|between|through)$/i;
const PROSE_VERB_PHRASE = /\b(?:have\s+become|has\s+been|have\s+been|was\s+found|were\s+observed|can\s+be|is\s+shown|are\s+shown|we\s+report|we\s+show|we\s+demonstrate|here\s+we|in\s+this\s+(?:work|paper|study|letter|communication))\b/i;

/** Detect PDF-extracted English prose sentences mistaken for chapter headings
 * (e.g. "Mechanistic studies of catalytic reactions have become"). */
export function isTruncatedEnglishSentenceHeading(title: string): boolean {
	const clean = title.trim();
	if (!clean || /\p{Script=Han}/u.test(clean)) return false;
	const words = clean.match(/[A-Za-z][A-Za-z0-9'-]*/g) ?? [];
	if (words.length < 5) return false;
	if (words.length >= 7) return true;
	return DANGLING_ENGLISH_END.test(clean) || PROSE_VERB_PHRASE.test(clean);
}

function matchStandardSection(title: string): { name: string; mark: string } | null {
	const trimmed = title.trim().replace(/^\d+(?:\.\d+)*\s+/, "");
	for (const entry of SECTION_ZH_MAP) {
		if (entry.pattern.test(trimmed)) {
			const appendixLetter = /^appendix\s+([A-Z0-9]+)$/i.exec(trimmed)?.[1];
			if (appendixLetter) return { name: `附录 ${appendixLetter}`, mark: "附录" };
			return { name: entry.name, mark: entry.mark };
		}
	}
	return null;
}

export interface FormatChapterOptions {
	locale?: string;
	index?: number;
	fallbackTitle?: string;
}

/** Display title for a source chapter: formats leading chapter numbers, maps
 * standard English paper sections in zh-CN, replaces PDF-truncated English
 * prose headings, and trims long Latin/Greek epigraph suffixes. */
export function formatSourceChapterName(title: string, options?: FormatChapterOptions): string {
	// Collapse PDF letter-spacing between standalone Chinese characters (e.g. "论 回 望" -> "论回望") without merging "第 3 章 标题".
	const compact = title.trim().replace(/(?<!第\s*\d+\s*章)([\p{Script=Han}])[ \t]+(?=[\p{Script=Han}])/gu, "$1");
	const zhMode = options?.locale !== "en";
	if (zhMode) {
		const standard = matchStandardSection(compact);
		if (standard) return standard.name;
		if (isTruncatedEnglishSentenceHeading(compact)) {
			const fallback = options?.fallbackTitle?.trim();
			if (fallback && /\p{Script=Han}/u.test(fallback)) {
				const shortFallback = fallback.length > 22 ? `${fallback.slice(0, 22).trimEnd()}…` : fallback;
				return shortFallback.startsWith("正文") ? shortFallback : `正文 · ${shortFallback}`;
			}
			return options?.index !== undefined && options.index > 0 ? `正文 · 第 ${options.index + 1} 节` : "正文";
		}
	}
	const numbered = compact.replace(/^(\d+)\s+/, "第 $1 章 ");
	const zhLead = /^([\p{Script=Han}0-9《》「」【】（）()·、，：:—\- ]+?)\s+[A-Za-z\u00C0-\u024F\u0370-\u03FF\u1F00-\u1FFF].{12,}$/u.exec(numbered);
	return zhLead && /[\p{Script=Han}]{2}/u.test(zhLead[1]!) ? zhLead[1]!.trim() : numbered;
}

/** Short label for heat-band cells: keeps chapter numbers, maps standard paper
 * sections and truncated English sentences to clear Chinese marks (正文/附录/未定位),
 * skips repetitive essay prefixes ("论"/"关于"), and preserves 2 Chinese characters. */
export function formatSourceChapterMark(title: string, options?: Pick<FormatChapterOptions, "locale" | "index">): string {
	const trimmed = title.trim();
	if (trimmed === "未定位") return "未定位";
	const zhMode = options?.locale !== "en";
	if (zhMode) {
		const standard = matchStandardSection(trimmed);
		if (standard) return standard.mark;
		if (isTruncatedEnglishSentenceHeading(trimmed)) {
			return options?.index !== undefined && options.index > 0 ? `正${options.index + 1}` : "正文";
		}
		const bodyNumbered = /^正文\s*·\s*第\s*(\d+)\s*节/.exec(trimmed);
		if (bodyNumbered) return `正${bodyNumbered[1]}`;
		if (/^正文(?:[\s·：:]|$)/.test(trimmed)) return "正文";
		if (/^附录(?:[\s·：:A-Za-z0-9]|$)/.test(trimmed)) return "附录";
		if (/^摘要(?:[\s·：:]|$)/.test(trimmed)) return "摘要";
	}
	const num = /^\d+/.exec(trimmed)?.[0] ?? /^第\s*(\d+)\s*[章节点回篇]/.exec(trimmed)?.[1];
	if (num) return num;
	const clean = formatSourceChapterName(trimmed, options).replace(/^[（(【《「『]+/, "").trim();
	const core = clean.replace(/^(?:论|试论|再论|关于)\s*(?=[\p{Script=Han}]{1,})/u, "");
	const zhChars = core.match(/[\p{Script=Han}]/gu);
	if (zhChars && zhChars.length > 0) return zhChars.slice(0, 2).join("");
	const word = /[A-Za-z0-9]{2,}/.exec(clean)?.[0];
	return word ? word.slice(0, 3) : clean.slice(0, 2);
}
