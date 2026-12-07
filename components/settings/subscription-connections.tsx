"use client";

import { useT, englishT, type T } from "@/lib/i18n";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { NATIVE_SUBSCRIPTIONS, type NativeSubscriptionProviderId, type NativeSubscriptionStatus } from "@/src/core";
import { Button } from "@/components/ui/button";
import { notifySettingsSaved } from "@/components/settings-signal";
import { ConnectionDialog, ConnectionFooter, ConnectionRow } from "./connection-controls";
import { ChatGPTConnection, useChatGPTUnavailable } from "./chatgpt-connection";
import { Toggle } from "./controls";
import { useNativeSubscriptionBridge, isSubscriptionUnavailableError, subscriptionError, subscriptionStatusError } from "./subscription-client";
import type { CloseOutcome } from "@/components/interaction-layers";

export const COPILOT_POLICY_NOTICE = "Pi's native Copilot sign-in may enable additional models whose policy is not yet configured. Models explicitly disabled by policy are not enabled. Organization restrictions still apply.";
export const SUBSCRIPTION_BACKGROUND_HINT = "Allow Praxis helper agents and automatic follow-ups to use this connection.";
export function subscriptionNotice(label: string, web = false, t: T = englishT): string { return t("settings.subscriptionNotice", { provider: label, location: t(web ? "settings.subscriptionWeb" : "settings.subscriptionLocal") }); }
export function subscriptionDisconnectCopy(label: string, web = false, t: T = englishT): string { return t("settings.subscriptionDisconnect", { provider: label, location: t(web ? "settings.subscriptionMachine" : "settings.subscriptionDevice") }); }
export function emptySubscriptionStatus(providerId: NativeSubscriptionProviderId): NativeSubscriptionStatus { return { providerId, available: false, connected: false, pending: false, allowBackgroundUse: true, connectionId: null, epoch: 0, authorityRevision: 0, revision: 0 }; }
const Context = createContext({ statuses: [] as NativeSubscriptionStatus[], unavailable: false, busy: false, error: null as string | null, open: (_providerId: NativeSubscriptionProviderId) => {} });

export function useSubscriptionsUnavailable(): boolean {
	const nativeUnavailable = useContext(Context).unavailable;
	const chatgptUnavailable = useChatGPTUnavailable();
	return nativeUnavailable || chatgptUnavailable;
}

