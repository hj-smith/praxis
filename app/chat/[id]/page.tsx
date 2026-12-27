import { parseGraphJourney } from "@/lib/graph-journey";
import { notFound } from "next/navigation";
import { Chat } from "@/components/chat";
import { slotsConfigured } from "@/src/core";
import { sourceLessonContext } from "@/src/core/native-messages";
import { compactionInFlight, getChat, isTurnRunning, readSettingsRecord, sessionCost, turnFailure } from "@/src/server";
import { isLocalSpeechHealthy } from "@/src/server/speech";

export const dynamic = "force-dynamic";

export default async function ChatPage({
	params,
	searchParams,
}: {
	params: Promise<{ id: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const [{ id }, query, localSpeech] = await Promise.all([params, searchParams, isLocalSpeechHealthy()]);
	const chat = getChat(id);
	if (!chat) notFound();
	// The persistent setup CTA's seed (BYOK, owner 2026-09-22): slotsConfigured
	// over the settings record, server-read — the same gate home/new read. The
	// server's 503 stays the truth; this only decides whether the pill rides.
	const record = readSettingsRecord();
	return (
		<Chat
			key={chat.id}
			chatId={chat.id}
			title={chat.title}
			kind={chat.kind ?? "teach"}
			initialArchivedAt={chat.archivedAt}
			// Wave D: the record IS native agent history — the client view is
				// derived app-side (core/view.ts projectView; GET serves the same
				// native messages).
				initialMessages={chat.messages}
			initialError={turnFailure(chat.id)}
			initialConfigured={slotsConfigured(record?.models)}
			initialModels={record?.models}
			initialSessionSettings={chat.settings}
			initialTurns={chat.turns}
			initialPricing={sessionCost(chat)}
			initialSpeechEngine={localSpeech ? "local" : undefined}
			initialPrompt={typeof query.prompt === "string" ? query.prompt : undefined}
			graphJourney={parseGraphJourney(query)}
			lessonSourceId={sourceLessonContext(chat.messages)?.id}
			// A teacher turn that outlived its client: the remounted view must
			// attach (busy shimmer + poll), never resurrect the stale record.
			initiallyInFlight={isTurnRunning(chat.id)}
			initiallyCompacting={compactionInFlight(chat.id)}
		/>
	);
}
