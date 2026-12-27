/**
 * PHONE LEDGER SYNC. A phone that studied without this computer sends its
 * operation log here in order, then takes back the merged state. Phone ids are
 * kept as they are, so sending the same batch again changes nothing.
 */
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { PATHS } from "../../config.ts";
import type { GraphNode } from "../core/contracts/graph.ts";
import { graphAliases } from "../core/graph-refactor.ts";
import { danglingQuestionOf, type LhMessage } from "../core/native-messages.ts";
import { mergeEdit } from "../core/phone-merge.ts";
import type { ReviewCardState } from "../core/review.ts";
import { chatStore, importChat, moveChat, renameChat } from "../store/chats.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { dataPath } from "../store/data-path.ts";
import { graphStore, refactorGraph } from "../store/graph.ts";
import { readJsonIfExists } from "../store/read-file.ts";
import { recordPhoneReviews } from "./companion-review.ts";
import { deleteGraphNode, graphTrash, restoreGraphTrashEntry } from "./graph.ts";
import { graphNotes } from "./graph-notes.ts";
import { deleteWord, mergePhoneWord, readNotebook, restoreWord } from "./language-notebook.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";
import { hiddenReviewId } from "./review-preparation.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { requestDeviceToken } from "./desktop-access.ts";
import { verifyDeviceToken } from "./device-pairing.ts";

const id = z.string().max(220).regex(/^[A-Za-z0-9_-]+$/);
const at = z.iso.datetime({ offset: true });
/** `base` holds what each changed field said on the phone before the edit. */
const edit = { at, base: z.record(z.string(), z.string()).optional() };
const operation = z.discriminatedUnion("type", [
	z.object({ type: z.literal("course"), id, title: z.string(), createdAt: at,
		renameAt: at.optional(), archiveAt: at.optional(), trashAt: at.optional(), archived: z.boolean().optional(), deleted: z.boolean().optional() }),
	z.object({ type: z.literal("message"), id, courseId: id, role: z.enum(["user", "assistant"]), text: z.string(), at }),
	z.object({ type: z.literal("node"), id, courseId: id.nullable(), title: z.string(), summary: z.string(), note: z.string(),
		quote: z.string(), createdAt: at, deleted: z.boolean().optional(), ...edit }),
	z.object({ type: z.literal("edge"), id, from: id, to: id, createdAt: at }),
	z.object({ type: z.literal("vocab"), id, word: z.string(), lang: z.string(), meaning: z.string(), sentence: z.string(),
		phonetic: z.string(), note: z.string(), courseId: id.nullable(), createdAt: at, deleted: z.boolean().optional(), ...edit }),
	z.object({ type: z.literal("review"), id, nodeId: id, rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
		answer: z.string(), at }),
]);
export const phoneSyncInput = z.object({
	/** The library the phone believes it is talking to. Nothing is applied when it is another one. */
	library: z.string().optional(), operations: z.array(operation).default([]),
	/** Version of the snapshot already on the phone. */
	have: z.string().optional(), /** Further batches follow, so skip the snapshot. */ more: z.boolean().optional(),
});
type Operation = z.infer<typeof operation>;
type Op<T extends Operation["type"]> = Extract<Operation, { type: T }>;

/** Knowledge saved outside any lesson still needs a home for review membership. */
const LOOSE_NOTES = "phone_notes";

function nativeMessage(op: Op<"message">): LhMessage {
	const timestamp = Date.parse(op.at), content = [{ type: "text" as const, text: op.text }];
	if (op.role === "user") return { id: op.id, role: "user", content, timestamp } as LhMessage;
	return {
		id: op.id, role: "assistant", content, timestamp, api: "openai-completions", provider: "phone", model: "phone", stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	} as LhMessage;
}

function applyCourse(op: Op<"course">) {
	const chat = chatStore.getChat(op.id) ?? importChat({ id: op.id, title: op.title, createdAt: op.createdAt });
	const newer = (time: string, previous?: string) => !previous || Date.parse(time) > Date.parse(previous);
	if (op.renameAt && newer(op.renameAt, chat.titleChangedAt)) renameChat(op.id, op.title, op.renameAt);
	if (op.archiveAt && op.archived !== undefined && newer(op.archiveAt, chat.archiveChangedAt ?? chat.archivedAt)) {
		moveChat(op.id, op.archived ? "archive" : "unarchive", undefined, op.archiveAt);
	}
	if (op.trashAt && op.deleted !== undefined && newer(op.trashAt, chat.trashChangedAt ?? chat.trashedAt)
		&& (!op.deleted || Date.parse(op.trashAt) >= Date.parse(chat.updatedAt))) {
		moveChat(op.id, op.deleted ? "trash" : "restore", undefined, op.trashAt);
	}
}

