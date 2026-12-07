import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { mobilePluginSession } from "@/src/server";
import { MobilePagePluginHost, MobilePluginHost, MobilePluginWorkspace } from "@/components/mobile-plugin-host";

export default async function Page({ searchParams }: { searchParams: Promise<{ chat?: string; page?: string; plugin?: string; view?: string; settings?: string; block?: string; inline?: string }> }) {
	const request = await headers();
	if (request.get("x-praxis-plugin-host") !== "1") notFound();
	const { chat, page, plugin, view, settings, block, inline } = await searchParams;
	if (!chat && page) {
		if (!/^\/(?:today|chat|graph|read|words|progress|settings|library|studio|walk|plugins)(?:\/[\w.-]+)*$/.test(page)) notFound();
		return <MobilePagePluginHost path={page} />;
	}
	if (!chat) return <MobilePluginWorkspace pluginId={plugin} viewId={view} settings={settings === "1"} codeBlock={block === "1"} inline={inline === "1"} />;
	const session = await mobilePluginSession(chat);
	if (!session) notFound();
	return <MobilePluginHost session={session} />;
}