export function NativeSubscriptionUIProvider({ children }: { children: React.ReactNode }) {
	const t = useT();
	const currentT = useRef(t);
	currentT.current = t;
	const bridge = useNativeSubscriptionBridge();
	const web = typeof window !== "undefined" && bridge !== window.lh?.subscriptions;
	const [statuses, setStatuses] = useState<NativeSubscriptionStatus[]>([]);
	const [unavailable, setUnavailable] = useState(false);
	const [dialog, setDialog] = useState<NativeSubscriptionProviderId | null>(null);
	const [view, setView] = useState<"connection" | "manage">("connection");
	const [confirm, setConfirm] = useState(false), [promptValue, setPromptValue] = useState("");
	const [operation, setOperation] = useState<"login" | "control" | null>(null), [error, setError] = useState<string | null>(null);
	const mounted = useRef(false), sequence = useRef(0), generation = useRef(0), statusesRef = useRef(statuses);
	const descriptor = NATIVE_SUBSCRIPTIONS.find((p) => p.providerId === dialog);
	const status = statuses.find((s) => s.providerId === dialog) ?? (dialog ? emptySubscriptionStatus(dialog) : undefined);
	const interaction = status?.interaction, prompt = interaction?.prompt;
	const management = view === "manage";
	const busy = operation === "control" || status?.committing === true;
	async function refresh() {
		const request = ++sequence.current;
		try {
			const values = await bridge?.status();
			if (!mounted.current || request !== sequence.current || !Array.isArray(values)) return;
			const accepted = NATIVE_SUBSCRIPTIONS.map(({ providerId }) => {
				const next = values.find((s) => s.providerId === providerId), old = statusesRef.current.find((s) => s.providerId === providerId);
				return next && (!old || next.revision >= old.revision) ? next : old ?? emptySubscriptionStatus(providerId);
			});
			statusesRef.current = accepted; setStatuses(accepted); setUnavailable(false);
		} catch (cause) {
			if (mounted.current && request === sequence.current) {
				if (isSubscriptionUnavailableError(cause)) {
					setUnavailable(true);
					setError(null);
				} else {
					setError(subscriptionError(cause, currentT.current("settings.desktopUnavailable")));
				}
			}
		}
	}
	useEffect(() => {
		mounted.current = true; void refresh();
		const off = bridge?.onChange(() => { void refresh(); notifySettingsSaved("keys"); });
		return () => { mounted.current = false; generation.current++; off?.(); };
		// The root-lifetime subscriber reads current state through refs.
	}, [bridge]);
	useEffect(() => { setPromptValue(""); }, [prompt?.id]);
	function open(providerId: NativeSubscriptionProviderId) {
		if (operation || statusesRef.current.some((s) => s.pending)) return;
		setError(null); setConfirm(false); setDialog(providerId);
		const current = statusesRef.current.find((s) => s.providerId === providerId);
		if (current?.connectionId) { generation.current++; setView("manage"); }
		else void login(providerId);
	}
	async function control(action: () => Promise<void>, close = false) {
		if (busy) return;
		const owner = ++generation.current; setOperation("control"); setError(null);
		try { await action(); await refresh(); if (mounted.current && owner === generation.current && close) setDialog(null); }
		catch (cause) { if (mounted.current && owner === generation.current) setError(subscriptionError(cause, t("settings.connectionError"))); }
		finally { if (mounted.current && owner === generation.current) setOperation(null); }
	}
	function close(): CloseOutcome {
		if (!dialog || busy) return "blocked";
		if (confirm) { setConfirm(false); setError(null); return "handled-without-close"; }
		if ((status?.pending || operation === "login") && bridge) { void control(() => bridge.cancel(dialog), true); return "pending"; }
		generation.current++; setDialog(null); setError(null);
		return "closed";
	}
	async function login(providerId: NativeSubscriptionProviderId) {
		if (!bridge || operation || !statusesRef.current.find((s) => s.providerId === providerId)?.available) return;
		setView("connection");
		const owner = ++generation.current; setOperation("login"); setError(null);
		try { await bridge.login(providerId); await refresh(); if (mounted.current && generation.current === owner) setDialog(null); }
		catch (cause) { if (mounted.current && generation.current === owner) setError(subscriptionError(cause, t("settings.signInFailed"))); }
		finally { if (mounted.current && generation.current === owner) setOperation(null); }
	}
	return <Context.Provider value={{ statuses, unavailable, busy: !!operation, error: dialog ? null : error, open }}>
		{children}
		{dialog && descriptor && status && <ConnectionDialog key={`${dialog}:${view}:${confirm}`} label={t("settings.connectionLabel", { provider: descriptor.label })} testid="subscription-connection-dialog" backdropTestid="subscription-dialog-backdrop" busy={busy} onClose={close}>
			<h2 className="text-sm font-semibold text-foreground">{descriptor.label}</h2>
			{confirm ? <>
				<p className="mt-3 text-sm font-semibold text-error">{t("settings.disconnect")}{" "}{descriptor.label}?</p>
				<p className="mt-3 text-xs leading-relaxed text-muted-foreground">{subscriptionDisconnectCopy(descriptor.label, web, t)}</p>
			</> : <>
				{management && <div className="mt-4 flex items-center gap-3 text-xs text-foreground">
					<Toggle label={t("settings.allowBackground")} checked={status.allowBackgroundUse} disabled={busy || !!operation || status.pending || !status.available} onChange={(enabled) => bridge && void control(() => bridge.consent(dialog, enabled))} />
					<span>{t("settings.allowBackground")}<span className="mt-1 block leading-relaxed text-muted-foreground">{t("settings.subscriptionBackground")}</span></span>
				</div>}
				{!status.available && <p className="mt-3 text-xs text-muted-foreground">{t("settings.subscriptionDesktopOnly")}</p>}
				{view === "connection" && interaction && <div className="mt-3 space-y-3 text-xs" data-testid="subscription-login-interaction">
					{interaction.progress && <p role="status" className="text-muted-foreground">{interaction.progress}</p>}
					{interaction.userCode && <p>{t("settings.deviceCode")}{" "}<code className="select-text font-mono">{interaction.userCode}</code></p>}
					{interaction.browser && <Button variant="outline" size="sm" disabled={busy} onClick={() => bridge && void bridge.open(dialog, interaction.attemptId, interaction.browser!.id).catch((cause) => setError(subscriptionError(cause, t("settings.browserFailed"))))}>{t("settings.openBrowser")}</Button>}
					{prompt && <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (bridge) void bridge.respond(dialog, interaction.attemptId, prompt.id, promptValue).catch((cause) => setError(subscriptionError(cause, t("settings.connectionError")))); }}>
						<label className="block" htmlFor="subscription-auth-prompt">{prompt.message}</label>
						{prompt.type === "select" ? <select id="subscription-auth-prompt" value={promptValue} onChange={(event) => setPromptValue(event.target.value)} className="w-full rounded-sm border border-border bg-background px-2 py-1.5"><option value="" disabled>{t("settings.select")}</option>{prompt.options?.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select> : <input id="subscription-auth-prompt" type={prompt.type === "secret" ? "password" : "text"} autoComplete="off" value={promptValue} placeholder={prompt.placeholder} onChange={(event) => setPromptValue(event.target.value)} className="w-full rounded-sm border border-border bg-background px-2 py-1.5" />}
						<Button type="submit" variant="outline" size="sm" disabled={busy || (prompt.type === "select" && !promptValue)}>{t("settings.continue")}</Button>
					</form>}
				</div>}
			</>}
			{(error || status.error) && <p role="alert" className="mt-3 text-xs text-error">{subscriptionStatusError((error || status.error)!, t)}</p>}
			<ConnectionFooter testid="subscription-connection-footer" leading={!confirm && management && status.connectionId && !status.pending && <Button variant="ghost" size="sm" className="cursor-pointer text-error hover:bg-error/10 hover:text-error" disabled={busy || !!operation} onClick={() => setConfirm(true)}>{t("settings.disconnect")}</Button>}>
				{!confirm && management && status.connectionId && status.available && !status.connected && !!status.error && !status.pending && <>
					{status.error && <Button variant="outline" size="sm" disabled={busy || !!operation} onClick={() => bridge && void control(() => bridge.retry(dialog))}>{t("settings.retry")}</Button>}
					<Button variant="outline" size="sm" disabled={!status.available || busy || !!operation} onClick={() => void login(dialog)}>{t("settings.signInAgain")}</Button>
				</>}
				<Button variant={!confirm && management ? "outline" : "ghost"} size="sm" disabled={busy} onClick={close}>{confirm || !management ? t("settings.cancel") : t("settings.close")}</Button>
				{confirm ? <Button variant="destructive" size="sm" disabled={busy} onClick={() => bridge && void control(() => bridge.disconnect(dialog), true)}>{t("settings.disconnect")}</Button> : view === "connection" && error && <Button variant="outline" size="sm" disabled={!status.available || !!operation || status.pending} onClick={() => void login(dialog)}>{t("settings.connect")}</Button>}
			</ConnectionFooter>
		</ConnectionDialog>}
	</Context.Provider>;
}

