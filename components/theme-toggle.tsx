"use client";

/**
 * One-click theme switch for the sidebar footer: system → light → dark.
 * The Appearance settings row is the same value; this is the reachable one.
 * The section write is replace-whole, so the current delta is read first.
 */

import { useState } from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import type { AppearanceSettings } from "@/src/core";
import { useAppearance } from "@/components/settings/appearance";
import { Hint } from "@/components/ui/hint";
import { useT } from "@/lib/i18n";

type Mode = "system" | "light" | "dark";
const NEXT: Record<Mode, Mode> = { system: "light", light: "dark", dark: "system" };

export function ThemeToggle() {
	const t = useT();
	const { appearance, onAppearanceChange } = useAppearance();
	const [busy, setBusy] = useState(false);
	const mode = appearance.mode as Mode;
	const names: Record<Mode, string> = { system: t("settings.automatic"), light: t("common.lightMode"), dark: t("settings.dark") };
	const Icon = mode === "system" ? MonitorIcon : mode === "light" ? SunIcon : MoonIcon;

	const cycle = async () => {
		if (busy) return;
		setBusy(true);
		try {
			const current = (await fetch("/api/settings", { cache: "no-store" }).then((r) => r.json())) as { settings?: { appearance?: AppearanceSettings } };
			const next: AppearanceSettings = { ...(current.settings?.appearance ?? {}), theme: undefined, mode: NEXT[mode] };
			onAppearanceChange(next); // instant; the write below persists it
			await fetch("/api/settings/appearance", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
		} catch {
			/* the visual switch already happened; a failed save only loses persistence */
		} finally {
			setBusy(false);
		}
	};

	return (
		<Hint label={`${t("settings.mode")}: ${names[mode]}`} side="top">
			<button
				type="button"
				data-testid="theme-toggle"
				aria-label={`${t("settings.mode")}: ${names[mode]}`}
				onClick={() => void cycle()}
				className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<Icon className="size-3.5" />
				<span>{names[mode]}</span>
			</button>
		</Hint>
	);
}
