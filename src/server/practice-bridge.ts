import type { ChatStore, GraphStore, SettingsStore } from "../core/ports.ts";
import type { ChatRecord, GraphNode } from "../core/contracts.ts";
import { coverageOf } from "../core/coverage.ts";
import { getGraph } from "../core/graph.ts";
import { chainsForSelection, formatChainLine } from "../core/chains.ts";
import { newGraphContextMessage, newPracticeContextMessage } from "../core/native-messages.ts";
import { createT, type Locale } from "../../lib/i18n/translate.ts";
import { ModelsNotConfiguredError, ProviderKeyMissingError } from "../core/settings.ts";
import { storeFileErrorResponse } from "../store/read-file.ts";

export interface PracticeBridgeResult {
	id: string;
	openingPrompt: string;
	fallback?: boolean;
}

export interface PracticeBridgeDeps {
	chatStore: Pick<ChatStore, "getChat" | "createChat" | "saveSettings" | "saveMessages" | "deleteChat">;
	graphStore: Pick<GraphStore, "readNodes" | "readChains" | "readCoverage">;
	settingsStore: Pick<SettingsStore, "readSettings">;
	runExtraction: (chatId: string) => Promise<unknown>;
	extractionRunning?: (chatId: string) => boolean;
	wait?: () => Promise<void>;
	now?: () => number;
}

export class PracticeBridgeError extends Error {
	constructor(public readonly status: 400 | 404 | 503, message: string) {
		super(message);
		this.name = "PracticeBridgeError";
	}
}

function lessonPropositions(record: ChatRecord, nodes: GraphNode[]): GraphNode[] {
	const positions = new Map(record.messages.filter((m) => m.role === "assistant").map((m, i) => [m.id, i]));
	return nodes.map((node) => ({
		node,
		position: Math.min(...node.provenance.flatMap((p) => p.chatId === record.id && positions.has(p.messageId) ? [positions.get(p.messageId)!] : [])),
	})).filter((entry) => Number.isFinite(entry.position))
		.sort((a, b) => a.position - b.position)
		.slice(0, 12).map((entry) => entry.node);
}

function hasCjk(text: string): boolean {
	return /[\u3400-\u9fff]/.test(text);
}

function openingPrompt(record: ChatRecord, fallback: boolean, locale: Locale = "en"): string {
	const topics = record.tree?.nodes.map((node) => node.title).filter(Boolean) ?? [];
	const useZh = locale === "zh-CN" && record.language === undefined && hasCjk(record.title || topics.join(""));
	if (useZh) {
		return [
			`开始练习本课内容：${record.title || "未命名课程"}。`,
			...(fallback && topics.length > 0 ? [`本课要点：${topics.join("；")}。`] : []),
			fallback
				? "当前尚无已提取的命题，请以以上课程要点作为练习范围。"
				: "请按教学顺序以所附本课命题与推理链作为练习范围。",
			"请全程使用中文进行内部思考（thinking）与出题：先从一道完整展示并解释每一步动作与理由的例题（problem mode: worked）开始，随后过渡到部分步骤留空的补全题（completion），最后进入独立练习。现在直接给出第一道例题。",
		].join("\n\n");
	}
	return [
		`Practice this lesson: ${record.title || "Untitled lesson"}.`,
		...(fallback && topics.length > 0 ? [`Lesson topics: ${topics.join("; ")}.`] : []),
		fallback ? "Use these lesson topics as the scope; no extracted propositions are available." : "Use the attached lesson propositions in their teaching order as the scope.",
		"Begin with a worked example (problem mode worked) that shows and explains each step, then offer a completion problem with some steps hidden before moving to independent practice. Start the worked example now.",
	].join("\n\n");
}

