import { dayEndMs, planDate } from "../core/daily-plan.ts";
import { store } from "./daily-plan.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
	correctionInput, packInput, syncInput, syncEventInput, type SyncEventInput, type SyncResult, type OfflinePack, type CompanionLedgerEntry, queueInput, recordInput, snapshotInput, type CompanionItem, type QueueInput,
	ReviewError, type RecordInput, type RecordResult, type ReviewEnvelope,
} from "../core/companion-review.ts";
import { buildLearnerProfile } from "../core/learner-profile.ts";
import { calibratedReviewGrade, gradeForConclude, reviewRouting, type ReviewEvent, type ReviewItem } from "../core/review.ts";
import type { GraphNode } from "../core/contracts/graph.ts";
import { graphAliases } from "../core/graph-refactor.ts";
import { graphLearningStore } from "../store/graph-learning.ts";
import { cleanToolCallIds } from "../core/native-messages.ts";
import { readLearnerProfile } from "../store/learner-profile.ts";
import { companionReviewStore } from "../store/companion-review.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";
import { reconcileTeachingTickets } from "./capture.ts";
import { collectReviewEvents } from "../core/review.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { notebookEntry } from "./language-notebook.ts";
import { scheduleReviewPreparation } from "./review-preparation.ts";

type Evidence = ReturnType<typeof reviewEvidence>;
const facet = (item: ReviewItem): CompanionItem["facet"] => item.lastChannel === "heard" ? "listen"
	: item.lastChannel === "spoken" || item.language ? "speak" : "recall";
const scoped = (item: ReviewItem, scope: "all" | "domain" | "language") => scope === "all" || (scope === "language" ? !!item.language : !item.language);

export function learnerSnapshot(input: unknown, now = Date.now(), locale?: string | null, acceptLanguage?: string | null) {
	const { scope } = snapshotInput.parse(input);
	const evidence = reviewEvidence(locale, acceptLanguage), additionalEvents = companionReviewStore.events();
	const languages = new Set(evidence.chats.filter((chat) => chat.language).map((chat) => chat.id));
	const nodes = scope === "all" ? evidence.nodes : evidence.nodes.filter((node) => {
		const language = node.provenance.some((p) => languages.has(p.chatId));
		return scope === "language" ? language : !language;
	});
	const profile = buildLearnerProfile(readLearnerProfile(), nodes, evidence.chats, now, { additionalEvents, fit: false });
	const review = scheduledEvidence(evidence, now, additionalEvents);
	const due = [...review.dueReviews, ...review.dueNew].filter((item) => scoped(item, scope));
	const dueCounts = { recall: 0, speak: 0, listen: 0 };
	for (const item of due) dueCounts[facet(item)]++;
	const selected = new Set(nodes.map((node) => node.id));
	const topFixes = [
		...review.needsTeaching.filter((item) => selected.has(item.id)).map((item) => ({ kind: "needsTeaching", prop_ids: [item.id] })),
		...review.overconfident.filter((item) => selected.has(item.id)).map((item) => ({ kind: "overconfident", prop_ids: [item.id] })),
		...review.confusionPairs.filter((pair) => selected.has(pair.a) && selected.has(pair.b)).map((pair) => ({ kind: "confusionPairs", prop_ids: [pair.a, pair.b] })),
	].slice(0, 3);
	const attempts = [...new Map(review.events.filter((event) => selected.has(event.nodeId) && event.source === "xueban")
		.map((event) => [JSON.stringify([event.chatId, event.concludeCallId]), event])).values()];
	const best = profile.automatic.bestHours.find((bucket) => bucket.attempts >= 5);
	const companionHours = Array.from({ length: 24 }, (_, hour) => {
		const events = attempts.filter((event) => new Date(event.at).getHours() === hour);
		return { hour, attempts: events.length, accuracy: events.length ? events.filter((event) => event.correct).length / events.length : 0 };
	}).filter((entry) => entry.attempts >= 5).sort((a, b) => b.accuracy - a.accuracy || b.attempts - a.attempts);
	return {
		spoken: `今天有${due.length}个知识点可以复习。${topFixes.length ? "有几个薄弱点值得优先练习。" : "可以开始一轮简短复习。"}`,
		data: {
			goals: profile.automatic.goals, due_counts: dueCounts, top_fixes: topFixes,
			recent_lessons: evidence.summaries.filter((chat) => chat.kind !== "practice"
				&& (scope === "all" || (scope === "language" ? !!chat.language : !chat.language))).slice(0, 5)
				.map(({ id, title, updatedAt }) => ({ id, title, updated_at: updatedAt })),
			calibration: profile.automatic.calibration,
			best_time_of_day: companionHours[0] ?? (best ? { hour: best.hour, attempts: best.attempts, accuracy: best.rate } : null),
		},
	};
}

