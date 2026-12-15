import type { ChatRecord, GraphChain, GraphNode } from "../core/contracts.ts";
import type { RecallResult } from "../core/recall.ts";
import { deriveStationProgress } from "../core/lesson-memory.ts";
import type { ReviewSnapshot } from "../core/review.ts";
import { getGraph } from "../core/graph.ts";
import { gradeForConclude, reviewEventsOf } from "../core/review.ts";
import {
	cleanToolCallIds, danglingQuestionOf, hasProbeDone, newGraphContextMessage, userFacingTextOf,
	type LhMarkerMessage, type LhMessage,
} from "../core/native-messages.ts";
import type { RecallSearch } from "../agent/tools/recall.ts";
import { recall } from "./recall.ts";
import { reviewView } from "./review.ts";
import { stores } from "./stores.ts";

export interface RecallContextPorts {
	search: RecallSearch;
	nodes: () => GraphNode[];
	chains: () => GraphChain[];
	review: () => ReviewSnapshot;
	independentSuccesses: () => ReadonlySet<string>;
}

const defaultPorts: RecallContextPorts = {
	search: (query, limit = 6) => recall(query, { limit, backgroundVectors: true }),
	nodes: () => getGraph(stores.graphStore).nodes,
	chains: () => getGraph(stores.graphStore).chains,
	review: reviewView,
	independentSuccesses: () => new Set(stores.chatStore.listChats().flatMap((chat) => {
		const record = stores.chatStore.getChat(chat.id)!;
		return reviewEventsOf(chat.id, record.messages).filter((event) => event.grade >= 3).map((event) => event.nodeId);
	})),
};

export type RecallPhase = "prober" | "teacher" | "prerequisite";

interface StationRecall {
	title: string;
	results: RecallResult[];
}

const stationRecall = new Map<string, { toolCallId: string; treeVersion: number; stations: Map<string, StationRecall> }>();

/** Use the committed local index during the learner's reading/answering pause. */
export async function prefetchStationRecall(record: ChatRecord): Promise<void> {
	const pending = danglingQuestionOf(record.messages);
	if (!pending || record.kind === "practice" || !record.tree?.nodes.length) return;
	const progress = deriveStationProgress(record.tree, record.messages);
	const current = record.tree.nodes.find((node) => node.id === progress?.current?.id);
	const next = record.tree.nodes.find((node) => progress?.nodes.some((item) => item.id === node.id && item.status === "upcoming"));
	const nodes = [current, next].filter((node) => node !== undefined);
	const entry = { toolCallId: pending.toolCallId, treeVersion: record.tree.version, stations: new Map<string, StationRecall>() };
	if (stationRecall.size >= 50) stationRecall.delete(stationRecall.keys().next().value!);
	stationRecall.set(record.id, entry);
	await Promise.all(nodes.map(async (node) => {
		const query = [node.title, node.summary].filter(Boolean).join(" ");
		const results = await recall(query, { limit: 4, localOnly: true });
		entry.stations.set(node.id, { title: node.title, results });
	}));
}

export function prefetchedStations(record: ChatRecord, toolCallId: string): LhMarkerMessage[] {
	const cached = stationRecall.get(record.id);
	if (!cached || cached.toolCallId !== toolCallId || cached.treeVersion !== record.tree?.version) return [];
	return [...cached.stations.entries()].flatMap(([nodeId, { title, results }]) => {
		if (!results.length) return [];
		const marker = recallContextMarker(results, "teacher", `station:${toolCallId}:${nodeId}`);
		marker.content = `[Prefetched station references — ${title} (${nodeId})]\n${marker.content}`;
		return [marker];
	});
}

function hasTrigger(messages: readonly LhMessage[], trigger: string): boolean {
	return messages.some((message) => message.role === "custom" && message.customType === "graph-context" &&
		(message.details as { recallTrigger?: string }).recallTrigger === trigger);
}

export function recallContextMarker(
	results: RecallResult[], phase: RecallPhase, trigger: string,
): LhMarkerMessage {
	const marker = newGraphContextMessage(results.filter((result) => result.kind === "proposition").map((result) => ({
		id: result.id, name: result.title, statement: result.snippet,
	})), []);
	marker.details = {
		...(marker.details as { propositions: unknown[]; chains: string[] }),
		recallResults: results, recallPhase: phase, recallTrigger: trigger,
	};
	marker.content = [
		phase === "prerequisite"
			? "[Recall context] These prerequisites may explain the difficulty. Check the gap; this is not a diagnosis."
			: "[Recall context] Related earlier knowledge and source passages for this learning goal (teach from the source passages; if a claim conflicts with domain principles or omits a needed condition, say so briefly while teaching):",
		...results.map((result) => {
			const location = result.location;
			const at = location === undefined ? "" : "filePath" in location
				? `${location.filePath}${location.page === undefined ? "" : `, page ${location.page}`}` +
					`${location.heading === undefined ? "" : `, ${location.heading}`}`
				: `chat ${location.chatId}, message ${location.messageId}`;
			const tag = result.kind === "source" ? " [unverified source]" : "";
			return [
				`[${result.id}]${tag} ${result.title}${at ? ` (${at})` : ""}\n${result.snippet.slice(0, 1200)}`,
				result.reasons.map((reason) => `${reason.code}: ${reason.detail}`).join("; "),
				...(result.sourceFigures ?? []),
			].join("\n");
		}),
		...results.flatMap((result) => result.sourceFigures ?? []),
	].join("\n\n");
	return marker;
}