export function createPracticeBridge(deps: PracticeBridgeDeps) {
	const pending = new Map<string, Promise<PracticeBridgeResult>>();
	const now = deps.now ?? Date.now;
	const wait = deps.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

	async function create(chatId: string, locale: Locale): Promise<PracticeBridgeResult> {
		if (!/^[A-Za-z0-9_-]+$/.test(chatId)) throw new PracticeBridgeError(400, "Invalid lesson ID. Open a lesson and try again.");
		const record = deps.chatStore.getChat(chatId);
		if (!record) throw new PracticeBridgeError(404, "This lesson no longer exists. Open another lesson and try again.");
		if (record.kind === "practice") throw new PracticeBridgeError(400, "Open a teaching lesson to practice its content.");
		const initialCoverage = coverageOf(record.messages, deps.graphStore.readCoverage(), chatId);
		let fallback = false;
		if (initialCoverage.uncoveredCount > 0) {
			const deadline = now() + 120_000;
			while (deps.extractionRunning?.(chatId)) {
				if (now() >= deadline) throw new PracticeBridgeError(503, "Lesson extraction is still running");
				await wait();
			}
			if (coverageOf(record.messages, deps.graphStore.readCoverage(), chatId).uncoveredCount > 0) await deps.runExtraction(chatId);
			fallback = coverageOf(record.messages, deps.graphStore.readCoverage(), chatId).uncoveredCount > 0;
		}
		const latest = deps.chatStore.getChat(chatId);
		if (!latest) throw new PracticeBridgeError(404, "This lesson no longer exists. Open another lesson and try again.");
		const graph = getGraph(deps.graphStore);
		const picks = fallback ? [] : lessonPropositions(record, graph.nodes);
		fallback ||= picks.length === 0;
		const prompt = openingPrompt(latest, fallback, locale);
		const strong = deps.settingsStore.readSettings()?.models?.strong;
		const chat = deps.chatStore.createChat(latest.title, "practice", latest.language);
		try {
			if (strong?.model) deps.chatStore.saveSettings(chat.id, {
				model: { provider: strong.model.provider, id: strong.model.id },
				thinkingLevel: strong.thinkingLevel,
			});
			const messages = [newPracticeContextMessage(prompt)];
			if (picks.length > 0) {
				const byId = Object.fromEntries(graph.nodes.map((node) => [node.id, node]));
				const chainLines = chainsForSelection(picks, graph.chains).map((chain) => formatChainLine(chain, byId));
				messages.unshift(newGraphContextMessage(picks.map(({ id, name, statement }) => ({ id, name, statement })), chainLines));
			}
			deps.chatStore.saveMessages(chat.id, messages);
		} catch (error) {
			deps.chatStore.deleteChat(chat.id);
			throw error;
		}
		return { id: chat.id, openingPrompt: createT(locale)("main.nextProblem"), ...(fallback ? { fallback: true } : {}) };
	}

	return {
		start(chatId: string, locale: Locale = "en"): Promise<PracticeBridgeResult> {
			const key = `${chatId}:${locale}`;
			const active = pending.get(key);
			if (active) return active;
			const result = create(chatId, locale).finally(() => { pending.delete(key); });
			pending.set(key, result);
			return result;
		},
	};
}

let bridge: ReturnType<typeof createPracticeBridge> | undefined;
export async function startPracticeBridge(chatId: string, locale: Locale = "en"): Promise<PracticeBridgeResult> {
	if (!bridge) {
		const [{ stores }, { extraction }, { extractionStatuses }] = await Promise.all([
			import("./stores.ts"), import("./chat-handler.ts"), import("../agent/subagents/extraction.ts"),
		]);
		bridge ??= createPracticeBridge({ ...stores, runExtraction: (id) => extraction.runExtraction(id), extractionRunning: (id) => extractionStatuses().some((run) => run.kind === "chat" && run.chatId === id) });
	}
	return bridge.start(chatId, locale);
}

export async function practiceBridgeResponse(
	chatId: string,
	start: (id: string, locale: Locale) => Promise<PracticeBridgeResult> = startPracticeBridge,
	locale: Locale = "en",
): Promise<Response> {
	try {
		return Response.json(await start(chatId, locale));
	} catch (error) {
		if (error instanceof PracticeBridgeError) return Response.json({ error: error.message }, { status: error.status });
		if (error instanceof ModelsNotConfiguredError || error instanceof ProviderKeyMissingError) {
			return Response.json({ error: error.message }, { status: 503 });
		}
		console.error(`[practice bridge ${chatId}] could not create practice:`, error instanceof Error ? error.name : typeof error);
		return storeFileErrorResponse(error) ?? Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}