function applyMessages(courseId: string, ops: Op<"message">[]) {
	const messages = [...chatStore.getChat(courseId)!.messages];
	const before = JSON.stringify(messages);
	// An open question must stay on the last assistant turn until the learner answers it.
	let insert = danglingQuestionOf(messages) ? messages.findLastIndex(m => m.role === "assistant") : messages.length;
	for (const op of ops) {
		const index = messages.findIndex((message) => message.id === op.id);
		if (index === -1) messages.splice(insert++, 0, nativeMessage(op));
		else if (messages[index]?.role === "assistant" && (messages[index] as { provider?: string }).provider === "phone") {
			messages[index] = nativeMessage(op);
		}
	}
	if (JSON.stringify(messages) !== before) chatStore.saveMessages(courseId, messages);
}

function applyNode(op: Op<"node">) {
	const rows = graphStore.readNodes().filter((node) => node.id === op.id);
	if (op.deleted) {
		if (rows.length) deleteGraphNode(op.id);
		return;
	}
	if (!rows.length) {
		if (graphAliases(graphStore.readNodes()).has(op.id)) return;
		const trashed = graphTrash().entries.find((entry) => entry.kind === "node" && entry.nodes.some((node) => node.id === op.id));
		if (trashed) {
			// Deleted here after the phone's last edit: the deletion stands (it stays recoverable).
			if (op.deleted === undefined || Date.parse(trashed.at) > Date.parse(op.at)) return;
			restoreGraphTrashEntry(trashed.mutationId);
		} else {
			const home = op.courseId && chatStore.getChat(op.courseId) ? op.courseId : LOOSE_NOTES;
			if (home === LOOSE_NOTES && !chatStore.getChat(LOOSE_NOTES)) {
				importChat({ id: LOOSE_NOTES, title: "手机记下的知识点", createdAt: op.createdAt });
				moveChat(LOOSE_NOTES, "archive");
			}
			graphStore.appendNode({ id: op.id, name: op.title, statement: op.summary || op.title, aliases: op.quote ? [op.quote] : [],
				createdAt: op.createdAt, provenance: [{ chatId: home, messageId: "" }] });
			if (op.note) graphNotes.mergePhoneText(op.id, op.note, op.at);
			return;
		}
	}
	const node = graphStore.readNodes().find((row) => row.id === op.id)!;
	const edited = graphStore.readMutations!().findLast((mutation) => mutation.changes?.nodes.some((row) => row.id === op.id))?.at;
	const next = mergeEdit({ name: node.name, statement: node.statement },
		{ name: op.title, statement: op.summary || op.title },
		op.base && { ...("title" in op.base && { name: op.base.title! }), ...("summary" in op.base && { statement: op.base.summary! }), ...("note" in op.base && { note: op.base.note! }) },
		edited === undefined || Date.parse(op.at) > Date.parse(edited));
	if (Object.keys(next).length) refactorGraph([{ kind: "edit", id: op.id, ...next }]);
	if (!op.base || "note" in op.base) graphNotes.mergePhoneText(op.id, op.note, op.at, op.base?.note);
}

function applyEdge(op: Op<"edge">) {
	const live = new Set(graphStore.readNodes().map((node) => node.id));
	if (!live.has(op.from) || !live.has(op.to) || op.from === op.to) return false;
	if (graphStore.readChains().some((chain) => chain.conclusion === op.to && chain.premises.length === 1 && chain.premises[0] === op.from)) return;
	graphStore.appendChain({ id: `arg_${op.id}`, premises: [op.from], conclusion: op.to, createdAt: op.createdAt, provenance: [] });
}

function applyVocab(op: Op<"vocab">) {
	const entry = readNotebook().entries.find((word) => word.id === op.id);
	if (entry && op.deleted !== undefined && op.deleted !== Boolean(entry.deletedAt)) {
		if (op.deleted) deleteWord(op.id);
		else restoreWord(op.id);
	}
	if (op.deleted && entry) return;
	mergePhoneWord(op);
}

/** Apply one batch in phone order. The rejected ones name content this computer no longer has. */
export async function applyPhoneOperations(operations: Operation[], now = Date.now()) {
	const messages = Map.groupBy(operations.filter((op) => op.type === "message"), (op) => op.courseId);
	const courses = new Set(operations.filter(op => op.type === "course").map(op => op.id));
	if ([...messages.keys()].some(id => !courses.has(id) && !chatStore.getChat(id))) throw new PhoneSyncBusy();
	const busy = [...messages.keys()].find((courseId) => isTurnRunning(courseId));
	if (busy) throw new PhoneSyncBusy();
	for (const op of operations) if (op.type === "course") applyCourse(op);
	for (const [courseId, ops] of messages) applyMessages(courseId, ops);
	const rejected: string[] = [];
	for (const op of operations) {
		if (op.type === "node") applyNode(op);
		else if (op.type === "edge" && applyEdge(op) === false) rejected.push(op.id);
		else if (op.type === "vocab") applyVocab(op);
	}
	const reviews = operations.filter((op) => op.type === "review");
	if (reviews.length) rejected.push(...await recordPhoneReviews(reviews, now));
	return rejected;
}
class PhoneSyncBusy extends Error {}

