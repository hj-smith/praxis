import type { GraphContextPick } from "../core/native-messages.ts";
import { computeConclusionMap, createRoutePlanner } from "../core/graph-route.ts";
import { computeNodeLearnStates, taughtNodeIds, type NodeLearnMemory } from "../core/graph-terrain.ts";
import { getGraph } from "../core/graph.ts";
import { hasHanCharacters, nodeNeedsTranslation } from "../core/graph-translations.ts";
import {
	chapterBlindSpots, emptyStudyCounts, estimateSourceLessonMinutes,
	formatSourceChapterName, formatSourceDisplayTitle, isTruncatedEnglishSentenceHeading,
	SOURCE_LESSON_POINTS, SOURCE_STUDY_MASTERY,
	sourceStudyChapters, sourceStudyStatus, studyAnswerCorrect, suggestSourceStudy,
} from "../core/source-study.ts";
import type { ReviewEvent } from "../core/review.ts";
import { graphLearningStore } from "../store/graph-learning.ts";
import { sourceStudyPrefsStore } from "../store/source-study-prefs.ts";
import { sourceAttachment } from "./graph-learning.ts";
import { graphNotes } from "./graph-notes.ts";
import { readGraphSourceText } from "./graph-source.ts";
import { effectiveGraphLanguage, scheduleGraphTranslation } from "./graph-translations.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";
import { stores } from "./stores.ts";
import { sourceDisplayName } from "./source-name.ts";

const pick = ({ id, name, statement }: GraphContextPick) => ({ id, name, statement });

