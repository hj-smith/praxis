import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { projectView, phaseAt3Lh } from "@/src/core";
import { chatStore } from "@/src/store/chats";
import { MobilePluginHost, MobilePluginWorkspace } from "@/components/mobile-plugin-host";

export default async function Page({ searchParams }: { searchParams: Promise<{ chat?: string; plugin?: string; view?: string; settings?: string; block?: string }> }) {
	const request = await headers();
	if (request.get("x-praxis-plugin-host") !== "1") notFound();
	const { chat, plugin, view, settings, block } = await searchParams;
	if (!chat) return <MobilePluginWorkspace pluginId={plugin} viewId={view} settings={settings === "1"} codeBlock={block === "1"} />;
	const record = chatStore.getChat(chat);
	if (!record) notFound();
	const kind = record.kind === "practice" ? "practice" : "teaching";
	return <MobilePluginHost session={{ sessionId: record.id, title: record.title ?? record.id, kind,
		messages: record.messages, transcript: projectView(record.messages), phase: kind === "practice" ? "practice" : phaseAt3Lh(record.messages) }} />;
}
