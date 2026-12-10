import type { ChatRecord, GraphChain, GraphNode, NotesSource } from "./contracts.ts";
import type { LhMessage } from "./native-messages.ts";
import { collectReviewEvents, type ReviewEvent } from "./review.ts";
import { sourceFileLabel } from "./source-label.ts";
import {
	isSourceDeletionMutation,
	normalizeEpistemicRecord,
	type EpistemicLedgerInput,
	type GraphMutationRecord,
} from "./graph-mutations.ts";

export interface GraphHistoryEvent {
	id: string;
	kind: "session" | "extraction" | "source" | "review";
	subkind?: "teaching" | "deletion" | "restoration" | "simplification" | "epistemic" | "refactor" | "refactor-undo";
	at: number;
	title: string;
	sourceId?: string;
	chatId?: string;
	nodeIds: string[];
	chainIds: string[];
	detail?: string;
}

export interface GraphHistoryPayload {
	events: GraphHistoryEvent[];
	limitations: string[];
}

/** Full transcripts are read only to derive grades; none of their bodies enter the payload. */
export type GraphHistoryChat = Pick<ChatRecord, "id" | "title" | "createdAt" | "kind"> & {
	messages?: readonly LhMessage[];
};

export interface GraphHistoryInput {
	/** Raw append-order rows, including later link-appends and chain reassertions. */
	nodeLines: readonly GraphNode[];
	chainLines: readonly GraphChain[];
	/** Merged current propositions, for the existing unique teaching-check mapping. */
	nodes: readonly GraphNode[];
	chats: readonly GraphHistoryChat[];
	sources: readonly NotesSource[];
	/** Append-only lifecycle mutations (deletions, chain simplifications). */
	mutations?: readonly GraphMutationRecord[];
	/** Append-only epistemic verifications, contradictions, and Arena rulings. */
	epistemicLines?: readonly EpistemicLedgerInput[];
	recordedReviews?: readonly ReviewEvent[];
}

function recordedTime(value: string | undefined): number | undefined {
	if (typeof value !== "string" || value.trim().length === 0) return undefined;
	const at = Date.parse(value);
	return Number.isFinite(at) ? at : undefined;
}

function eventId(kind: GraphHistoryEvent["kind"], ...parts: (string | number)[]): string {
	return `${kind}:${parts.map((part) => encodeURIComponent(String(part))).join(":")}`;
}

function uniqueSorted(ids: Iterable<string>): string[] {
	return [...new Set(ids)].sort();
}

/** Reject legacy parser fallbacks: a timestamp must exist on the grading record itself. */
export function hasRecordedReviewTimestamp(review: ReviewEvent, messages: readonly LhMessage[]): boolean {
	const origin = messages.find((message) => review.source === "practice"
		? message.role === "assistant" && Array.isArray(message.content)
			&& message.content.some((block) => block.type === "toolCall" && block.id === review.concludeCallId)
		: message.role === "toolResult" && message.toolCallId === review.concludeCallId);
	return typeof origin?.timestamp === "number" && Number.isFinite(origin.timestamp)
		&& Number.isFinite(review.at) && review.at === origin.timestamp;
}

/**
 * A read of surviving evidence, not an event store or a historical layout.
 * Node/chain createdAt is stamped by mergeFindings at the actual merge;
 * checkpoints can instead refer to source activity and are not merge clocks.
 */