/** Reuse an actual targeted practice problem where available; never call a writer. */
function recordedProblems(evidence: Evidence) {
	const problems = new Map<string, { statement: string; modelSolution: string }>();
	for (const chat of [...evidence.chats].reverse()) {
		if (chat.kind !== "practice") continue;
		const clean = cleanToolCallIds(chat.messages);
		for (const message of [...chat.messages].reverse()) {
			if (message.role !== "assistant") continue;
			for (const block of message.content) {
				if (block.type !== "toolCall" || block.name !== "problem" || !clean.has(block.id)) continue;
				const args = block.arguments as { target?: string[]; statement?: string; modelSolution?: string; mode?: string };
				if (args.mode !== "worked" && args.target?.length === 1 && !problems.has(args.target[0]!)
					&& typeof args.statement === "string" && typeof args.modelSolution === "string") problems.set(args.target[0]!, { statement: args.statement, modelSolution: args.modelSolution });
			}
		}
	}
	return problems;
}
function spokenLabel(text: string, limit = 100) {
	return text.replace(/```[\s\S]*?```|\$\$[\s\S]*?\$\$|\$[^$]*\$|\\\([\s\S]*?\\\)/g, "这个知识点")
		.replace(/[#*_`|<>\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit) || "这个知识点";
}
/** A notebook word (ZX-07): ask its meaning, in its own sentence when saved with one. */
function wordItem(card: ReviewItem, word: NonNullable<ReturnType<typeof notebookEntry>>, input: QueueInput): CompanionItem {
	const prompt = word.sentence ? `“${word.word}”在这句话里是什么意思？
${word.sentence}` : `“${word.word}”是什么意思？`;
	// No meaning saved yet: judge by the original sentence (or the usual sense).
	const expected = word.meaning || (word.sentence ? `按原句理解“${word.word}”：${word.sentence}` : `“${word.word}”的通常意思`);
	const content = {
		prop_ids: [word.id], facet: (input.modality === "text" ? "recall" : "speak") as CompanionItem["facet"],
		prompt_spoken: `“${word.word}”是什么意思？`, prompt_text: prompt, expected, rubric: [word.meaning || "说出这个词在原句里的意思。"],
		hints: { R1: word.sentence ? "回到原句，看它前后在说什么。" : "回想你是在哪里遇到这个词的。", R2: "先想它在句子里是什么词性，再说意思。", R3: word.meaning ? `参考答案：${word.meaning}` : "还没记下释义，可以在生词本里补上。" },
		confusion_with: [] as string[],
	};
	const item_id = "ri_" + createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 32);
	return { item_id, ...content, due: card.due, retrievability: card.retrievability ?? null, speak: { text: word.word, lang: word.lang } };
}
function makeItem(card: ReviewItem, node: GraphNode, partner: GraphNode | undefined, input: QueueInput, problems: ReturnType<typeof recordedProblems>, nodes: ReadonlyMap<string, GraphNode>): CompanionItem {
	const word = partner ? undefined : notebookEntry(node.id);
	if (word) return wordItem(card, word, input);
	const problem = partner ? undefined : problems.get(node.id);
	const label = node.name === node.statement ? "这个知识点" : spokenLabel(node.name);
	const prompt = partner ? `请解释${label}与${spokenLabel(partner.name)}的区别。` : `请用自己的话解释${label}，并举一个例子。`;
	const expected = partner ? `${node.statement}\n${partner.statement}` : problem?.modelSolution ?? node.statement;
	const content = {
		prop_ids: partner ? [node.id, partner.id] : [node.id],
		facet: (input.modality === "text" ? "recall" : card.language ? "speak" : "recall") as CompanionItem["facet"],
		prompt_spoken: problem?.statement ? spokenLabel(problem.statement, 1000) : prompt, prompt_text: problem?.statement ?? prompt, expected,
		rubric: [node.statement, ...(partner ? [partner.statement, "明确说明两者的适用条件或区别。"] : [])].slice(0, 3),
		hints: { R1: `先回想${label}解决的问题。`, R2: partner ? "分别说明两者成立的条件，再比较。" : `先说明${label}成立的条件，再说明结论。`, R3: `参考要点：${expected}` },
		confusion_with: [...new Set([...(card.confusionWith ?? []), ...(partner ? [partner.id] : [])])].filter((id) => nodes.has(id)),
	};
	// Due/retrievability change with evidence; the immutable question content defines identity.
	const item_id = "ri_" + createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 32);
	return { item_id, ...content, due: card.due, retrievability: card.retrievability ?? null };
}

