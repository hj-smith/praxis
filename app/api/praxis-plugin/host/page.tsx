import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { projectView, phaseAt3Lh } from "@/src/core";
import { chatStore } from "@/src/store/chats";
import { MobilePluginHost } from "@/components/mobile-plugin-host";

export default async function Page({ searchParams }: { searchParams: Promise<{ chat?: string }> }) {
	const request = await headers();
	if (request.get("x-praxis-plugin-host") !== "1") notFound();
	const { chat } = await searchParams;
	const record = chat ? chatStore.getChat(chat) : null;
	if (!record) notFound();
	const kind = record.kind === "practice" ? "practice" : "teaching";
	return <MobilePluginHost session={{ sessionId: record.id, title: record.title ?? record.id, kind,
		messages: record.messages, transcript: projectView(record.messages), phase: kind === "practice" ? "practice" : phaseAt3Lh(record.messages) }} />;
}