function goalQuery(record: ChatRecord, messages: readonly LhMessage[]): string {
	const firstUser = messages.find((message) => message.role === "user");
	const goal = firstUser === undefined ? record.title : userFacingTextOf(firstUser.content).join(" ");
	const calls = messages.flatMap((message) => message.role === "assistant"
		? message.content.filter((block) => block.type === "toolCall" && (block.name === "quiz" || block.name === "explain"))
		: []);
	const last = calls.at(-1);
	const nodeId = last?.type === "toolCall" ? (last.arguments as { nodeId?: string }).nodeId : undefined;
	const node = record.tree?.nodes.find((candidate) => candidate.id === nodeId);
	return [goal, node?.title, node?.summary].filter(Boolean).join(" ").slice(0, 2000);
}

interface FailedAttempt {
	trigger: string;
	query: string;
	targets: string[];
}

function failedAttempt(messages: readonly LhMessage[]): FailedAttempt | undefined {
	const clean = cleanToolCallIds(messages);
	const calls = messages.flatMap((message) => message.role === "assistant"
		? message.content.filter((block) => block.type === "toolCall") : []);
	for (let i = messages.length - 1; i >= 0; i--) {
		const result = messages[i]!;
		if (result.role !== "toolResult" || result.isError) continue;
		const trigger = `attempt:${result.toolCallId}`;
		const call = calls.find((candidate) => candidate.type === "toolCall" && candidate.id === result.toolCallId);
		if (call?.type !== "toolCall" || !clean.has(call.id)) continue;
		if (["quiz", "explain", "probe", "ask_user_question"].includes(call.name) ||
			(call.name === "recall" && "question" in call.arguments)) {
			const args = call.arguments as { type?: string; question: string; nodeId?: string };
			const answer = result.details as { correct?: boolean; dontKnow?: boolean; dismissed?: boolean };
			if (args.type !== "check") return;
			if (hasTrigger(messages, trigger) || !(answer.correct === false || answer.dontKnow || answer.dismissed)) return;
			return { trigger, query: args.question, targets: [] };
		}
		if (call.name === "conclude") {
			const args = call.arguments as { outcome: string; rung?: string };
			if (hasTrigger(messages, trigger) ||
				(gradeForConclude(args.outcome, args.rung) !== 1 && args.outcome !== "dismissed")) return;
			const pose = calls.slice(0, calls.indexOf(call)).findLast((candidate) =>
				candidate.type === "toolCall" && candidate.name === "problem" && clean.has(candidate.id));
			if (pose?.type !== "toolCall") continue;
			const problem = pose.arguments as { statement: string; target?: string[]; mode: string };
			if (problem.mode === "worked") return;
			return { trigger, query: problem.statement, targets: problem.target ?? [] };
		}
	}
}

export function weakPrerequisites(
	targets: readonly string[], nodes: readonly GraphNode[], chains: readonly GraphChain[],
	snapshot: ReviewSnapshot, independentSuccesses: ReadonlySet<string>,
): RecallResult[] {
	const prerequisites = new Set(chains.filter((chain) => targets.includes(chain.conclusion)).flatMap((chain) => chain.premises));
	const review = new Map(snapshot.scheduled.map((item) => [item.id, item]));
	return nodes.filter((node) => prerequisites.has(node.id)).flatMap((node): RecallResult[] => {
		const item = review.get(node.id);
		const reasons: RecallResult["reasons"] = [{ code: "prerequisite", detail: "A direct premise of the proposition just checked." }];
		if (item !== undefined && Date.parse(item.due) <= Date.parse(snapshot.now)) {
			reasons.push({ code: "due", detail: "This prerequisite is due for review." });
		}
		if (item !== undefined && item.lapses > 0) {
			reasons.push({ code: "weak", detail: "Earlier reviews recorded forgetting this prerequisite." });
		}
		if (!independentSuccesses.has(node.id)) {
			reasons.push({ code: "weak", detail: "There is no recorded independent correct retrieval of this prerequisite." });
		}
		return reasons.length === 1 ? [] : [{
			kind: "proposition", id: node.id, title: node.name, snippet: node.statement,
			score: reasons.length, reasons,
		}];
	}).sort((a, b) => b.score - a.score).slice(0, 6);
}

/** Returned markers ride chat-handler's existing write-ahead save and agent history together. */
export async function recallContextAppends(
	record: ChatRecord, appends: readonly LhMessage[], ports: RecallContextPorts = defaultPorts,
): Promise<LhMarkerMessage[]> {
	const messages = [...record.messages, ...appends];
	const markers: LhMarkerMessage[] = [];
	const answer = appends.find((message) => message.role === "toolResult");
	if (answer?.role === "toolResult") markers.push(...prefetchedStations(record, answer.toolCallId));
	const teaching = hasProbeDone(messages);
	const phase = teaching ? "teacher" : "prober";
	const trigger = `entry:${phase}`;
	const firstProbe = !messages.some((message) => message.role === "assistant");
	if (markers.length === 0 && record.kind !== "practice" && (teaching || firstProbe) && !hasTrigger(messages, trigger)) {
		const results = (await ports.search(goalQuery(record, messages), 6)).slice(0, 6);
		if (results.length > 0) markers.push(recallContextMarker(results, phase, trigger));
	}
	const failure = failedAttempt(messages);
	if (failure !== undefined) {
		const matches = failure.targets.length > 0 ? [] : await ports.search(failure.query, 6);
		const targets = failure.targets.length > 0 ? failure.targets : matches.filter((match) =>
			match.kind === "proposition" && match.reasons.some((reason) => ["match", "semantic"].includes(reason.code)),
		).map((match) => match.id);
		const results = weakPrerequisites(targets, ports.nodes(), ports.chains(), ports.review(), ports.independentSuccesses());
		if (results.length > 0) markers.push(recallContextMarker(results, "prerequisite", failure.trigger));
	}
	return markers;
}
