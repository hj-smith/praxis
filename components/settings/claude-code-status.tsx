"use client";

import { useT, englishT, type T } from "@/lib/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { CLAUDE_CODE_MINIMUM_VERSION, type ClaudeCodeStatus, type UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function claudeCodeStatusLabel(status: Partial<ClaudeCodeStatus> | null, t: T = englishT): string {
	switch (status?.state) {
		case "not-found": return t("settings.notFound");
		case "meets-minimum": return status.version ? t("settings.versionMeets", { version: status.version }) : t("settings.versionUnchecked");
		case "update-required": return status.version ? t("settings.versionUpdate", { version: status.version }) : t("settings.versionUnchecked");
		default: return t("settings.versionUnchecked");
	}
}

async function responseBody<T>(response: Response): Promise<T> {
	if (response.ok) return response.json();
	const body = await response.json().catch(() => null) as { error?: string } | null;
	throw new Error(body?.error ?? `HTTP ${response.status}`);
}

export function ClaudeCodeInstallationStatus() {
	const t = useT();
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [status, setStatus] = useState<Partial<ClaudeCodeStatus> | null>(null);
	const [statusError, setStatusError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const request = useRef<AbortController | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			const body = await responseBody<{ settings?: UserSettings | null } | null>(response);
			if (!controller.signal.aborted) {
				setEnabled(body?.settings?.claudeCode?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch (cause) {
			if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t("settings.claudeLoadFailed"));
		}
	}, [t]);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((section) => { if (section === "claudeCode") void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/settings/claudeCode", { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }), signal: controller.signal });
			const body = await responseBody<{ settings?: UserSettings | null } | null>(response);
			if (!controller.signal.aborted) {
				setEnabled(body?.settings?.claudeCode?.enabled === true);
				notifySettingsSaved("claudeCode");
			}
		} catch (cause) {
			if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t("settings.claudeSaveFailed"));
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	const refresh = useCallback(async () => {
		if (!enabled) return;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setBusy(true);
		setStatusError(null);
		try {
			const response = await fetch("/api/claude-code", { cache: "no-store", signal: controller.signal });
			const value = await responseBody<Partial<ClaudeCodeStatus> | null>(response);
			if (!controller.signal.aborted) setStatus(value);
		} catch (cause) {
			if (!controller.signal.aborted) {
				setStatus(null);
				setStatusError(cause instanceof Error ? cause.message : String(cause));
			}
		} finally {
			if (!controller.signal.aborted) setBusy(false);
		}
	}, [enabled]);
	useEffect(() => {
		if (enabled) void refresh();
		else { request.current?.abort(); setStatus(null); setBusy(false); }
		return () => request.current?.abort();
	}, [enabled, refresh]);

	return <div className="space-y-2" data-testid="claude-code-installation">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Claude Code</span>
			<Toggle label="Claude Code" checked={enabled} disabled={!loaded || saving} onChange={(next) => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			{statusError && <p role="alert" className="text-xs text-error">{statusError}</p>}
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? t("settings.checking") : claudeCodeStatusLabel(status, t)}</span>
				<Button type="button" size="xs" variant="outline" className="cursor-pointer disabled:cursor-not-allowed" disabled={busy} onClick={() => void refresh()} data-testid="claude-code-check-again">{t("settings.checkAgain")}</Button>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground"><strong className="font-medium">{t("settings.claudeInstallHint")}</strong> {" "}{t("settings.claudeStartsHint")}</p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("settings.claudeChecksHint")}{status?.minimumVersion ?? CLAUDE_CODE_MINIMUM_VERSION}+. <a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">{t("settings.claudeSetup")}</a></p>
			<p className="text-xs leading-relaxed text-muted-foreground">{t("settings.verifyClaims")}</p>
		</>}
	</div>;
}