export function eligibleItems(raw: unknown, now = Date.now(), evidence = reviewEvidence()) {
	const input = queueInput.parse(raw);
	const review = scheduledEvidence(evidence, now);
	const nodes = new Map(evidence.nodes.map((node) => [node.id, node]));
	const problems = recordedProblems(evidence);
	const recentSince = now - 30 * 60_000;
	const active = new Set(input.exclude_active_lessons ? evidence.summaries
		.filter((chat) => chat.kind !== "practice" && (Date.parse(chat.updatedAt) > recentSince || isTurnRunning(chat.id)))
		.map((chat) => chat.id) : []);
	const eligible = (item: ReviewItem) => {
		const node = nodes.get(item.id);
		return !!node && item.routing !== "teaching" && (!input.lang || item.language?.target === input.lang)
			&& (!input.domain || node.provenance.some((p) => p.chatId === input.domain));
	};
	const outsideActiveLessons = (item: ReviewItem) => !nodes.get(item.id)!.provenance.some((p) => active.has(p.chatId));
	const due = [...review.dueReviews, ...review.dueNew].filter(eligible);
	const requested = input.node_id ? due.filter((item) => item.id === input.node_id) : due;
	const remaining = requested.filter(outsideActiveLessons);
	const available = review.scheduled.filter((item) => eligible(item) && outsideActiveLessons(item));
	return { input, evidence, review, nodes, problems, remaining, available, excludedActiveCount: requested.length - remaining.length };
}

function pickItems(remaining: ReviewItem[], available: ReviewItem[], limit: number, seen: Set<string>, input: QueueInput, nodes: Map<string, GraphNode>, problems: ReturnType<typeof recordedProblems>) {
	const items: CompanionItem[] = [];
	let previousDomain: string | undefined;
	while (remaining.length && items.length < limit) {
		const index = remaining.findIndex((item) => !seen.has(item.id) && nodes.get(item.id)?.provenance[0]?.chatId !== previousDomain);
		const card = remaining.splice(index < 0 ? 0 : index, 1)[0]!;
		if (seen.has(card.id)) continue;
		const node = nodes.get(card.id)!;
		const paired = available.find((candidate) => candidate.id !== card.id && !seen.has(candidate.id)
			&& ((card.routing === "discrimination" && card.confusionWith?.includes(candidate.id))
				|| (candidate.routing === "discrimination" && candidate.confusionWith?.includes(card.id))));
		const item = makeItem(card, node, paired ? nodes.get(paired.id) : undefined, input, problems, nodes);
		items.push(item); item.prop_ids.forEach((id) => seen.add(id)); previousDomain = node.provenance[0]?.chatId;
	}
 return items;
}

