import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MobileViewport } from "@/components/mobile-viewport";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { Barlow, Barlow_Condensed, JetBrains_Mono, Source_Sans_3 } from "next/font/google";
import { connection } from "next/server";
import "katex/dist/katex.min.css";
import "./globals.css";
import { AppShell, SidebarProvider } from "@/components/sidebar";
import { ActivityProvider } from "@/components/activity-dock";
import { ServerEventsProvider } from "@/components/server-events";
import { AppearanceProvider } from "@/components/settings/appearance";
import { PersonalGoalGlobalReminder } from "@/components/companion/personal-goals-card";
import { TonightBedtimeGlobalReminder } from "@/components/companion/tonight-focus-card";
import UpdateBanner from "@/components/update-banner";
import { I18nProvider, resolveLocale } from "@/lib/i18n";
import { PluginsProvider } from "@/components/plugins";
import { readThemeBoot } from "@/src/server";

// Course-map typography is self-hosted by Next; mono is reserved for code.
const ui = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains" });
const prose = Source_Sans_3({ subsets: ["latin"], variable: "--font-sans3" });
const body = Barlow({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-barlow" });
const labels = Barlow_Condensed({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-barlow-condensed" });

export const metadata: Metadata = {
	title: "Praxis",
	icons: { icon: "/icons/icon-192.png", apple: "/icons/apple-touch-icon.png" },
	description: "A teacher agent with a memory — sessions, quizzes, and a knowledge graph of what you know.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover" };

const cachedBuildId = (() => {
	try {
		const idPath = join(process.cwd(), ".next", "BUILD_ID");
		if (existsSync(idPath)) {
			const id = readFileSync(idPath, "utf8").trim();
			if (id) return id;
		}
	} catch {
		// Fall through to package version below.
	}
	try {
		const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version?: string };
		if (pkg.version) return pkg.version;
	} catch {
		// Ignore unreadable package.json.
	}
	return "dev";
})();

export default async function RootLayout({ children }: { children: React.ReactNode }) {
	// The theme is server-rendered — its class AND its color variables —
	// so no first frame ever shows the wrong theme. connection(): the
	// record and the theme files are per-machine disk state — without it a
	// prerendered route (settings) would bake the BUILD machine's record.
	await connection();
	const requestHeaders = await headers();
	const acceptLanguage = requestHeaders.get("accept-language") ?? "en";
	const pluginHost = requestHeaders.get("x-praxis-plugin-host") === "1";
	const pluginLocale = pluginHost ? requestHeaders.get("x-praxis-plugin-locale") : null;
	const pluginTheme = pluginHost ? requestHeaders.get("x-praxis-plugin-theme") : null;
	const { appearance, theme, vars } = readThemeBoot(pluginTheme === "dark" || pluginTheme === "light" ? pluginTheme : undefined);
	const locale = pluginLocale === "en" || pluginLocale === "zh-CN"
		? pluginLocale
		: resolveLocale(appearance?.language ?? "auto", acceptLanguage.split(",")[0]!.split(";")[0]!.trim());
	return (
		<html
			lang={locale}
			className={`${theme.mode} ${ui.variable} ${prose.variable} ${body.variable} ${labels.variable}`}
			style={vars as React.CSSProperties}
			suppressHydrationWarning
		>
			<head>
				<meta name="build" content={cachedBuildId} />
				{!pluginHost && <script src="/auto-refresh.js" defer />}
			</head>
			<body className="min-h-dvh antialiased">
			<MobileViewport /><I18nProvider initialLocale={locale}>
			{pluginHost ? children : <>
			{/* The notification channel rides OUTSIDE everything: sidebar, dock,
				 and pages all subscribe as the polls retire (push S3, 2026-10-02). */}
			<ServerEventsProvider>
				<PluginsProvider>
					<AppearanceProvider initialAppearance={appearance} initialTheme={theme}>
						<SidebarProvider>
							<ActivityProvider>
								<AppShell>{children}</AppShell>
							</ActivityProvider>
						</SidebarProvider>
					</AppearanceProvider>
				</PluginsProvider>
			</ServerEventsProvider>
			{/* Auto-update banner (Wave C): fixed card, Electron-only pushes. */}
			<UpdateBanner />
			{/* Proactive daily-goal & tonight bedtime reminders across every learning page. */}
			<PersonalGoalGlobalReminder />
			<TonightBedtimeGlobalReminder />
			</>}
			</I18nProvider>
		</body>
		</html>
	);
}
