import type { GraphNode } from "./contracts/graph.ts";
import { createGraphSourceMatcher, type SourcePassage } from "./graph-source-anchor.ts";
import type { NodeLearnMemory, NodeLearnState } from "./graph-terrain.ts";
import type { ReviewEvent } from "./review.ts";

const THREE_DAYS = 3 * 86_400_000;
export const SOURCE_STUDY_MASTERY = 0.8;
export const sourceStudyHref = (id: string) => `/sources/${encodeURIComponent(id)}`;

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
