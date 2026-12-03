import { resolve } from "node:path";
import { PATHS } from "../../config.ts";
import { createT, resolveLocale, type Locale } from "../../lib/i18n/translate.ts";
import { reviewGroupsForStart, reviewSessionBody, type PreparedReview, type ReviewGroup } from "../../components/review-session.ts";
import { connectionBackgroundAllowed } from "../agent/subscription-connections.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { emit, subscribe } from "../core/events.ts";
import { activeProblemOf, needsContinuation } from "../core/native-messages.ts";
import type { ReviewSnapshot } from "../core/review.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readJsonIfExists } from "../store/read-file.ts";
import { moveChat } from "../store/chats.ts";
import { handleChatRequest } from "./chat-handler.ts";
import { providerKeyPresent } from "./keys.ts";
import { reviewView } from "./review.ts";
import { createSeededSession, sessionModelDefault } from "./session-creation.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { abortTurn } from "./turn-runs.ts";

interface ReviewSession {
	id: string;
	groupKey: string;
	pickIds: string[];
	wasDue: boolean;
	prompt: string;
	opened: boolean;
}

const file = resolve(/* turbopackIgnore: true */ PATHS.data, "review-preparation.json");
// The file preserves prepared questions across restart. Only the admission
// promises are live, shared across this server's Next entry points.
const globals = globalThis as typeof globalThis & { __lhReviewPreparation?: {
	started?: boolean;
	locale?: Locale;
	timer?: ReturnType<typeof setTimeout>;
	starting: Map<string, Promise<Response>>;
} };
const worker: NonNullable<typeof globals.__lhReviewPreparation> = globals.__lhReviewPreparation ??= { starting: new Map() };

function sessions(): ReviewSession[] {
	return (readJsonIfExists(file) as ReviewSession[] | undefined) ?? [];
}

function saveSessions(entries: ReviewSession[]) {
	writeFileAtomicSync(file, JSON.stringify(entries));
}

export function hiddenReviewId(): string | undefined {
	return sessions().find((entry) => !entry.opened)?.id;
}

function dueIds(snapshot: ReviewSnapshot) {
	return new Set([...snapshot.dueReviews, ...snapshot.dueNew].map((item) => item.id));
}

function reconcile(snapshot: ReviewSnapshot) {
	const entries = sessions();
	const due = dueIds(snapshot);
	const remaining = entries.filter((entry) => {
		const chat = stores.chatStore.getChat(entry.id);
		if (!chat || chat.trashedAt || chat.archivedAt) return false;
		if (!entry.opened) {
			if (entry.pickIds.some((id) => due.has(id))) return true;
			const pending = worker.starting.get(entry.id);
			if (pending) void pending.then(() => abortTurn(entry.id), () => abortTurn(entry.id));
			else abortTurn(entry.id);
			moveChat(entry.id, "trash");
			return false;
		}
		if (worker.starting.has(entry.id) || isTurnRunning(entry.id)) return true;
		const reviewed = new Set(snapshot.events.filter((event) => event.chatId === entry.id).map((event) => event.nodeId));
		const overlaps = entry.pickIds.some((id) => due.has(id) && !reviewed.has(id));
		if (overlaps) return true;
		// An early session can still be resumed before its first review, until a due batch replaces it.
		const groupHasDue = snapshot.groups.some((group) => group.key === entry.groupKey && group.due > 0);
		return !entry.wasDue && reviewed.size === 0 && !groupHasDue;
	});
	if (remaining.length !== entries.length) saveSessions(remaining);
	return remaining;
}

export function preparedReview(snapshot: ReviewSnapshot, locale?: Locale): PreparedReview | null {
	if (locale) worker.locale = locale;
	const due = dueIds(snapshot);
	const entry = sessions().find((candidate) => !candidate.opened && candidate.pickIds.some((id) => due.has(id)));
	if (!entry) {
		if (due.size > 0) scheduleReviewPreparation();
		return null;
	}
	const { id, groupKey } = entry;
	const chat = stores.chatStore.getChat(id);
	if (!chat || chat.trashedAt || chat.archivedAt) return null;
	if (worker.starting.has(id) || isTurnRunning(id)) return { id, groupKey, status: "preparing" };
	return activeProblemOf(chat.messages) ? { id, groupKey, status: "ready" } : null;
}

function createReview(entries: ReviewSession[], group: ReviewGroup, locale: Locale, opened: boolean): ReviewSession {
	const body = reviewSessionBody(group, createT(locale), locale);
	const chat = createSeededSession(body.title, body.kind, body.language, body.graphContext.propositions);
	const entry = {
		id: chat.id, groupKey: group.key, pickIds: group.picks.map((item) => item.id),
		wasDue: group.due > 0, prompt: body.title, opened,
	};
	saveSessions([...entries, entry]);
	return entry;
}

