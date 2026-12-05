import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n";
import { headers } from "next/headers";
import { mobilePluginSession } from "@/src/server";
import { MobilePagePluginHost, MobilePluginHost, MobilePluginWorkspace } from "@/components/mobile-plugin-host";

export default async function Page({ searchParams }: { searchParams: Promise<{ chat?: string; page?: string; plugin?: string; view?: string; settings?: string; block?: string; locale?: string }> }) {
	const request = await headers();
	if (request.get("x-praxis-plugin-host") !== "1") notFound();
	const { chat, page, plugin, view, settings, block, locale } = await searchParams;
	const localized = (content: ReactNode) => locale === "en" || locale === "zh-CN" ? <I18nProvider initialLocale={locale}>{content}</I18nProvider> : content;
	if (!chat && page) {
		if (!/^\/(?:today|chat|graph|read|words|progress|settings|library|studio|walk|plugins)(?:\/[\w.-]+)*$/.test(page)) notFound();
		return localized(<MobilePagePluginHost path={page} />);
	}
	if (!chat) return localized(<MobilePluginWorkspace pluginId={plugin} viewId={view} settings={settings === "1"} codeBlock={block === "1"} />);
	const session = await mobilePluginSession(chat);
	if (!session) notFound();
	return localized(<MobilePluginHost session={session} />);
}
