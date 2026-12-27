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
const DOI_TOKEN_RE = /(?:^|[\s_-]+)(?:doi[\s_:-]*)?10\.\d{4,9}[/_-][A-Za-z0-9._;()/:+-]+/gi;
const ARXIV_TOKEN_RE = /(?:^|[\s_-]+)arxiv[\s_:-]*\d{4}\.\d{4,5}(?:v\d+)?/gi;
const HAN_RE = /\p{Script=Han}/u;

/** Spaced-out single-letter Latin cover/epigraph sequences extracted from PDFs
 * (e.g. "S I N G U L O S D I E S S I N G U L A S V I T A S" or "s i v e d e i n t e r r o g a t i o n e s u i"). */
const SPACED_LATIN_RUN_ZH_RE = /(?:^|(?<=[\s《》「」『』【】（）()，。！？；：、,.!?;:"'—\-/]))(?:[A-Za-z\u00C0-\u024F][ \t]+){5,}[A-Za-z\u00C0-\u024F](?=$|[\s《》「」『』【】（）()，。！？；：、,.!?;:"'—\-/])/g;
const SPACED_LATIN_RUN_ANY_RE = /(?:^|(?<=[\s《》「」『』【】（）()，。！？；：、,.!?;:"'—\-/]))(?:[A-Za-z\u00C0-\u024F][ \t]+){7,}[A-Za-z\u00C0-\u024F](?=$|[\s《》「」『』【】（）()，。！？；：、,.!?;:"'—\-/])/g;
const PDF_ORNAMENT_RE = /[❦❧❖✦✧❁❀✿❃❂]+/g;

/** Clean PDF-extracted letter-spacing artifacts:
 * - collapses single-character spaces between Chinese characters & punctuation
 *   (e.g. "《论 自 我 之 审 问》" -> "《论自我之审问》", "一 生 太 长 ， 无 从 下 手" -> "一生太长，无从下手");
 * - removes meaningless spaced-letter Latin/English cover/epigraph runs
 *   (e.g. "S I N G U L O S D I E S ..."). */
export function cleanSpacedPdfText(raw: string, options?: { locale?: string | null }): string {
	let text = raw.replace(/\r\n?/g, "\n");
	const zhMode = !options?.locale || /^zh/i.test(options.locale) || HAN_RE.test(text);
	text = text.replace(zhMode ? SPACED_LATIN_RUN_ZH_RE : SPACED_LATIN_RUN_ANY_RE, " ");
	text = text.replace(PDF_ORNAMENT_RE, " ");
	// Collapse PDF letter-spacing between Chinese characters (including 〇) and CJK punctuation
	// without touching ASCII numbers or English words (so "第 3 章" stays intact).
	let prev = "";
	while (text !== prev) {
		prev = text;
		text = text
			.replace(/([\p{Script=Han}\u3007])[ \t]+(?=[\p{Script=Han}\u3007])/gu, "$1")
			.replace(/([\p{Script=Han}\u3007])[ \t]+(?=[，。！？；：、（）《》「」『』【】“”‘’—…])/gu, "$1")
			.replace(/([，。！？；：、（）《》「」『』【】“”‘’—…])[ \t]+(?=[\p{Script=Han}\u3007])/gu, "$1")
			.replace(/([，。！？；：、（）《》「」『』【】“”‘’—…])[ \t]+(?=[，。！？；：、（）《》「」『』【】“”‘’—…])/gu, "$1");
	}
	return text
		.replace(/[《（(【「『]\s*[》）)】」』]/g, " ")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function isSpacedLatinCoverNoise(raw: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed || HAN_RE.test(trimmed)) return false;
	const stripped = trimmed
		.replace(SPACED_LATIN_RUN_ZH_RE, " ")
		.replace(PDF_ORNAMENT_RE, " ")
		.replace(/[\s\-·/.,;:!?()[\]《》「」]+/g, "");
	return stripped.length === 0;
}

const JOURNAL_PREFIX_RE = /^(?:Angew(?:andte)?(?:\s+Chem(?:\s+Int\s+Ed)?)?|JACS|J\s+Am\s+Chem\s+Soc|Nature(?:\s+(?:Chem|Catal|Mater|Commun))?|Science(?:\s+Adv)?|Chem\s+(?:Rev|Sci|Soc\s+Rev|Eur\s+J|Commun)|ACS\s+(?:Catal|Nano|Central\s+Sci|Macro\s+Lett)|Org\s+Lett|JOC|J\s+Org\s+Chem|Macromolecules|Polymer|Adv\s+(?:Mater|Funct\s+Mater|Sci)|PNAS|Nat\s+(?:Chem|Catal|Mater|Commun))\b[\s,:-]*/i;

const SCIENTIFIC_ACRONYM_RE = /^(?:VTNA|RPKA|NMR|DFT|GIAO|DSC|TGA|FTIR|GPC|SEC|XRD|SEM|TEM|XPS|AFM|DMA|TMA|HPLC|UPLC|LCMS|GCMS|MS|IR|UV|ESR|EPR|KMC|MD|DOE|ML|AI|CV|EIS|XAS|EXAFS|XANES|TOF|TON|KIE|LFER|HOMO|LUMO|PES|TST|SI)$/;

const ENGLISH_SOURCE_PHRASES_ZH: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bvariable[\s-]+time[\s-]+normalization[\s-]+analysis\b/gi, "变量时间归一化分析"],
	[/\breaction[\s-]+progress[\s-]+kinetic[\s-]+analysis\b/gi, "反应进程动力学分析"],
	[/\border\s+in\s+(?:the\s+)?catalysts?\b/gi, "催化剂级数分析"],
	[/\bcatalyst\s+order\b/gi, "催化剂级数分析"],
	[/\bmechanistic\s+stud(?:y|ies)\s+of\s+catalytic\s+reactions?\b/gi, "催化反应机理研究"],
	[/\bcatalytic\s+reactions?\b/gi, "催化反应"],
	[/\breaction\s+kinetics?\b/gi, "反应动力学"],
	[/\bkinetic\s+analysis\b/gi, "动力学分析"],
	[/\brate\s+law\b/gi, "速率方程"],
	[/\brate\s+constants?\b/gi, "速率常数"],
	[/\bactivation\s+energ(?:y|ies)\b/gi, "活化能"],
	[/\btransition\s+states?\b/gi, "过渡态"],
	[/\bcure\s+shrinkage\b/gi, "固化收缩"],
	[/\bcur(?:e|ing)\s+kinetics?\b/gi, "固化动力学"],
	[/\bring[\s-]+opening\s+polymerization\b/gi, "开环聚合"],
	[/\bfree[\s-]+radical\s+polymerization\b/gi, "自由基聚合"],
	[/\bglass\s+transition\b/gi, "玻璃化转变"],
	[/\bthermal\s+stability\b/gi, "热稳定性"],
	[/\bmolecular\s+dynamics\b/gi, "分子动力学"],
	[/\bdensity\s+functional\s+theory\b/gi, "密度泛函理论"],
	[/\bquantum\s+chemistry\b/gi, "量子化学"],
	[/\bsupporting\s+information\b/gi, "补充材料"],
	[/\bsupplementary\s+(?:information|materials?|data)\b/gi, "补充材料"],
	[/\bliterature\s+review\b/gi, "文献综述"],
	[/\breview\s+article\b/gi, "综述"],
	[/\bcase\s+study\b/gi, "案例研究"],
	[/\bexperimental\s+section\b/gi, "实验部分"],
	[/\bmachine\s+learning\b/gi, "机器学习"],
	[/\bdeep\s+learning\b/gi, "深度学习"],
	[/\bneural\s+networks?\b/gi, "神经网络"],
	[/\bstochastic\s+calculus\b/gi, "随机微积分"],
	[/\blinear\s+algebra\b/gi, "线性代数"],
];

const ENGLISH_SOURCE_WORDS_ZH: Readonly<Record<string, string>> = {
	catalyst: "催化剂",
	catalysts: "催化剂",
	catalysis: "催化",
	catalytic: "催化",
	kinetics: "动力学",
	kinetic: "动力学",
	mechanism: "机理",
	mechanistic: "机理",
	order: "级数",
	reaction: "反应",
	reactions: "反应",
	polymer: "聚合物",
	polymers: "聚合物",
	polymerization: "聚合",
	resin: "树脂",
	resins: "树脂",
	epoxy: "环氧",
	curing: "固化",
	cure: "固化",
	monomer: "单体",
	monomers: "单体",
	dimer: "二聚体",
	dimers: "二聚体",
	ligand: "配体",
	ligands: "配体",
	complex: "络合物",
	complexes: "络合物",
	solvent: "溶剂",
	solvents: "溶剂",
	substrate: "底物",
	substrates: "底物",
	equilibrium: "平衡",
	thermodynamics: "热力学",
	thermodynamic: "热力学",
	spectroscopy: "光谱分析",
	synthesis: "合成",
	deactivation: "失活",
	inhibition: "抑制",
	selectivity: "选择性",
	activity: "活性",
	concentration: "浓度",
	temperature: "温度",
	analysis: "分析",
	study: "研究",
	studies: "研究",
	method: "方法",
	methods: "方法",
	model: "模型",
	modeling: "建模",
	modelling: "建模",
	theory: "理论",
	review: "综述",
	report: "报告",
	guide: "指南",
	manual: "手册",
	handbook: "手册",
	notes: "笔记",
	tutorial: "教程",
	paper: "论文",
	article: "论文",
	appendix: "附录",
	introduction: "引言",
	overview: "概览",
	summary: "摘要",
	protocol: "实验方案",
};

const ENGLISH_TITLE_STOPWORDS = new Set([
	"in", "of", "on", "for", "to", "with", "by", "from", "and", "or",
	"the", "a", "an", "using", "via", "based", "as", "at", "into", "over", "under",
]);

/** Deterministic zh-CN localization for pure-English research source titles
 * (e.g. "Bures (2016) Angew order in catalyst VTNA" -> "Bures (2016) 催化剂级数分析（VTNA）"). */
export function localizeEnglishSourceTitleZh(cleanTitle: string): string {
	const trimmed = cleanTitle.trim();
	if (!trimmed || HAN_RE.test(trimmed) || isTruncatedEnglishSentenceHeading(trimmed)) return trimmed;

	let leadPrefix = "";
	let body = trimmed;
	const leadMatch = /^([A-Z][A-Za-z'-]{1,24}\s*\((?:19|20)\d{2}\))\s+(.+)$/.exec(body);
	if (leadMatch) {
		leadPrefix = leadMatch[1]!;
		body = leadMatch[2]!.trim();
	}

	const withoutJournal = body.replace(JOURNAL_PREFIX_RE, "").trim();
	if (withoutJournal) body = withoutJournal;

	const acronyms: string[] = [];
	const bodyTokens = body.split(/\s+/).filter(Boolean);
	const remainingTokens: string[] = [];
	for (const token of bodyTokens) {
		const stripped = token.replace(/^[([（]+|[)\]）.,;:]+$/g, "");
		if (SCIENTIFIC_ACRONYM_RE.test(stripped)) {
			if (!acronyms.includes(stripped)) acronyms.push(stripped);
		} else {
			remainingTokens.push(token);
		}
	}
	let working = remainingTokens.join(" ").trim();

	let translatedHits = 0;
	for (const [pattern, zh] of ENGLISH_SOURCE_PHRASES_ZH) {
		if (pattern.test(working)) {
			pattern.lastIndex = 0;
			working = working.replace(pattern, ` ${zh} `);
			translatedHits++;
		}
		pattern.lastIndex = 0;
	}

	const outParts: string[] = [];
	for (const token of working.split(/\s+/).filter(Boolean)) {
		if (HAN_RE.test(token)) {
			outParts.push(token);
			continue;
		}
		const lower = token.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
		if (!lower) continue;
		const mapped = ENGLISH_SOURCE_WORDS_ZH[lower];
		if (mapped) {
			outParts.push(mapped);
			translatedHits++;
		} else if (ENGLISH_TITLE_STOPWORDS.has(lower)) {
			continue;
		} else {
			outParts.push(token);
		}
	}

	if (translatedHits === 0) {
		return trimmed;
	}

	// Join consecutive Chinese parts without spaces, keep spaces around Latin tokens.
	let localizedBody = "";
	for (const part of outParts) {
		if (!localizedBody) {
			localizedBody = part;
		} else if (HAN_RE.test(localizedBody.slice(-1)) && HAN_RE.test(part[0] ?? "")) {
			localizedBody += part;
		} else {
			localizedBody += ` ${part}`;
		}
	}

	const acronymSuffix = acronyms.length > 0 ? `（${acronyms.join(" / ")}）` : "";
	const combined = `${leadPrefix ? `${leadPrefix} ` : ""}${localizedBody}${acronymSuffix}`.trim();
	return combined || trimmed;
}

export interface FormatSourceTitleOptions {
	locale?: string | null;
}

/** Clean a raw source filename or title for human display: strips extensions,
 * copy counters, DOI/arXiv noise, and underscore separators without losing author/year/topic.
 * When `options.locale` is Chinese (e.g. "zh-CN"), deterministically localizes
 * recognized pure-English scientific titles into readable Chinese. */
export function formatSourceDisplayTitle(raw: string, options?: FormatSourceTitleOptions): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const looksLikePath =
		/^[A-Za-z]:[\\/]|^~?[\\/]|\\/.test(trimmed)
		|| (!/\s\/\s/.test(trimmed) && !/10\.\d{4,9}\//.test(trimmed) && /\/[^/\s]/.test(trimmed) && (DOC_EXT_RE.test(trimmed) || !/\s/.test(trimmed)));
	const base = looksLikePath ? (trimmed.split(/[\\/]/).pop() || trimmed) : trimmed;
	let title = base.replace(DOC_EXT_RE, "").replace(/(?:\s*\(\d+\))+\s*$/, "").trim();
	const withoutDoi = title.replace(DOI_TOKEN_RE, " ").replace(ARXIV_TOKEN_RE, " ").trim();
	if (withoutDoi) title = withoutDoi;
	title = title
		.replace(/_+/g, " ")
		.replace(/^[\s\-·_]+|[\s\-·_]+$/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
	title = cleanSpacedPdfText(title, { locale: options?.locale });
	const paperLead = /^([A-Z][A-Za-z'-]{1,24})\s+((?:19|20)\d{2})\s+(.+)$/.exec(title);
	if (paperLead) {
		title = `${paperLead[1]} (${paperLead[2]}) ${paperLead[3]}`;
	}
	const clean = title || base.replace(DOC_EXT_RE, "") || trimmed;
	if (options?.locale && /^zh/i.test(options.locale)) {
		return localizeEnglishSourceTitleZh(clean);
	}
	return clean;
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

const PAPER_AUTHOR_YEAR_RE = /^[A-Z][A-Za-z'-]{1,24}\s*\((?:19|20)\d{2}\)\s+/;

/** Detect PDF-extracted English prose sentences mistaken for chapter headings
 * (e.g. "Mechanistic studies of catalytic reactions have become"). */
export function isTruncatedEnglishSentenceHeading(title: string): boolean {
	const clean = title.trim();
	if (!clean || /\p{Script=Han}/u.test(clean)) return false;
	if (PAPER_AUTHOR_YEAR_RE.test(clean)) return false;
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
