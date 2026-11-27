"use client";

import { useT, englishT, type T } from "@/lib/i18n";

import type { CacheRetention } from "@earendil-works/pi-ai";

function cacheOptions(t: T) { return [
	{ value: undefined, compact: t("settings.cacheCompactDefault"), label: t("settings.piDefault"), description: t("settings.piDefaultHint") },
	{ value: "none", compact: t("settings.cacheCompactNone"), label: t("settings.noCache"), description: t("settings.noCacheHint") },
	{ value: "short", compact: t("settings.cacheCompactShort"), label: t("settings.shortCache"), description: t("settings.shortCacheHint") },
	{ value: "long", compact: t("settings.cacheCompactLong"), label: t("settings.longCache"), description: t("settings.longCacheHint") },
] as const; }

export function cacheRetentionLabel(value: CacheRetention | undefined, t: T = englishT): string {
	return t("settings.cacheLabel", { value: cacheOptions(t).find((option) => option.value === value)!.compact });
}

export function CacheRetentionMenu({ value, onPick }: {
	value: CacheRetention | undefined;
	onPick: (value: CacheRetention | undefined) => void;
}) {
	const t = useT();
	return <>
		<div className="border-b border-border px-2 pb-2">
			<p className="text-card-foreground">{t("settings.cacheRetention")}</p>
			<p className="mt-1 text-muted-foreground">{t("settings.cacheRetentionHint")}</p>
		</div>
		{cacheOptions(t).map((option) => <button
			key={option.value ?? "default"}
			type="button"
			data-testid={`cache-retention-option-${option.value ?? "default"}`}
			aria-pressed={value === option.value}
			onClick={() => onPick(option.value)}
			className={`rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted ${value === option.value ? "bg-muted/60" : ""}`}
		>
			<span className="flex justify-between gap-2 text-card-foreground"><span>{option.label}</span>{value === option.value && <span aria-hidden>✓</span>}</span>
			<span className="mt-1 block text-muted-foreground">{option.description}</span>
		</button>)}
	</>;
}