export function createGraphHistory(input: GraphHistoryInput): GraphHistoryPayload {
	const { nodeLines, chainLines, nodes, chats, sources } = input;
	const events: GraphHistoryEvent[] = [];
	const limitations: string[] = [];
	const chatsById = new Map(chats.map((chat) => [chat.id, chat]));
	const sourcesById = new Map(sources.map((source) => [source.id, source]));
	const labelOf = (id: string): string => {
		// A conflicting source identity cannot safely be labeled as either record.
		if (chatsById.has(id) && sourcesById.has(id)) return id;
		return chatsById.get(id)?.title
			?? (sourcesById.has(id) ? sourceFileLabel(sourcesById.get(id)!.filePath) : id);
	};
	const linksOf = (id: string): Pick<GraphHistoryEvent, "nodeIds" | "chainIds"> => ({
		nodeIds: uniqueSorted(nodes.filter((node) => node.provenance.some((point) => point.chatId === id)).map((node) => node.id)),
		chainIds: uniqueSorted(chainLines.filter((chain) => chain.provenance.some((point) => point.chatId === id)).map((chain) => chain.id)),
	});
	for (const chat of chatsById.values()) {
		const at = recordedTime(chat.createdAt);
		if (at === undefined) continue;
		events.push({
			id: eventId("session", chat.id), kind: "session", at, title: chat.title,
			...(chat.kind !== "practice" && { subkind: "teaching" as const }),
			sourceId: chat.id, chatId: chat.id, ...linksOf(chat.id), detail: "Recorded session creation.",
		});
	}
	for (const source of sourcesById.values()) {
		const at = recordedTime(source.importedAt);
		if (at === undefined) continue;
		events.push({
			id: eventId("source", source.id, at), kind: "source", at,
			title: sourceFileLabel(source.filePath), sourceId: source.id, ...linksOf(source.id),
			detail: "Recorded source import; the source record retains its latest import time.",
		});
	}

	type MergeGroup = { event: GraphHistoryEvent; nodeRows: number; chainRows: number };
	const merges = new Map<string, MergeGroup>();
	let ambiguous = false;
	let unknownSource = false;
	const addRow = (line: GraphNode | GraphChain, rowKind: "node" | "chain", index: number): void => {
		const at = recordedTime(line.createdAt);
		if (at === undefined) return;
		const provenance = uniqueSorted(line.provenance.map((point) => point.chatId).filter((id) => id.trim().length > 0));
		const completeProvenance = line.provenance.every((point) => point.chatId.trim().length > 0);
		const sourceId = completeProvenance && provenance.length === 1 ? provenance[0] : undefined;
		// Only a uniquely attributed raw row can join a merge batch. Never
		// choose the first provenance point, or coalesce unrelated unknown rows.
		const key = sourceId === undefined
			? eventId("extraction", at, rowKind, line.id, index)
			: eventId("extraction", at, sourceId);
		let group = merges.get(key);
		if (group === undefined) {
			const conflicting = sourceId !== undefined && chatsById.has(sourceId) && sourcesById.has(sourceId);
			const known = sourceId !== undefined && (chatsById.has(sourceId) || sourcesById.has(sourceId));
			ambiguous ||= sourceId === undefined || conflicting;
			unknownSource ||= sourceId !== undefined && !known;
			group = { nodeRows: 0, chainRows: 0, event: {
				id: key, kind: "extraction", at,
				title: sourceId === undefined ? "Graph extraction" : labelOf(sourceId),
				...(sourceId === undefined ? {} : { sourceId }),
				...(sourceId !== undefined && chatsById.has(sourceId) && !conflicting ? { chatId: sourceId } : {}),
				nodeIds: [], chainIds: [],
				...(sourceId === undefined ? { detail: provenance.length === 0
					? "The raw record has no source provenance; its merge cannot be attributed to a source."
					: !completeProvenance ? "The raw record has incomplete source provenance; its merge cannot be attributed to one source."
						: `The raw record names multiple sources (${provenance.join(", ")}); its merge cannot be attributed to one source.` }
					: conflicting ? { detail: "The provenance key matches both a session and an imported source; its source type is ambiguous." }
						: !known ? { detail: "The provenance key is retained, but its session or source record is unavailable." } : {}),
			} };
			merges.set(key, group);
		}
		if (rowKind === "node") {
			group.nodeRows++;
			group.event.nodeIds.push(line.id);
		} else {
			group.chainRows++;
			group.event.chainIds.push(line.id);
		}
	};
	nodeLines.forEach((line, index) => addRow(line, "node", index));
	chainLines.forEach((line, index) => addRow(line, "chain", index));
	for (const { event, nodeRows, chainRows } of merges.values()) {
		event.nodeIds = uniqueSorted(event.nodeIds);
		event.chainIds = uniqueSorted(event.chainIds);
		event.detail = `${nodeRows} proposition record(s), ${chainRows} chain assertion(s) at the recorded merge time.${event.detail ? ` ${event.detail}` : ""}`;
		events.push(event);
	}
	if (ambiguous) limitations.push("Some raw records have missing or ambiguous source provenance; those merges are kept separate and are not assigned to a guessed source.");
	if (unknownSource) limitations.push("Some provenance keys have no remaining session or imported-source record; their source identity is not inferred.");

	const reviewChats = chats.map((chat) => ({ ...chat, messages: chat.messages ?? [] }));
	const reviews = new Map<string, { event: GraphHistoryEvent; evidence: ReviewEvent[] }>();
	const recorded = input.recordedReviews ?? collectReviewEvents(nodes, reviewChats).filter((review) =>
		hasRecordedReviewTimestamp(review, chatsById.get(review.chatId)?.messages ?? []));
	for (const review of recorded) {
		const chat = chatsById.get(review.chatId);
		if (!Number.isFinite(review.at)) continue;
		const key = eventId("review", review.chatId, review.concludeCallId, review.at);
		let group = reviews.get(key);
		if (group === undefined) {
			group = { event: {
				id: key, kind: "review", at: review.at, title: chat?.title ?? (review.source === "xueban" ? "同伴复习" : "图谱复习"),
				...(chat && { sourceId: review.chatId, chatId: review.chatId }), nodeIds: [], chainIds: [],
			}, evidence: [] };
			reviews.set(key, group);
		}
		group.event.nodeIds.push(review.nodeId);
		group.evidence.push(review);
	}
	for (const { event, evidence } of reviews.values()) {
		event.nodeIds = uniqueSorted(event.nodeIds);
		const grades = uniqueSorted(evidence.map((review) => String(review.grade))).join(", ");
		const source = evidence[0]!.source;
		const kind = source === "check" ? "Teaching check" : source === "probe" ? "Graded probe" : "Practice review";
		event.detail = `${kind}; recorded FSRS grade(s): ${grades} / 4; ${event.nodeIds.length} proposition target(s).`;
		events.push(event);
	}

	// Recorded destructive & maintenance lifecycle mutations (deletions & chain simplifications)
	for (const mutation of input.mutations ?? []) {
		if (mutation.kind === "merge") continue; // merge rows are already represented by raw nodeLines/chainLines
		const at = recordedTime(mutation.at);
		if (at === undefined) continue;
		if (mutation.kind === "structure-rows") continue;
		if (mutation.kind === "refactor" || mutation.kind === "undo-refactor") {
			const subkind = mutation.kind === "refactor" ? "refactor" : "refactor-undo";
			events.push({
				id: eventId("extraction", subkind, mutation.id, at),
				kind: "extraction", subkind, at,
				title: subkind === "refactor" ? "Graph edit" : "Graph edit undone",
				nodeIds: uniqueSorted(mutation.changes?.nodes.map(({ id }) => id) ?? []),
				chainIds: uniqueSorted(mutation.changes?.chains.map(({ id }) => id) ?? []),
			});
			continue;
		}
		if (mutation.kind === "restore") {
			events.push({
				id: eventId("extraction", "restoration", mutation.id, at),
				kind: "extraction",
				subkind: "restoration",
				at,
				title: "Graph restoration",
				nodeIds: uniqueSorted(mutation.restoredNodeIds ?? []),
				chainIds: uniqueSorted(mutation.restoredChainIds ?? []),
			});
			continue;
		}
		const sourceId = mutation.sourceId?.trim() || undefined;
		const conflicting = sourceId !== undefined && chatsById.has(sourceId) && sourcesById.has(sourceId);
		if (mutation.kind === "simplify") {
			const deletedChains = mutation.deletedChains ?? [];
			events.push({
				id: eventId("extraction", "simplification", mutation.id, at),
				kind: "extraction",
				subkind: "simplification",
				at,
				title: sourceId !== undefined ? labelOf(sourceId) : "Chain simplification",
				...(sourceId === undefined ? {} : { sourceId }),
				...(sourceId !== undefined && chatsById.has(sourceId) && !conflicting ? { chatId: sourceId } : {}),
				nodeIds: [],
				chainIds: uniqueSorted(deletedChains.map((c) => c.id)),
				detail: `Chain simplification removed ${deletedChains.length} redundant chain(s).`,
			});
		} else {
			const deletedNodes = mutation.deletedNodes ?? [];
			const deletedChains = mutation.deletedChains ?? [];
			const fallbackTitle =
				mutation.kind === "delete-sources"
					? "删除资料"
					: mutation.kind === "delete-chain"
						? "Chain deletion"
						: mutation.kind === "delete-node"
							? "Proposition deletion"
							: "Session graph purge";
			const sourceLabel = sourceId === undefined ? undefined
				: (isSourceDeletionMutation(mutation) ? mutation.sourceLabels?.[sourceId] : undefined) ?? labelOf(sourceId);
			events.push({
				id: eventId("extraction", "deletion", mutation.id, at),
				kind: "extraction",
				subkind: "deletion",
				at,
				title: sourceLabel ?? fallbackTitle,
				...(sourceId === undefined ? {} : { sourceId }),
				...(sourceId !== undefined && chatsById.has(sourceId) && !conflicting ? { chatId: sourceId } : {}),
				nodeIds: uniqueSorted(deletedNodes.map((n) => n.id)),
				chainIds: uniqueSorted(deletedChains.map((c) => c.id)),
				detail: `Recorded ${mutation.kind}: ${deletedNodes.length} proposition(s), ${deletedChains.length} chain(s) removed.`,
			});
		}
	}

	// Recorded epistemic verification, dispute, and Arena verdict events (privacy-safe: IDs and statuses only)
	(input.epistemicLines ?? []).forEach((raw, index) => {
		const rec = normalizeEpistemicRecord(raw);
		if (rec === null) return;
		const at = recordedTime(rec.updatedAt);
		if (at === undefined) return;
		const title =
			rec.verifiedBy === "arena"
				? "Arena epistemic verdict"
				: `Epistemic ${rec.status}`;
		const scopeSuffix =
			rec.scopeConditions && rec.scopeConditions.length > 0
				? `; ${rec.scopeConditions.length} scope condition(s)`
				: "";
		events.push({
			id: eventId("review", "epistemic", rec.nodeId || "claim", at, index),
			kind: "review",
			subkind: "epistemic",
			at,
			title,
			nodeIds: uniqueSorted([rec.nodeId, ...(rec.conflictWith ?? [])].filter((id) => id.trim().length > 0)),
			chainIds: [],
			detail: `Epistemic status set to ${rec.status} (by ${rec.verifiedBy})${scopeSuffix}.`,
		});
	});

	return { events: events.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)), limitations };
}
