"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { normalizeBaseUrl } from "@/src/core";

interface CustomStatus {
	baseUrl: string;
	authMode: "keyless" | "apiKey";
	keyPresent: boolean;
	keySource: "env" | "file" | "none";
	keyReuseRequired: boolean;
	manualModels: string[];
}

async function readCustomStatus(inspectKey = false): Promise<CustomStatus> {
	const response = await fetch(inspectKey ? "/api/custom-provider?authMode=apiKey" : "/api/custom-provider");
	const body = await response.json();
	if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
	return body;
}

export function CustomEndpointSetup({ onSaved }: { onSaved: () => void | Promise<void> }) {
	const t = useT();
	const [initial, setInitial] = useState<CustomStatus | null>(null);
	const [auth, setAuth] = useState<CustomStatus | null>(null);
	const [baseUrl, setBaseUrl] = useState("");
	const [manualModels, setManualModels] = useState("");
	const [authMode, setAuthMode] = useState<CustomStatus["authMode"]>("keyless");
	const [key, setKey] = useState("");
	const [reuseKey, setReuseKey] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function load() {
		setError(null);
		try {
			const status = await readCustomStatus();
			setInitial(status);
			setBaseUrl(status.baseUrl);
			setManualModels(status.manualModels.join(", "));
			setAuthMode(status.authMode);
			setKey("");
			setReuseKey(false);
		} catch (error) {
			setError((error as Error).message);
		}
	}
	useEffect(() => { void load(); }, []);
	useEffect(() => {
		if (!initial || authMode !== "apiKey") return;
		let cancelled = false;
		setAuth(null);
		readCustomStatus(true).then(status => {
			if (!cancelled) setAuth(status);
		}).catch((error: Error) => {
			if (!cancelled) setError(error.message);
		});
		return () => { cancelled = true; };
	}, [initial, authMode]);

	if (!initial) return <div className="text-xs">
		{error ? <><p role="alert">{error}</p><button type="button" onClick={() => void load()}>{t("settings.retry")}</button></> : t("settings.customLoading")}
	</div>;

	const envKey = auth?.keySource === "env";
	const changedTarget = normalizeBaseUrl(baseUrl) !== normalizeBaseUrl(initial.baseUrl);
	const needsConsent = changedTarget || auth?.keyReuseRequired;
	const newKey = authMode === "apiKey" ? key.trim() : "";
	const canConnect = Boolean(baseUrl.trim()) &&
		(authMode === "keyless" || Boolean(auth && (newKey || (auth.keyPresent && (!needsConsent || reuseKey)))));

	async function save() {
		setSaving(true);
		setError(null);
		try {
			const response = await fetch("/api/custom-provider", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ baseUrl, authMode, reuseKey, manualModels, ...(newKey ? { key: newKey } : {}) }),
			});
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as { error?: string };
				throw new Error(body.error ?? t("settings.connectStatus", { status: response.status }));
			}
			await onSaved();
		} catch (error) {
			setError((error as Error).message);
		} finally {
			setSaving(false);
		}
	}

	return (
		<div data-testid="custom-endpoint-editor" className="flex max-w-96 flex-col gap-2 text-xs">
			<input autoFocus className="lh-field" aria-label={t("settings.baseURL")} data-testid="custom-baseurl-input"
				placeholder={t("settings.baseURLPlaceholder")} value={baseUrl} disabled={saving} onChange={event => setBaseUrl(event.target.value)} />
			<input className="lh-field" aria-label={t("settings.modelIDs")} data-testid="custom-models-input"
				placeholder={t("settings.modelIDsPlaceholder")} value={manualModels} disabled={saving} onChange={event => setManualModels(event.target.value)} />
			<label className="flex items-center gap-2">{t("settings.authentication")}
				<select aria-label={t("settings.customAuthentication")} data-testid="custom-auth-mode" value={authMode} disabled={saving}
					onChange={event => { setAuthMode(event.target.value as CustomStatus["authMode"]); setReuseKey(false); }}>
					<option value="keyless">{t("settings.keyless")}</option>
					<option value="apiKey">{t("settings.apiKey")}</option>
				</select>
			</label>
			{authMode === "apiKey" && <>
				{envKey && <p data-testid="custom-env-owned">{t("settings.envKeyHint")}</p>}
				{auth?.keyPresent && needsConsent && <label>
					<input type="checkbox" data-testid="custom-reuse-key" checked={reuseKey} onChange={event => setReuseKey(event.target.checked)} /> {t("settings.reuseKey")}
				</label>}
				<input className="lh-field" type="password" aria-label={t("settings.customAPIKey")} data-testid="custom-key-input"
					placeholder={auth?.keyPresent ? t("settings.keepKey") : t("settings.apiKey")} value={key}
					disabled={saving} onChange={event => setKey(event.target.value)} />
			</>}
			<div className="flex gap-2">
				<button type="button" className="lh-button lh-button-primary" data-testid="custom-save" disabled={saving || !canConnect}
					onClick={() => void save()}>{t(saving ? "settings.connecting" : "settings.connect")}</button>
				<button type="button" className="lh-button" data-testid="custom-cancel" disabled={saving}
					onClick={() => void load()}>{t("settings.cancel")}</button>
			</div>
			{error && <p role="alert" className="text-error" data-testid="custom-error">{error}</p>}
		</div>
	);
}
