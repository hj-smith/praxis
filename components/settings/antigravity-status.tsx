"use client";

import { useCallback, useEffect, useState } from "react";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import type { AntigravityStatus, UserSettings } from "@/src/core";
import { Toggle } from "./controls";

export function AntigravityInstallationStatus() {
	const t = useT();
	const [enabled, setEnabled] = useState<boolean | null>(null);
	const [status, setStatus] = useState<AntigravityStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState(false);

	const read = useCallback(async (signal?: AbortSignal) => {
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal });
			if (!response.ok) throw new Error();
			const body = await response.json() as { settings?: UserSettings | null };
			if (!signal?.aborted) setEnabled(body.settings?.antigravity?.enabled === true);
		} catch {
			if (!signal?.aborted) setError(true);
		}
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		void read(controller.signal);
		return () => controller.abort();
	}, [read]);
	useSettingsSaved((section) => { if (section === "antigravity") void read(); });

	const refresh = useCallback(async (signal?: AbortSignal) => {
		setBusy(true);
		try {
			const response = await fetch("/api/antigravity", { cache: "no-store", signal });
			if (!response.ok) throw new Error();
			const body = await response.json() as AntigravityStatus;
			if (!signal?.aborted) setStatus(body);
		} catch {
			if (!signal?.aborted) setStatus({ state: "check-failed" });
		} finally {
			if (!signal?.aborted) setBusy(false);
		}
	}, []);
	useEffect(() => {
		if (!enabled) return;
		const controller = new AbortController();
		void refresh(controller.signal);
		return () => controller.abort();
	}, [enabled, refresh]);

	const save = async (next: boolean) => {
		setSaving(true);
		setError(false);
		try {
			const response = await fetch("/api/settings/antigravity", {
				method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: next }),
			});
			if (!response.ok) throw new Error();
			setStatus(null);
			setEnabled(next);
			notifySettingsSaved("antigravity");
		} catch { setError(true); }
		finally { setSaving(false); }
	};
	const label = status?.state === "ready" ? t("settings.agyReady")
		: status?.state === "not-found" ? t("settings.notFound")
			: status?.state === "not-signed-in" ? t("settings.agySignIn") : t("settings.agyCheckFailed");

	return <div className="space-y-2" data-testid="antigravity-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Antigravity</span>
			<Toggle label="Antigravity" checked={enabled === true} disabled={enabled === null || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{t("settings.agySettingsError")}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy || !status ? t("settings.checking") : label}</span>
				<Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void refresh()}>{t("settings.checkAgain")}</Button>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">
				{status?.state === "not-found"
					? <a className="underline underline-offset-2" href="https://antigravity.google/docs/getting-started/?tab=cli" target="_blank" rel="noreferrer">{t("settings.agyInstall")}</a>
					: status?.state === "not-signed-in" ? t("settings.agyLogin") : t("settings.agyHint")}
			</p>
		</>}
	</div>;
}