function startOpening(entry: ReviewSession, submit = handleChatRequest, resume = false): Promise<Response> {
	const { id, prompt } = entry;
	const current = worker.starting.get(id);
	if (current) return current;
	const input = resume ? { type: "continue" } : { type: "text", text: prompt };
	const request = new Request("http://localhost/api/chat", { method: "POST", body: JSON.stringify({ chatId: id, input }) });
	const start = submit(request).finally(() => worker.starting.delete(id));
	worker.starting.set(id, start);
	return start;
}

function resumeOpening(chat: ChatRecord | null | undefined) {
	const messages = chat?.messages ?? [];
	return messages.at(-1)?.role === "user" || needsContinuation(messages);
}

function openingStillOwed(chatId: string) {
	return !stores.chatStore.getChat(chatId)?.messages.some((message) => message.role === "user");
}

export async function openReview(groupKey: string | undefined, locale: Locale, preparedId?: string) {
	worker.locale = locale;
	const snapshot = reviewView();
	const entries = reconcile(snapshot);
	const groups = reviewGroupsForStart(snapshot);
	let entry = entries.find((candidate) => candidate.id === preparedId);
	if (preparedId && !entry) groupKey = undefined; // The previous batch expired. Use the current due group.
	if (groupKey === undefined) entry ??= entries.find((candidate) => !candidate.opened);
	const group = groupKey === undefined
		? groups.find((candidate) => candidate.due > 0 && candidate.picks.length > 0) ?? groups.find((candidate) => candidate.picks.length > 0)
		: groups.find((candidate) => candidate.key === groupKey && candidate.picks.length > 0);
	entry ??= entries.find((candidate) => candidate.groupKey === (groupKey ?? group?.key));
	if (!entry) {
		if (!group) return null;
		entry = createReview(entries, group, locale, true);
	} else if (!entry.opened) {
		entry.opened = true;
		saveSessions(entries);
		emit("chats-changed", {});
	}
	const pending = worker.starting.get(entry.id);
	const resume = !isTurnRunning(entry.id) && resumeOpening(stores.chatStore.getChat(entry.id));
	if (pending || (!isTurnRunning(entry.id) && (openingStillOwed(entry.id) || resume))) {
		const response = await (pending ?? startOpening(entry, handleChatRequest, resume));
		// Restore the original composer handoff when a model refuses before the opening was saved.
		if (!response.ok && openingStillOwed(entry.id)) return { id: entry.id, openingPrompt: entry.prompt };
	}
	return { id: entry.id };
}

export async function prepareReview(submit = handleChatRequest) {
	const snapshot = reviewView();
	const entries = reconcile(snapshot);
	const hidden = entries.find((entry) => !entry.opened);
	const group = snapshot.groups.find((candidate) => candidate.due > 0 && candidate.picks.length > 0
		&& (hidden ? candidate.key === hidden.groupKey : !entries.some((entry) => entry.groupKey === candidate.key)));
	if (!group || (hidden && (worker.starting.has(hidden.id) || isTurnRunning(hidden.id)))) return;
	const chat = hidden && stores.chatStore.getChat(hidden.id);
	const resume = resumeOpening(chat);
	if (chat?.messages.some((message) => message.role === "user") && !resume) return;
	const model = hidden ? chat?.settings?.model : sessionModelDefault("practice", group.language)?.model;
	if (!model || !connectionBackgroundAllowed(model.provider) || !providerKeyPresent(model.provider)) return;
	const locale = resolveLocale(stores.settingsStore.readSettings()?.appearance?.language ?? "auto",
		worker.locale ?? Intl.DateTimeFormat().resolvedOptions().locale);
	const entry = hidden ?? createReview(entries, group, locale, false);
	const start = startOpening(entry, submit, resume);
	if (!hidden) emit("chats-changed", {});
	await start;
}

export function scheduleReviewPreparation() {
	if (!worker.started || worker.timer) return;
	worker.timer = setTimeout(() => {
		worker.timer = undefined;
		void prepareReview().catch((error) => console.error("复习预备失败", error));
	}, 500).unref();
}

export function startReviewPreparation() {
	if (worker.started) return;
	worker.started = true;
	subscribe((event) => {
		if (event.type === "turn-settled" || event.type === "sources-changed" || event.type === "activity-changed"
			|| event.type === "subscriptions-changed" || event.type === "chats-changed") scheduleReviewPreparation();
	});
	scheduleReviewPreparation();
	setInterval(scheduleReviewPreparation, 30 * 60 * 1000).unref();
}
