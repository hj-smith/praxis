import { activeProblemOf, pendingPluginQuestionOf, phaseAt3Lh, projectView } from "../core/index.ts";
import { stores } from "./stores.ts";
import { compactionInFlight } from "./compaction.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { pluginQuestionAvailabilityOf, reconcilePluginQuestionCompatibility } from "./plugin-questions.ts";
import { pluginProblemAvailabilityOf } from "./plugin-problems.ts";
import { getPluginHost } from "./plugins.ts";

export async function mobilePluginSession(chatId: string) {
	await reconcilePluginQuestionCompatibility(stores.chatStore, chatId);
	let record = stores.chatStore.getChat(chatId);
	if (!record) return null;
	const host = pendingPluginQuestionOf(record.messages) || activeProblemOf(record.messages)?.pluginProblem ? await getPluginHost() : undefined;
	record = stores.chatStore.getChat(chatId);
	if (!record) return null;
	const kind = record.kind === "practice" ? "practice" as const : "teaching" as const;
	return {
		sessionId: record.id,
		title: record.title ?? record.id,
		kind,
		messages: record.messages,
		transcript: projectView(record.messages),
		phase: kind === "practice" ? "practice" as const : phaseAt3Lh(record.messages),
		busy: isTurnRunning(record.id) || compactionInFlight(record.id),
		question: pluginQuestionAvailabilityOf(record, host?.resolveQuestionType),
		problem: pluginProblemAvailabilityOf(record, host?.resolveProblemType),
	};
}
export type MobilePluginSession = NonNullable<Awaited<ReturnType<typeof mobilePluginSession>>>;