export function getReviewQueue(raw: unknown, now = Date.now(), locale?: string | null, acceptLanguage?: string | null) {
	const { input, nodes, problems, remaining, available, excludedActiveCount } = eligibleItems(raw, now, reviewEvidence(locale, acceptLanguage));
	// P1 estimate: one minute per item; a sub-minute budget produces an empty round.
	const limit = Math.min(input.max_items, Math.floor(input.budget_minutes));
	const items = pickItems(remaining, available, limit, new Set(), input, nodes, problems);
	const queue_token = `rq_${now}_${randomUUID()}`;
	companionReviewStore.saveQueue(queue_token, items, now);
	if (limit > 0 && items.length === 0 && excludedActiveCount > 0) {
		return {
			spoken: `本轮的 ${excludedActiveCount} 道到期题都来自你正在上的课。你可以选择照样复习。`,
			data: { queue_token, items, excluded_active_count: excludedActiveCount },
		};
	}
	return { spoken: items.length ? `准备好了，共${items.length}道题。我们一次做一道。` : "这次没有合适的到期复习题。", data: { queue_token, items, ...(input.report_excluded && excludedActiveCount ? { excluded_active_count: excludedActiveCount } : {}) } };
}

function answerTime(occurredAt: string, createdAt: string, now: number) {
	return Math.min(now, Math.max(Date.parse(createdAt), Date.parse(occurredAt)));
}

function companionEvents(input: CompanionLedgerEntry["input"], item: Pick<CompanionItem, "facet" | "prop_ids" | "confusion_with">, ids: Set<string>, occurred: number): ReviewEvent[] {
		const confusionWith = item.confusion_with.find((id) => ids.has(id));
		const correct = input.outcome === "solved" || input.outcome === "solvedWithHints";
		const requested = ({ again: 1, hard: 2, good: 3, easy: 4 } as const)[input.grade];
		const mapped = gradeForConclude(input.outcome, input.rung)!;
		const rawGrade = requested === 4 && mapped === 3 ? 4 : Math.min(requested, mapped) as ReviewEvent["grade"];
		const grade = calibratedReviewGrade(rawGrade, correct, input.stated_confidence, input.miss_class);
		return item.prop_ids.map((nodeId) => ({
			nodeId, chatId: `xueban:${input.queue_token}`, concludeCallId: input.event_id,
			at: occurred, source: "xueban", channel: item.facet === "listen" ? "heard" : input.modality === "voice" ? "spoken" : "typed",
			...(input.client ? { client: input.client } : {}),
			grade, correct, missClass: input.miss_class, rung: input.rung, questionType: item.facet,
			...(input.stated_confidence === undefined ? {} : { confidence: input.stated_confidence }),
			...(input.miss_class === "discrimination" && item.prop_ids.length === 2 ? { confusionPair: item.prop_ids as [string, string] }
				: input.miss_class === "discrimination" && confusionWith ? { confusionPair: [nodeId, confusionWith] as [string, string] } : {}),
		}));
}

