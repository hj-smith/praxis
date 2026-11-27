import { MobileViewport } from "@/components/mobile-viewport";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { Barlow, Barlow_Condensed, JetBrains_Mono, Noto_Sans_SC, Source_Sans_3 } from "next/font/google";
import "katex/dist/katex.min.css";
import "./globals.css";
import { AppShell, SidebarProvider } from "@/components/sidebar";
import { ActivityProvider } from "@/components/activity-dock";
import { ServerEventsProvider } from "@/components/server-events";
import { AppearanceProvider } from "@/components/settings/appearance";
import UpdateBanner from "@/components/update-banner";
import { I18nProvider, resolveLocale } from "@/lib/i18n";
import { readSettingsRecord } from "@/src/server";

// Course-map typography is self-hosted by Next; mono is reserved for code.
const ui = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains" });
const prose = Source_Sans_3({ subsets: ["latin"], variable: "--font-sans3" });
const body = Barlow({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-barlow" });
const labels = Barlow_Condensed({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-barlow-condensed" });
const cjk = Noto_Sans_SC({ weight: ["400", "500", "600", "700"], variable: "--font-noto-sc", preload: false });

export const metadata: Metadata = {
	title: "Praxis",
	icons: { apple: "/icons/apple-touch-icon.png" },
	description: "A teacher agent with a memory — sessions, quizzes, and a knowledge graph of what you know.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
	const appearance = readSettingsRecord()?.appearance;
	const language = appearance?.language ?? "auto";
	const theme = appearance?.mode ?? "system";
	const acceptLanguage = (await headers()).get("accept-language") ?? "en";
	const locale = resolveLocale(language, acceptLanguage.split(",")[0]!.split(";")[0]!.trim());
	return (
		<html lang={locale} suppressHydrationWarning className={`${theme === "dark" ? "dark" : ""} ${ui.variable} ${prose.variable} ${body.variable} ${labels.variable} ${cjk.variable}`}>
			<head>
				{/* "system" theme: pick the class before first paint, so there is no flash. */}
				{theme === "system" && (
					<script dangerouslySetInnerHTML={{ __html: 'try{if(matchMedia("(prefers-color-scheme: dark)").matches)document.documentElement.classList.add("dark")}catch(e){}' }} />
				)}
			</head>
			<body className="min-h-dvh antialiased">
			<MobileViewport /><I18nProvider initialLocale={locale}>
			{/* The notification channel rides OUTSIDE everything: sidebar, dock,
				 and pages all subscribe as the polls retire (push S3, 2026-10-02). */}
			<ServerEventsProvider>
				<AppearanceProvider initialAppearance={appearance}>
					<SidebarProvider>
						<ActivityProvider>
							<AppShell>{children}</AppShell>
						</ActivityProvider>
					</SidebarProvider>
				</AppearanceProvider>
			</ServerEventsProvider>
			{/* Auto-update banner (Wave C): fixed card, Electron-only pushes. */}
			<UpdateBanner />
			</I18nProvider>
		</body>
		</html>
	);
}