export function NativeSubscriptionConnection({ providerId, labelClassName }: { providerId: NativeSubscriptionProviderId; labelClassName?: string }) {
	const t = useT();
	const bridge = useNativeSubscriptionBridge();
	const web = typeof window !== "undefined" && bridge !== window.lh?.subscriptions;
	const ui = useContext(Context), descriptor = NATIVE_SUBSCRIPTIONS.find((p) => p.providerId === providerId)!;
	const status = ui.statuses.find((s) => s.providerId === providerId) ?? emptySubscriptionStatus(providerId);
	return <div className="flex flex-col gap-2" data-testid={`${providerId}-connection`}>
		<ConnectionRow label={descriptor.label} labelClassName={labelClassName} action={status.connectionId ? t("settings.manage") : t("settings.connect")} disabled={ui.busy || !status.available || ui.statuses.some((s) => s.pending)} onAction={() => ui.open(providerId)} />
		{!status.connectionId && <>
			<p className="text-xs leading-relaxed text-muted-foreground" data-testid="subscription-privacy-notice">{subscriptionNotice(descriptor.label, web, t)}</p>
			{providerId === "github-copilot" && <p className="text-xs leading-relaxed text-muted-foreground" data-testid="copilot-policy-notice">{t("settings.copilotPolicy")}</p>}
		</>}
		{status.error && <p role="alert" className="text-xs text-error">{subscriptionStatusError(status.error, t)}</p>}
	</div>;
}
export function SubscriptionConnections({ setup = false }: { setup?: boolean }) {
	// Providers uses ordinary settings-label typography. The setup surface
	// keeps its existing compact labels; dialogs and actions are untouched.
	const labelClassName = setup ? undefined : "font-prose text-(length:--lh-prose-size) text-foreground";
	const { error } = useContext(Context);
	const unavailable = useSubscriptionsUnavailable();
	if (unavailable) return null;
	return <div className="space-y-3" data-testid="subscription-connections">
		<ChatGPTConnection setup={setup} labelClassName={labelClassName} />
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{NATIVE_SUBSCRIPTIONS.map((p) => <NativeSubscriptionConnection key={p.providerId} providerId={p.providerId} labelClassName={labelClassName} />)}
	</div>;
}
export function NativeSubscriptionBackgroundAccess({ provider }: { provider: string | undefined }) {
	const t = useT();
	const ui = useContext(Context), descriptor = NATIVE_SUBSCRIPTIONS.find((p) => p.logicalId === provider);
	const status = ui.statuses.find((s) => s.providerId === descriptor?.providerId);
	if (!descriptor || !status?.connected || status.allowBackgroundUse) return null;
	return <Button type="button" size="xs" variant="ghost" disabled={ui.busy} onClick={() => ui.open(descriptor.providerId)}>{t("settings.enableBackground")}</Button>;
}
