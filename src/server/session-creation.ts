import { chainsForSelection, formatChainLine } from "../core/chains.ts";
import { newGraphContextMessage } from "../core/native-messages.ts";
import { isLessonPacing, titleFromPrompt, type ChatSettings, type LessonPacing } from "../core/contracts.ts";
import type { LanguageContext } from "../core/contracts/language.ts";
import type { GraphContextPick } from "../core/native-messages.ts";
import { purposeDefault } from "./model-service-runtime.ts";
import { reviewView } from "./review.ts";
import { stores } from "./stores.ts";
import { graphSourceFigureLines } from "./graph-source.ts";

export interface SeededSessionOptions {
	pacing?: LessonPacing;
	budgetMinutes?: number;
}

export function sessionModelDefault(kind?: "practice" | "review" | "prober", language?: LanguageContext) {
	const purpose = language
		? "language"
		: kind === "practice"
			? "practice"
			: kind === "review"
				? "review"
				: kind === "prober"
					? "prober"
					: "teaching";
	const picked = purposeDefault(purpose);
	if (picked) {
		return { model: { provider: picked.provider, id: picked.id }, thinkingLevel: picked.thinkingLevel };
	}
	const models = stores.settingsStore.readSettings()?.models;
	if (kind === "review" || kind === "prober") return models?.cheap ?? models?.strong;
	return models?.strong;
}

/** Shared by the session composer and server-started reviews. */
export function createSeededSession(title: string, kind: "practice" | undefined, language: LanguageContext | undefined,
	picks: readonly GraphContextPick[], lessonSourceId?: string, options?: SeededSessionOptions) {
	const chat = stores.chatStore.createChat(titleFromPrompt(title || "Untitled session"), kind, language);
	const strong = sessionModelDefault(kind, language);
	const pacing = isLessonPacing(options?.pacing) ? options.pacing : undefined;
	const budgetMinutes = typeof options?.budgetMinutes === "number"
		&& Number.isFinite(options.budgetMinutes)
		&& options.budgetMinutes > 0
		? Math.round(options.budgetMinutes)
		: undefined;
	const settings: ChatSettings = {
		...(strong?.model ? { model: { provider: strong.model.provider, id: strong.model.id }, thinkingLevel: strong.thinkingLevel } : {}),
		...(pacing ? { pacing } : {}),
		...(budgetMinutes !== undefined ? { budgetMinutes } : {}),
	};
	if (Object.keys(settings).length > 0) {
		stores.chatStore.saveSettings(chat.id, settings);
		chat.settings = settings;
	}
	if (picks.length > 0) {
		const review = language === undefined ? undefined : new Map(reviewView().scheduled.map((item) => [item.id, item]));
		const seededPicks = picks.map((pick) => {
			const lastChannel = review?.get(pick.id)?.lastChannel;
			return lastChannel === undefined ? pick : { ...pick, lastChannel };
		});
		const byId = new Map(stores.graphStore.readNodes().map((node) => [node.id, node]));
		const pickedNodes = picks.map((pick) => byId.get(pick.id)).filter((node) => node !== undefined);
		const nodes = Object.fromEntries(byId);
		const chainLines = chainsForSelection(pickedNodes, stores.graphStore.readChains()).map((chain) => formatChainLine(chain, nodes));
		const context = newGraphContextMessage(seededPicks, chainLines);
		const figureLines = kind === "practice" ? [] : graphSourceFigureLines(pickedNodes, lessonSourceId);
		if (figureLines.length) context.content += "\n\n同章节资料原图（供 show_source_figure 使用）\n" + figureLines.join("\n");
		if (lessonSourceId) context.details = { ...(context.details as object), lessonSourceId };
		stores.chatStore.saveMessages(chat.id, [context]);
	}
	return chat;
}
