/**
 * Automatic session names that follow progress (owner, 2026-11-11).
 *
 * A session's title is `topic · progress`. The topic is a short name the
 * cheap model gives the session after a turn, renamed again every few learner
 * inputs so it follows where the lesson went; the progress part is derived
 * from the record (probe, plan step k/N, problem n/N) and costs nothing.
 * A hand rename (titleSource "user") stops all of it for that session.
 */
import "./keys.ts";
import { Agent } from "@earendil-works/pi-agent-core";
import { subscribe } from "../core/events.ts";
import { derivePlanStatusesLh } from "../core/contracts/plan.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import type { ChatRecord } from "../core/contracts/chat.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { APP_IDENTITY, piEngineForSpec } from "../agent/models.ts";
import { stores } from "./stores.ts";

/** Rename the topic after this many new learner inputs. */
const RENAME_EVERY = 6;
const LEARNER_MARKERS = new Set(["practice-thinking", "practice-next", "problem-dismissed"]);
const REVIEW_OPENING = /^(间隔复习|Spaced review)/;

function learnerInputs(messages: readonly LhMessage[]): number {
	let n = 0;
	for (const m of messages) {
		const role = (m as { role?: string }).role;
		if (role === "user") n++;
		else if (role === "custom" && LEARNER_MARKERS.has((m as { customType?: string }).customType ?? "")) n++;
		else if (role === "toolResult" && (m as { details?: { answeredAt?: unknown } }).details?.answeredAt !== undefined) n++;
	}
	return n;
}

function firstUserText(messages: readonly LhMessage[]): string {
	const first = messages.find((m) => (m as { role?: string }).role === "user") as { content?: unknown } | undefined;
	const content = first?.content;
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((b) => (b as { text?: string }).text ?? "").join(" ") : "";
}

export const isReview = (record: ChatRecord) => record.kind === "practice" && REVIEW_OPENING.test(firstUserText(record.messages));

/** The progress half of the title — derived from the record, never stored. */
export function sessionProgress(record: ChatRecord): string {
	const messages = record.messages;
	if (record.kind === "practice") {
		const posed = messages.filter((m) => (m as { role?: string }).role === "toolResult"
			&& (m as { toolName?: string }).toolName === "problem" && !(m as { isError?: boolean }).isError).length;
		if (isReview(record)) {
			const marker = messages.find((m) => (m as { customType?: string }).customType === "graph-context") as { details?: { propositions?: unknown[] } } | undefined;
			const total = marker?.details?.propositions?.length ?? 0;
			return total > 0 ? `第 ${Math.min(Math.max(posed, 1), total)}/${total} 题` : posed > 0 ? `第 ${posed} 题` : "";
		}
		return posed > 0 ? `第 ${posed} 题` : "";
	}
	const phase = phaseAt3Lh(messages);
	if (phase === "probe") return messages.length > 1 ? "摸底" : "";
	if (phase === "plan") return "定计划";
	if (!record.tree || record.tree.nodes.length === 0) return "";
	const { current, visited } = derivePlanStatusesLh(record.tree, messages);
	const step = visited.size + (current ? 1 : 0);
	return step > 0 ? `第 ${step}/${record.tree.nodes.length} 步` : "";
}

function recentTeacherText(messages: readonly LhMessage[], budget = 1500): string {
	const parts: string[] = [];
	for (let i = messages.length - 1; i >= 0 && parts.join("").length < budget; i--) {
		const m = messages[i] as { role?: string; content?: unknown };
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content as { type: string; text?: string; name?: string; arguments?: { message?: string; question?: string } }[]) {
			if (block.type === "text" && block.text) parts.unshift(block.text);
			else if (block.type === "toolCall" && block.name === "send_to_user" && block.arguments?.message) parts.unshift(block.arguments.message);
			else if (block.type === "toolCall" && block.arguments?.question) parts.unshift(block.arguments.question);
		}
	}
	return parts.join("\n").slice(-budget);
}

