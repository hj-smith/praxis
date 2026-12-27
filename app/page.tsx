import { Home } from "@/components/home";
import { readSettingsRecord } from "@/src/server";
import { isLocalSpeechHealthy } from "@/src/server/speech";
import { resolveSettings, slotsConfigured } from "@/src/core";

// Dynamic: the configured state is server-rendered into the page (the
// setup CTA's truth on the first frame), and every navigation re-reads
// the record (dynamic routes aren't cached client-side).
export const dynamic = "force-dynamic";

export default async function HomePage() {
	// The dock offers setup until the main conversation model is saved.
	const [record, localSpeech] = await Promise.all([
		Promise.resolve(readSettingsRecord()),
		isLocalSpeechHealthy(),
	]);
	// GRAPH RENDERING (owner, 2026-10-06): off = the home's main view is
	// the chains view. Resolved through the one core resolver (missing
	// section / absent key → factory default on); re-read per navigation.
	const rendering = resolveSettings(record ?? null).graph.rendering;
	return (
		<Home
			initialConfigured={slotsConfigured(record?.models)}
			initialModels={record?.models}
			initialSpeechEngine={localSpeech ? "local" : undefined}
			rendering={rendering}
		/>
	);
}
