import { NewSession } from "@/components/new-session";
import { readSettingsRecord } from "@/src/server";
import { isLocalSpeechHealthy } from "@/src/server/speech";
import { slotsConfigured } from "@/src/core";

export const dynamic = "force-dynamic";

/**
 * The draft view behind "+ New session" (owner, 2026-09-13): NO session is
 * created until the first message is sent — the view is a sessionless empty
 * chat; on send it creates the chat (title = that message) and redirects to
 * the real page, whose initialPrompt path delivers the message as turn 1.
 * Static segment beats the dynamic [id] route — "new" is never a chat id.
 *
 * The draft's model control binds the STRONG SLOT (the new-session
 * default); the session the first send creates is stamped from it
 * server-side (per-session models, owner 2026-09-28).
 */
export default async function NewSessionPage({
	searchParams,
}: {
	searchParams: Promise<{ mode?: string; language?: string }>;
}) {
	const [{ mode, language }, localSpeech] = await Promise.all([searchParams, isLocalSpeechHealthy()]);
	const languageMode = language === "1";
	const record = readSettingsRecord();
	return (
		<div
			data-language-session={languageMode ? "true" : undefined}
			className="contents [&[data-language-session=true]_[data-testid=recent-imported-sources]]:hidden [&:has([data-language-picker-open=true])_[data-testid=recent-imported-sources]]:hidden"
		>
			<NewSession
				initialConfigured={slotsConfigured(record?.models)}
				initialModels={record?.models}
				initialSpeechEngine={localSpeech ? "local" : undefined}
				mode={mode === "practice" ? "practice" : "teach"}
			/>
		</div>
	);
}