export async function recordReview(raw: unknown, now = Date.now()): Promise<ReviewEnvelope<RecordResult>> {
	const parsed = recordInput.safeParse(raw);
	if (!parsed.success) {
		if (parsed.error.issues.some((issue) => issue.path[0] === "occurred_at")) throw new ReviewError("invalid_time", 422, false, parsed.error.message);
		throw parsed.error;
	}
	const input: RecordInput = parsed.data;
	const replay = companionReviewStore.entries().find((entry) => entry.event_id === input.event_id);
	if (replay) return replay.result;
	const evidence = reviewEvidence(), profile = readLearnerProfile();
	const result = await companionReviewStore.record(input.event_id, (entries) => {
		const queue = companionReviewStore.queue(input.queue_token);
		const occurred = answerTime(input.occurred_at, queue.created_at, now);
		const item = companionReviewStore.resolve(input.queue_token, input.item_id);
		const ids = new Set(evidence.nodes.map((node) => node.id));
		if (!item.prop_ids.every((id) => ids.has(id))) throw new ReviewError("unknown_item", 404);
		const events = companionEvents(input, item, ids, occurred);
		const next = scheduledEvidence(evidence, now, [...entries.flatMap((entry) => entry.events), ...events], profile);
		const due = next.scheduled.filter((card) => item.prop_ids.includes(card.id)).map((card) => card.due).sort();
		const route = reviewRouting(events[0]);
		const routing = route === "teaching" ? "needsTeaching" : route === "discrimination" ? "confusion" : "recall";
		const result = { spoken: routing === "needsTeaching" ? "这个知识点需要再学一遍，已标记。" : routing === "confusion" ? "下次重点比较容易混淆的概念。" : "已记录，接着复习下一题。", data: { next_due: due[0]!, routing } } as ReviewEnvelope<RecordResult>;
		const { response_text, audio_ref, ...metadata } = input;
		companionReviewStore.saveResponse(input.event_id, response_text, audio_ref);
		return { event_id: input.event_id, source: "xueban", modality: input.modality,
			input: { ...metadata, occurred_at: new Date(occurred).toISOString() }, events, result };
	}, input);
	// Only committed graded events can resolve teaching tickets.
	reconcileTeachingTickets(evidence.nodes, evidence.chats, [...collectReviewEvents(evidence.nodes, evidence.chats), ...companionReviewStore.events()], now);
	return result;
}

async function correctReview(eventId: string, raw: unknown, now = Date.now()): Promise<ReviewEnvelope<RecordResult>> {
	const patch = correctionInput.parse(raw);
	return companionReviewStore.correct(eventId, (original, entries) => {
		const input = { ...original.input, ...patch };
		if (input.grade !== original.input.grade) {
			if (input.grade === "again") input.outcome = "movedOn";
			else if (input.outcome === "movedOn" || input.outcome === "surrendered") {
				input.outcome = input.rung && input.rung !== "R0" ? "solvedWithHints" : "solved";
			}
		}
		const savedItem = original.pack_id
			? companionReviewStore.pack(original.pack_id)?.items.find((item) => item.item_id === input.item_id)
			: companionReviewStore.savedItem(input.item_id);
		const previous = [...original.events, ...(original.superseded ?? [])];
		const first = previous[0]!;
		// Older versions could prune the question. The committed evidence still identifies its targets and facet.
		const item = savedItem ?? {
			prop_ids: previous.map((event) => event.nodeId),
			facet: first.questionType as CompanionItem["facet"],
			confusion_with: first.confusionPair?.filter((id) => id !== first.nodeId) ?? [],
		};
		const evidence = reviewEvidence(), ids = new Set(evidence.nodes.map((node) => node.id));
		const generated = companionEvents(input, item, ids, Date.parse(original.input.occurred_at));
		// Grading does not alter the target or time, so each event keeps its original sync eligibility.
		const supersededIds = new Set(original.superseded?.map((event) => event.nodeId));
		const events = generated.filter((event) => !supersededIds.has(event.nodeId));
		const replay = entries.flatMap((entry) => entry === original ? events : entry.events);
		const next = scheduledEvidence(evidence, now, replay);
		const next_due = next.scheduled.filter((card) => item.prop_ids.includes(card.id)).map((card) => card.due).sort()[0] ?? "";
		const route = reviewRouting(generated[0]);
		const routing = route === "teaching" ? "needsTeaching" : route === "discrimination" ? "confusion" : "recall";
		return {
			...original, input, events,
			...(original.superseded === undefined ? {} : { superseded: generated.filter((event) => supersededIds.has(event.nodeId)) }),
			result: { spoken: "已更新评分和错因。", data: { next_due, routing } },
		};
	});
}