export async function graphSourceStudy(sourceId: string, at = Date.now(), locale?: string | null, acceptLanguage?: string | null) {
	const source = stores.graphStore.readSources().find(({ id, mergedSourceIds }) => id === sourceId || mergedSourceIds?.includes(sourceId));
	if (!source) return null;
	sourceId = source.id;
	const prefs = sourceStudyPrefsStore.read(sourceId);
	const parkedChapterIds = new Set(prefs.parkedChapterIds);
	const parkedNodeIds = new Set(prefs.parkedNodeIds);
	const evidence = reviewEvidence(locale, acceptLanguage);
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const { nodes, chains, chats } = evidence;
	const matching = nodes.filter(({ provenance }) => provenance.some(({ chatId }) => chatId === sourceId));
	if (targetLang !== "source" && matching.some((node) => nodeNeedsTranslation(node, targetLang))) {
		scheduleGraphTranslation(targetLang);
	}
	const rawMatching = getGraph(stores.graphStore).nodes.filter(({ provenance }) => provenance.some(({ chatId }) => chatId === sourceId));
	const sourceIds = new Set(matching.map(({ id }) => id));
	const indexed = await readGraphSourceText(source);
	const localizedById = new Map(matching.map((node) => [node.id, node]));
	const conclusionIds = new Set(chains.map(({ conclusion }) => conclusion).filter((id) => sourceIds.has(id)));
	let truncatedBodyIndex = 0;
	const groups = sourceStudyChapters(rawMatching, indexed?.passages ?? []).map((group) => {
		const localizedNodes = group.nodes.map((node) => localizedById.get(node.id) ?? node);
		let title = group.title;
		if (targetLang === "zh-CN" && group.id !== "unplaced") {
			if (isTruncatedEnglishSentenceHeading(title)) {
				const leadNode = localizedNodes.find((n) => conclusionIds.has(n.id) && hasHanCharacters(n.name))
					?? localizedNodes.find((n) => hasHanCharacters(n.name));
				title = formatSourceChapterName(title, {
					locale: "zh-CN",
					index: truncatedBodyIndex,
					fallbackTitle: leadNode?.name,
				});
				truncatedBodyIndex++;
			} else {
				title = formatSourceChapterName(title, { locale: "zh-CN" });
			}
		}
		return { ...group, title, nodes: localizedNodes };
	});
	const review = scheduledEvidence(evidence, at);
	const events = new Map<string, ReviewEvent[]>();
	for (const event of review.events) {
		const entries = events.get(event.nodeId) ?? [];
		entries.push(event);
		events.set(event.nodeId, entries);
	}
	const memories = new Map<string, NodeLearnMemory>(review.scheduled.map((item) => {
		const last = events.get(item.id)?.at(-1);
		return [item.id, { ...item, ...(last && { lastAnswerCorrect: studyAnswerCorrect(last) }) }];
	}));
	const sessions = Object.fromEntries(chats.map(({ id, kind, createdAt }) => [id, { kind, createdAt }]));
	const taught = taughtNodeIds(nodes, sessions, at);
	for (const id of graphLearningStore.knownIds()) taught.add(id);
	const states = computeNodeLearnStates(nodes, chains, memories, taught, at);
	const statuses = new Map(matching.map(({ id }) => [id, sourceStudyStatus(states.get(id), memories.get(id), events.get(id) ?? [])]));
	const available = (id: string) => !parkedNodeIds.has(id) && (states.get(id)?.mastery ?? 0) < SOURCE_STUDY_MASTERY;
	const reviewIds = matching.filter(({ id }) => !parkedNodeIds.has(id) && (statuses.get(id) === "stuck" || states.get(id)?.dueRing))
		.sort((a, b) => Number(statuses.get(b.id) === "stuck") - Number(statuses.get(a.id) === "stuck") ||
			(memories.get(a.id)?.due ?? "").localeCompare(memories.get(b.id)?.due ?? "") || a.id.localeCompare(b.id))
		.map(({ id }) => id);
	const due = new Set(reviewIds);
	const warmup = new Set(reviewIds.slice(0, 2));
	const notes = graphNotes.all();
	const doubts = groups.flatMap((group) => group.nodes.flatMap(({ id }) => {
		const note = notes.get(id);
		return note?.pins.some((pin) => pin === "question" || pin === "verify") ? [{ nodeId: id, chapterId: group.id, ...note }] : [];
	}));
	const doubtIds = new Set(doubts.map(({ nodeId }) => nodeId));
	const conclusions = new Set(chains.map(({ conclusion }) => conclusion).filter((id) => sourceIds.has(id)));
	const inference = new Map<string, string[][]>();
	for (const chain of chains) {
		if (!conclusions.has(chain.conclusion)) continue;
		const entries = inference.get(chain.conclusion) ?? [];
		entries.push(chain.premises);
		inference.set(chain.conclusion, entries);
	}
	const sourceMap = computeConclusionMap(matching, chains, states).conclusions;
	const planner = createRoutePlanner(nodes, chains);
	const routes = new Map<string, string[]>();
	const premises = (id: string) => {
		if (!routes.has(id)) routes.set(id, planner.fullRoute(id)
			.filter((entry) => entry !== id && sourceIds.has(entry)));
		return routes.get(id)!;
	};
	const summary = (items: typeof matching) => {
		const counts = emptyStudyCounts();
		let mastery = 0;
		for (const { id } of items) {
			counts[statuses.get(id)!]++;
			mastery += states.get(id)?.mastery ?? 0;
		}
		return { points: items.length, counts, mastery: items.length ? 100 * mastery / items.length : 0,
			learned: items.length ? 100 * (items.length - counts.unseen) / items.length : 0 };
	};
	const chapters = groups.map(({ nodes: items, ...chapter }, order) => {
		const ids = items.map(({ id }) => id);
		const idSet = new Set(ids);
		const localMap = computeConclusionMap(items, chains, states).conclusions;
		const conclusionNodeIds = [...new Set([...localMap.map(({ id }) => id), ...sourceMap.filter(({ id }) => idSet.has(id)).map(({ id }) => id),
			...ids.filter((id) => conclusions.has(id))])];
		const primary = conclusionNodeIds[0];
		const probeNodeIds = primary ? [primary, ...premises(primary).slice(-2), ...conclusionNodeIds, ...ids] : ids;
		const parked = parkedChapterIds.has(chapter.id);
		const blindSpotNodeIds = parked ? [] : chapterBlindSpots(conclusionNodeIds, ids, premises, available);
		return { ...chapter, order, ...summary(items), due: ids.filter((id) => due.has(id)).length,
			doubts: ids.filter((id) => doubtIds.has(id)).length, blindSpotNodeIds, conclusionNodeIds, parked,
			lessonNodeIds: parked ? [] : [...new Set([...blindSpotNodeIds, ...conclusionNodeIds, ...ids])]
				.filter((id) => !parkedNodeIds.has(id)).slice(0, SOURCE_LESSON_POINTS),
			probeNodeIds: [...new Set(probeNodeIds)].filter((id) => !parkedNodeIds.has(id) && !parked).slice(0, 5),
		};
	});
	const chapterByNode = new Map(groups.flatMap((group) => group.nodes.map(({ id }) => [id, group.id] as const)));
	const displayIds = new Set([...sourceIds, ...[...inference.values()].flat(2)]);
	const defenses = [...new Set([...sourceMap.map(({ id }) => id), ...conclusions])].slice(0, 12).map((id) => {
		const upstream = premises(id);
		return { id, chapterId: chapterByNode.get(id)!, covers: upstream.length + 1,
			prerequisiteIds: upstream.filter(available).slice(-4), status: statuses.get(id)! };
	});
	const totals = summary(matching);
	const topConclusionIds = [...new Set([
		...sourceMap.map(({ id }) => id), ...conclusions, ...chapters.flatMap(({ conclusionNodeIds }) => conclusionNodeIds),
	])].filter((id) => sourceIds.has(id));
	const topConclusions = topConclusionIds.map((id) => {
		const node = localizedById.get(id) ?? matching.find((item) => item.id === id);
		if (!node) return null;
		const upstream = premises(id);
		const chapterId = chapterByNode.get(id) ?? null;
		const chapter = groups.find((item) => item.id === chapterId);
		const fragile = upstream.at(-1);
		const coverageCount = upstream.length + 1;
		return {
			nodeId: id, title: node.name, statement: node.statement,
			fragileAssumption: fragile ? `在“${(localizedById.get(fragile) ?? matching.find((item) => item.id === fragile))?.name ?? fragile}”成立时。` : "只在原文给定的适用条件下成立。",
			chapterId, chapterTitle: chapter?.title ?? null, coverageCount,
			estimatedMinutes: estimateSourceLessonMinutes(coverageCount), status: statuses.get(id) ?? "unseen",
			parked: parkedNodeIds.has(id) || (chapterId ? parkedChapterIds.has(chapterId) : false),
		};
	}).filter((item): item is NonNullable<typeof item> => item !== null)
		.sort((a, b) => b.coverageCount - a.coverageCount || a.nodeId.localeCompare(b.nodeId)).slice(0, 5);
	return {
		id: sourceId, name: sourceDisplayName(source.filePath, undefined, targetLang),
		...totals, conclusionCount: conclusions.size, stuck: totals.counts.stuck, chapters,
		confidentMissNodeIds: review.overconfident.map(item => item.id).filter(id => sourceIds.has(id)),
		continue: suggestSourceStudy(chapters.map((chapter, i) => ({ ...chapter,
			blindSpotNodeIds: chapter.parked ? [] : chapterBlindSpots(chapter.conclusionNodeIds, groups[i]!.nodes.map(({ id }) => id), premises,
				(id) => !warmup.has(id) && available(id)),
		})), reviewIds), topConclusions, parkedChapterIds: [...parkedChapterIds], parkedNodeIds: [...parkedNodeIds],
		doubtCount: doubts.length, doubts, defenses,
		inference: Object.fromEntries(inference),
		propositions: Object.fromEntries(nodes.filter(({ id }) => displayIds.has(id))
			.map((node) => [node.id, { ...pick(node), status: statuses.get(node.id) ?? "unseen" as const }])),
		originalHref: `/read?${new URLSearchParams(indexed?.pages.length ? { sourceId } : { filePath: source.filePath })}`,
		attachment: sourceAttachment(source.filePath),
	};
}

export type GraphSourceStudy = NonNullable<Awaited<ReturnType<typeof graphSourceStudy>>>;