/** Ask the cheap model for a short topic name. */
async function nameTopic(record: ChatRecord, previous?: string): Promise<string> {
	const settings = stores.settingsStore.readSettings();
	const spec = resolveSlot(settings?.models?.cheap) ?? resolveSlot(settings?.models?.strong);
	if (!spec) throw new Error("no model configured for session naming");
	const engine = piEngineForSpec(spec, false, undefined, () => settings?.models?.cheap?.cacheRetention);
	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: {
			systemPrompt: [
				"你给一节学习会话起标题。只输出标题本身，一行。",
				"要求：简体中文名词短语，不超过 14 个字；说清这节具体在学什么（概念、问题或场景），不要“学习”“课程”“探讨”这类空词，不要引号和句末标点。",
				"语言学习会话写成场景，比如“成都小馆点菜”。",
				previous ? "如果现在的名字仍然贴切，就原样输出它；内容明显转到别的主题时才换。" : "",
			].filter(Boolean).join("\n"),
			model: engine.model,
			thinkingLevel: engine.level,
			tools: [],
			messages: [],
		},
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});
	const plan = record.tree?.nodes.map((n) => n.title).join("；");
	const opening = firstUserText(record.messages);
	const content = [
		// A session can hold only its map context; the creation title is the learner's own words then.
		opening ? `学习者开头说：${opening.slice(0, 400)}` : `学习者开课时写的：${record.title.replace(/^Practice:\s*/i, "")}`,
		plan ? `学习计划：${plan.slice(0, 400)}` : "",
		`老师最近的内容：\n${recentTeacherText(record.messages)}`,
		previous ? `现在的名字：${previous}` : "",
	].filter(Boolean).join("\n\n");
	await Promise.race([
		agent.prompt({ role: "user", timestamp: Date.now(), content }),
		new Promise<never>((_, reject) => setTimeout(() => { agent.abort(); reject(new Error("session naming timed out")); }, 30_000)),
	]);
	const last = agent.state.messages.findLast((m) => m.role === "assistant");
	const raw = last && Array.isArray(last.content)
		? last.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("").trim()
		: "";
	const topic = raw.split("\n")[0]!.replace(/^["“”'‘’「」《》【】\s]+|["“”'‘’「」《》【】。．.！!？?\s]+$/g, "").slice(0, 24);
	if (!topic) throw new Error("empty session name");
	return topic;
}

async function refresh(chatId: string): Promise<void> {
	const record = stores.chatStore.getChat(chatId);
	if (!record || record.titleSource === "user" || record.messages.length === 0) return;
	const inputs = learnerInputs(record.messages);
	let auto = record.autoTitle;
	if (isReview(record)) auto = { topic: "间隔复习", inputs };
	else if (!auto || inputs - auto.inputs >= RENAME_EVERY) auto = { topic: await nameTopic(record, auto?.topic), inputs };
	const progress = sessionProgress(record);
	stores.chatStore.saveAutoTitle(chatId, progress ? `${auto.topic} · ${progress}` : auto.topic, auto);
}

// One naming at a time, each session at most once in the queue.
const queue = new Set<string>();
let draining = false;

export function requestSessionTitle(chatId: string): void {
	queue.add(chatId);
	if (draining) return;
	draining = true;
	void (async () => {
		while (queue.size > 0) {
			const [next] = queue;
			queue.delete(next!);
			await refresh(next!).catch((error: unknown) => console.warn(`[session-title ${next}] ${(error as Error).message}`));
		}
		draining = false;
	})();
}

/** Older sessions (made before automatic naming) get their name on the next list read. */
export function backfillSessionTitles(chats: readonly { id: string; titleSource?: string; autoTitle?: unknown; messageCount?: number }[]): void {
	for (const chat of chats) if (!chat.titleSource && !chat.autoTitle && (chat.messageCount ?? 1) > 0) requestSessionTitle(chat.id);
}

// Every settled turn refreshes its session's name. Registered once per
// process (Next loads this module per route entry); tests drive refresh
// through the exports instead of the bus.
const flag = globalThis as typeof globalThis & { __lhSessionTitles?: true };
if (!flag.__lhSessionTitles && process.env.NODE_ENV !== "test") {
	flag.__lhSessionTitles = true;
	subscribe((event) => { if (event.type === "turn-settled" && event.chatId) requestSessionTitle(event.chatId); });
}