export interface PhoneSnapshot {
	courses: { id: string; title: string; createdAt: string; updatedAt: string; archivedAt: string | null; deletedAt: string | null }[];
	nodes: { id: string; courseId: string | null; title: string; summary: string; note: string; createdAt: string; x?: number; y?: number }[];
	/** Deleted or merged away here. The phone moves them to its recycle bin. */
	goneNodes: string[];
	edges: { from: string; to: string; createdAt: string }[];
	vocab: { id: string; word: string; lang: string; meaning: string; sentence: string; phonetic: string; note: string; courseId: string | null; createdAt: string; updatedAt: string; deletedAt: string | null }[];
	schedule: { nodeId: string; due: string; state: ReviewCardState; reps: number; lapses: number; stability: number; lastReview: string | null }[];
	reviews: { id: string; attemptId: string; nodeId: string; rating: number; at: string }[];
}

export function phoneSnapshot(locale?: string | null, acceptLanguage?: string | null, now = Date.now()): PhoneSnapshot {
	const evidence = reviewEvidence(locale, acceptLanguage), review = scheduledEvidence(evidence, now);
	const words = readNotebook().entries, wordIds = new Set(words.map((word) => word.id));
	const notes = graphNotes.all(), positions = graphStore.readPositions(), hidden = hiddenReviewId();
	const live = new Set(evidence.nodes.map((node) => node.id));
	const released = new Set(review.dueNew.map((item) => item.id));
	const gone = [...graphAliases(evidence.nodes).keys(), ...graphTrash().entries.flatMap((entry) => entry.kind === "node" ? entry.nodes.map((node) => node.id) : [])];
	return {
		courses: evidence.summaries.filter((chat) => chat.id !== hidden && chat.id !== LOOSE_NOTES && (chat.messageCount > 0 || !chat.archivedAt || chat.id.startsWith("course_"))).map((chat) => ({
			id: chat.id, title: chat.title, createdAt: chat.createdAt, updatedAt: chat.updatedAt,
			archivedAt: chat.archivedAt ?? null, deletedAt: chat.trashedAt ?? null })),
		nodes: evidence.nodes.filter((node: GraphNode) => !wordIds.has(node.id)).map((node) => ({
			id: node.id, courseId: node.provenance.find((point) => !point.chatId.startsWith("src_") && point.chatId !== LOOSE_NOTES)?.chatId ?? null,
			title: node.name, summary: node.statement, note: notes.get(node.id)?.text ?? "", createdAt: node.createdAt, ...positions[node.id] })),
		goneNodes: [...new Set(gone)].filter((node) => !live.has(node) && !wordIds.has(node)),
		edges: evidence.chains.flatMap((chain) => chain.premises.map((from) => ({ from, to: chain.conclusion, createdAt: chain.createdAt }))),
		vocab: words.map((word) => ({ id: word.id, word: word.word, lang: word.lang, meaning: word.meaning, sentence: word.sentence ?? "",
			phonetic: word.phonetic ?? "", note: word.note ?? "", courseId: word.source?.chatId ?? null,
			createdAt: word.createdAt, updatedAt: word.updatedAt, deletedAt: word.deletedAt ?? null })),
		// Never-reviewed knowledge follows the daily quota here, so the phone does not open with the whole backlog due.
		schedule: review.scheduled.filter((item) => item.reps > 0 || released.has(item.id) || wordIds.has(item.id)).map((item) => ({
			nodeId: item.id, due: item.due, state: item.state, reps: item.reps, lapses: item.lapses, stability: item.stability, lastReview: item.lastReview ?? null })),
		reviews: review.events.map((event) => ({ id: createHash("sha256").update(JSON.stringify([event.chatId, event.concludeCallId, event.nodeId])).digest("hex").slice(0, 32),
			attemptId: event.concludeCallId, nodeId: event.nodeId, rating: event.grade, at: new Date(event.at).toISOString() })),
	};
}

/** Identifies this data folder, whichever address or pairing the phone used to reach it. */
function libraryId(): string {
	const file = dataPath(PATHS.data, "device-sync.json");
	const saved = readJsonIfExists(file) as { library: string } | undefined;
	if (saved) return saved.library;
	const library = randomUUID();
	writeFileAtomicSync(file, JSON.stringify({ library }));
	return library;
}

export async function phoneSyncResponse(request: Request): Promise<Response> {
	const token = requestDeviceToken(request.headers);
	if (!token || !verifyDeviceToken(token)) return Response.json({ error: "请先与电脑配对" }, { status: 403 });
	const parsed = phoneSyncInput.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return Response.json({ error: z.prettifyError(parsed.error) }, { status: 400 });
	const library = libraryId();
	if (parsed.data.library !== library) return Response.json({ library }, { status: parsed.data.operations.length ? 409 : 200 });
	const rejected = await applyPhoneOperations(parsed.data.operations).catch((error: unknown) => {
		if (error instanceof PhoneSyncBusy) return null;
		throw error;
	});
	if (!rejected) return Response.json({ error: "这节课电脑正在讲，讲完会自动接着同步" }, { status: 409 });
	if (parsed.data.more) return Response.json({ library, rejected });
	const snapshot = phoneSnapshot(new URL(request.url).searchParams.get("locale"), request.headers.get("accept-language"));
	const version = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
	return Response.json({ library, rejected, version, ...(version === parsed.data.have ? {} : { snapshot }) }, { headers: { "Cache-Control": "no-store" } });
}