export function exportOfflinePack(raw: unknown, now = Date.now(), locale?: string | null, acceptLanguage?: string | null): ReviewEnvelope<OfflinePack> {
 const options = packInput.parse(raw);
 const { input, nodes, problems, remaining, available } = eligibleItems({ budget_minutes: 120, modality: options.modality, max_items: 100, exclude_active_lessons: false }, now, reviewEvidence(locale, acceptLanguage));
 const seen = new Set<string>(), items: CompanionItem[] = [], plan: OfflinePack["plan"] = [];
 const today = planDate(now);
 for (let d = 0; d < options.days; d++) {
  const date = planDate(Date.parse(`${today}T00:00:00+08:00`) + d * 86400000);
  const saved = store.read(date);
  const order = (saved?.items ?? []).filter(i => i.kind === "review").flatMap(i => i.refs.prop_ids ?? []);
  const pool = (d === 0 ? [...remaining] : available.filter(i => Date.parse(i.due) <= dayEndMs(date))).filter(i => !seen.has(i.id));
  pool.sort((a,b) => { const ai = order.indexOf(a.id), bi = order.indexOf(b.id); return (ai < 0 ? Infinity : ai) - (bi < 0 ? Infinity : bi) || Date.parse(a.due) - Date.parse(b.due); });
  const chosen = pickItems(pool.filter(i => order.includes(i.id)), available, options.max_items, seen, input, nodes, problems);
  chosen.push(...pickItems(pool, available, options.max_items - chosen.length, seen, input, nodes, problems));
  // Preserve daily-plan order after the shared interleaving picker.
  chosen.sort((a,b) => { const rank = (i: CompanionItem) => Math.min(...i.prop_ids.map(id => order.includes(id) ? order.indexOf(id) : Infinity)); return rank(a) - rank(b); });
  items.push(...chosen); plan.push({ date, source: saved ? "daily_plan" : "due", item_ids: chosen.map(i => i.item_id) });
 }
 const pack: OfflinePack = { version: 1, pack_id: `op_${now}_${randomUUID()}`, created_at: new Date(now).toISOString(), valid_until: new Date(dayEndMs(plan.at(-1)!.date)).toISOString(), items, plan };
 companionReviewStore.savePack(pack);
 return { spoken: `离线复习包准备好了：${plan.map((p,i) => `${i === 0 ? "今天" : i === 1 ? "明天" : p.date}${p.item_ids.length}道`).join("，")}，可用到${plan.at(-1)!.date}。`, data: pack };
}

export async function syncEvents(raw: unknown, now = Date.now()): Promise<ReviewEnvelope<SyncResult>> {
 const batch = syncInput.parse(raw), output: SyncResult = { accepted: [], no_interval_change: [], duplicates: [], rejected: [] }, inputs: SyncEventInput[] = [];
 for (const rawEvent of batch.events) {
  const parsed = syncEventInput.safeParse(rawEvent);
  if (parsed.success) inputs.push(parsed.data);
  else output.rejected.push({ event_id: typeof rawEvent === "object" && rawEvent !== null && "event_id" in rawEvent && typeof rawEvent.event_id === "string" ? rawEvent.event_id : null, reason: parsed.error.issues.some(i => i.path[0] === "occurred_at") ? "invalid_time" : "invalid_event" });
 }
 inputs.sort((a,b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || a.event_id.localeCompare(b.event_id));
 const evidence = reviewEvidence(), profile = readLearnerProfile(), transcript = collectReviewEvents(evidence.nodes, evidence.chats), ids = new Set(evidence.nodes.map(n => n.id));
 await companionReviewStore.recordMany(entries => {
  const added: CompanionLedgerEntry[] = [], latest = new Map<string, number>();
  for (const e of [...transcript, ...entries.flatMap(e => e.events)]) latest.set(e.nodeId, Math.max(latest.get(e.nodeId) ?? -Infinity, e.at));
  for (const input of inputs) {
   const all = [...entries, ...added];
   if (all.some(e => e.event_id === input.event_id)) { output.duplicates.push(input.event_id); continue; }
   const pack = companionReviewStore.pack(input.pack_id);
   const reject = (reason: SyncResult["rejected"][number]["reason"]) => output.rejected.push({ event_id: input.event_id, reason });
   if (!pack) { reject("unknown_pack"); continue; }
   const item = pack.items.find(i => i.item_id === input.item_id);
   if (!item || !item.prop_ids.every(id => ids.has(id))) { reject("unknown_item"); continue; }
   const occurred = answerTime(input.occurred_at, pack.created_at, now);
   if (all.some(e => e.input.queue_token === input.pack_id && e.input.item_id === input.item_id)) { output.duplicates.push(input.event_id); continue; }
   const { pack_id, response_text, audio_ref, ...metadata } = input;
   const record: RecordInput = { ...metadata, queue_token: pack_id, response_text, ...(audio_ref === undefined ? {} : { audio_ref }) };
   const generated = companionEvents(record, item, ids, occurred), events: ReviewEvent[] = [], superseded: ReviewEvent[] = [];
   for (const e of generated) {
    if ((latest.get(e.nodeId) ?? -Infinity) >= e.at) superseded.push(e);
    else { events.push(e); latest.set(e.nodeId, e.at); }
   }
   companionReviewStore.saveResponse(input.event_id, response_text, audio_ref);
   const route = reviewRouting(generated[0]);
   added.push({ event_id: input.event_id, source: "xueban", modality: input.modality, pack_id, synced_at: new Date(now).toISOString(), input: { ...metadata, queue_token: pack_id, occurred_at: new Date(occurred).toISOString() }, events, superseded,
    result: { spoken: "已记录离线作答。", data: { next_due: "", routing: route === "teaching" ? "needsTeaching" : route === "discrimination" ? "confusion" : "recall" } } });
   output.accepted.push(input.event_id);
   if (superseded.length) output.no_interval_change.push(input.event_id);
  }
  if (added.length) {
   const next = scheduledEvidence(evidence, now, [...entries, ...added].flatMap(e => e.events), profile);
   for (const entry of added) entry.result.data.next_due = next.scheduled.filter(c => [...entry.events, ...(entry.superseded ?? [])].some(e => e.nodeId === c.id)).map(c => c.due).sort()[0]!;
  }
  return { added, output };
 });
 reconcileTeachingTickets(evidence.nodes, evidence.chats, [...transcript, ...companionReviewStore.events()], now);
 return { spoken: `同步完成：收到 ${output.accepted.length} 条，其中 ${output.no_interval_change.length} 条电脑上已复习过，只记录不改间隔；重复 ${output.duplicates.length} 条，未收下 ${output.rejected.length} 条。`, data: output };
}

/** Self-graded answers from a phone's own ledger, at the time they were given. They
 *  follow the offline-pack rule: a later review here keeps its interval. */
export async function recordPhoneReviews(reviews: readonly { id: string; nodeId: string; rating: 1 | 2 | 3 | 4; answer: string; at: string }[], now = Date.now()) {
	const evidence = reviewEvidence(), profile = readLearnerProfile(), aliases = graphAliases(evidence.nodes);
	const ids = new Set(evidence.nodes.map((node) => node.id));
	const transcript = collectReviewEvents(evidence.nodes, evidence.chats);
	const grades = { 1: ["again", "movedOn"], 2: ["hard", "solved"], 3: ["good", "solved"], 4: ["easy", "solved"] } as const;
	const rejected: string[] = [];
	await companionReviewStore.recordMany((entries) => {
		const added: CompanionLedgerEntry[] = [], known = new Set(entries.map((entry) => entry.event_id)), latest = new Map<string, number>();
		for (const event of [...transcript, ...graphLearningStore.events(), ...entries.flatMap((entry) => entry.events)]) {
			latest.set(event.nodeId, Math.max(latest.get(event.nodeId) ?? -Infinity, event.at));
		}
		for (const review of reviews.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
			if (known.has(review.id)) continue;
			const nodeId = aliases.get(review.nodeId) ?? review.nodeId;
			if (!ids.has(nodeId)) { rejected.push(review.id); continue; }
			const occurred = Math.min(now, Date.parse(review.at)), [grade, outcome] = grades[review.rating];
			const input: CompanionLedgerEntry["input"] = { client: "mobile", event_id: review.id, queue_token: "phone", item_id: nodeId, grade, outcome,
				miss_class: null, rung: null, latency_s: 0, modality: "text", occurred_at: new Date(occurred).toISOString() };
			const generated = companionEvents(input, { facet: "recall", prop_ids: [nodeId], confusion_with: [] }, ids, occurred);
			const older = (latest.get(nodeId) ?? -Infinity) >= occurred;
			if (!older) latest.set(nodeId, occurred);
			known.add(review.id);
			companionReviewStore.saveResponse(review.id, review.answer);
			added.push({ event_id: review.id, source: "xueban", modality: "text", synced_at: new Date(now).toISOString(), input,
				events: older ? [] : generated, superseded: older ? generated : [],
				result: { spoken: "已记录手机上的复习。", data: { next_due: "", routing: "recall" } } });
		}
		if (added.length) {
			const next = scheduledEvidence(evidence, now, [...entries, ...added].flatMap((entry) => entry.events), profile);
			const due = new Map(next.scheduled.map((card) => [card.id, card.due]));
			for (const entry of added) entry.result.data.next_due = due.get(entry.input.item_id)!;
		}
		return { added, output: undefined };
	});
	reconcileTeachingTickets(evidence.nodes, evidence.chats, [...transcript, ...companionReviewStore.events()], now);
	scheduleReviewPreparation();
	return rejected;
}

function reviewFailure(error: unknown, invalid = false) {
	const status = error instanceof ReviewError ? error.status : invalid ? 400 : 500;
	const retryable = error instanceof ReviewError ? error.retryable : !invalid;
	const message = error instanceof Error ? error.message : String(error);
	return Response.json({ spoken: message, data: { error: error instanceof ReviewError ? error.code : invalid ? "invalid_review_input" : message, retryable } },
		{ status, headers: { "Cache-Control": "no-store", ...(retryable ? { "Retry-After": "1" } : {}) } });
}

export async function companionReviewResponse(request: Request, kind: "snapshot" | "queue" | "events" | "pack" | "sync" | { eventId: string }) {
	const locale = new URL(request.url).searchParams.get("locale");
	const acceptLanguage = request.headers.get("accept-language");
	let input: unknown;
	try {
		input = kind === "snapshot" ? Object.fromEntries(new URL(request.url).searchParams) : await request.json();
	} catch (error) {
		return reviewFailure(error, true);
	}
	try {
		const result = typeof kind === "object" ? await correctReview(kind.eventId, input)
			: kind === "snapshot" ? learnerSnapshot(input, Date.now(), locale, acceptLanguage)
			: kind === "queue" ? getReviewQueue(input, Date.now(), locale, acceptLanguage)
			: kind === "pack" ? exportOfflinePack(input, Date.now(), locale, acceptLanguage)
			: kind === "sync" ? await syncEvents(input) : await recordReview(input);
		if (kind === "events" || kind === "sync" || typeof kind === "object") scheduleReviewPreparation();
		return Response.json(result, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		return reviewFailure(error, error instanceof z.ZodError);
	}
}
