"use client";

import { ModelServicesPanel } from "./model-services";
import { EffectiveModelsOverview, type SpeechOverviewInput } from "./effective-models-overview";
import { useI18n, useT, englishT, type T } from "@/lib/i18n";
/** Credential inventory and tool settings below the model-services panel. */

import { useEffect, useRef, useState } from "react";
import {
	AUTH_KEYS,
	CUSTOM_PROVIDER,
	type AuthKeyStatus,
} from "@/src/core";
import { SettingsGroup } from "./controls.tsx";
import { SubscriptionConnections, useSubscriptionsUnavailable } from "./subscription-connections.tsx";
import { AntigravityInstallationStatus } from "./antigravity-status.tsx";
import { ClaudeCodeInstallationStatus } from "./claude-code-status.tsx";
import { ExternalCliGuide } from "./external-cli-guide.tsx";
import { IllustrateSettingsSection } from "./illustrate-settings.tsx";
import { useInteractionLayer } from "@/components/interaction-layers";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { DictationLanguageSetting } from "@/components/dictation-language";

/** One pi-ai provider with plain API-key auth (the Platform seam —
 *  derived from pi-ai's own env-key table; no drift possible). */
export interface ProviderKeyInfo {
	id: string;
	envVar: string;
	label: string;
}

interface KeysResponse {
	keys: AuthKeyStatus[];
	providers?: ProviderKeyInfo[];
}

/** The curated tools group, pinned by id (the catalog owns the copy;
 *  these ids are the contract). Derived from the catalog (search wave,
 *  2026-09-20: the Google CSE pair retired, Tavily + Brave joined) — the
 *  section can never drift from core/auth-keys.ts again. */
const TOOL_IDS = AUTH_KEYS.map((k) => k.id) as readonly string[];

/** The custom endpoint's synthetic Add-provider entry (offered only while unconfigured). */
export const CUSTOM_PROVIDER_INFO: ProviderKeyInfo = {
	id: CUSTOM_PROVIDER.id,
	envVar: CUSTOM_PROVIDER.envVar,
	label: CUSTOM_PROVIDER.label,
};

/** The classification driving the table groups. Pure — exported for
 *  tests. OpenRouter is un-pinned (wave-5 owner ruling): no synthesis,
 *  no special row — it rides the same provider classification. */
export function classifyKeys(
	statuses: readonly AuthKeyStatus[],
	providers: readonly ProviderKeyInfo[] | undefined,
): {
	/** Stored provider keys (env or file), in GET order. */
	providerRows: AuthKeyStatus[];
	/** The curated tools rows (synthesized when absent — always shown,
	 *  they carry the docs links a first boot needs). */
	toolRows: AuthKeyStatus[];
	/** Existing ordinary file keys with no catalog entry. */
	unknownRows: AuthKeyStatus[];
	/** Providers without a stored key — the Add dropdown's options. */
	addable: ProviderKeyInfo[];
} {
	const byId = new Map(statuses.map((s) => [s.id, s]));
	const isTool = (id: string) => (TOOL_IDS as readonly string[]).includes(id);
	const providerEnv = new Set((providers ?? []).map((p) => p.envVar));
	const synth = (id: string): AuthKeyStatus => ({
		id,
		info: null,
		present: false,
		masked: null,
		source: "none",
		shadowedByEnv: false,
	});
	const providerRows: AuthKeyStatus[] = [];
	const unknownRows: AuthKeyStatus[] = [];
	for (const s of statuses) {
		if (isTool(s.id)) continue;
		// The custom endpoint's key has its OWN home (the Custom endpoint
		// section), so it never shows here — not as a provider row, not as an
		// "other stored variable".
		if (s.id === CUSTOM_PROVIDER.envVar || s.id === "LH_IMAGE_API_KEY") continue;
		if (providerEnv.has(s.id) || (!s.info && providers === undefined)) providerRows.push(s);
		else if (!s.info) unknownRows.push(s);
		// (pre-interlude catalogs: a curated-but-unclassified status still
		// renders as a provider row so nothing disappears)
		else providerRows.push(s);
	}
	return {
		providerRows,
		toolRows: TOOL_IDS.map((id) => byId.get(id) ?? synth(id)),
		unknownRows,
		addable: (providers ?? []).filter((p) => !byId.has(p.envVar)),
	};
}

/** A key row names its credential, not whichever provider sorts first.
 * Pi exposes Zen and Go separately but both read OPENCODE_API_KEY. */
export function providerKeyLabel(id: string, providers: readonly ProviderKeyInfo[] | undefined): string | undefined {
	const matches = providers?.filter((p) => p.envVar === id);
	if (matches?.some((p) => p.id === "opencode") && matches.some((p) => p.id === "opencode-go")) return "OpenCode (Zen / Go)";
	return matches?.[0]?.label;
}

/** Masked value, length, and where the active key came from. */
export function keyStatusLine(status: AuthKeyStatus, t: T = englishT): string {
	if (!status.present || !status.masked) return t("settings.notSet");
	const tail = status.masked.replace(/ \((\d+) chars\)$/, "");
	const chars = status.masked.match(/\((\d+) chars\)$/)?.[1] ?? "?";
	const source = status.overridesEnv ? "settings.keySourceOverride"
		: status.source === "env" ? "settings.keySourceEnv" : "settings.keySourceFile";
	return `${tail} · ${chars} · ${t(source)}`;
}

/** One editable key row. */
function KeyTableRow({
	label,
	docsUrl,
	status,
	expanded,
	onToggle,
	onSave,
	onDelete,
	onCancel,
	testid,
}: {
	label: string;
	/** The "Get a key ↗" target — curated keys carry one. */
	docsUrl?: string;
	status: AuthKeyStatus;
	expanded: boolean;
	onToggle: () => void;
	onSave: (value: string) => Promise<string | null>;
	onDelete?: () => Promise<string | null>;
	/** Folds the editor (owner, fix wave: the way OUT of a paste prompt
	 *  must be visible — Cancel beside Save/Delete, not only Esc). */
	onCancel: () => void;
	testid: string;
}) {
	const t = useT();
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function save() {
		if (!value.trim() || busy) return;
		setBusy(true);
		setError(null);
		const err = await onSave(value);
		if (err) setError(err);
		else setValue("");
		setBusy(false);
	}

	// INLINE editing (owner, fix wave: "type the keys in line — more
	// table-like"): the expanded row becomes the editor itself — label
	// left, the paste field filling the middle, Save | Cancel (| Delete)
	// right — instead of a second line beneath the row.
	if (expanded) {
		return (
			<div data-testid={testid}>
				<div className="flex items-center gap-2 rounded-sm px-1 py-1.5" data-testid={`${testid}-editor`}>
					<span className="shrink-0 font-ui text-xs text-foreground">{label}</span>
					<input
						type="text"
						value={value}
						onChange={(e) => setValue(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") void save();
						}}
						placeholder={t("settings.pasteKey")}
						aria-label={t("settings.keyLabel", { provider: label })}
						data-testid={`${testid}-input`}
						disabled={busy}
						autoFocus
						className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50"
					/>
					<button
						type="button"
						onClick={() => void save()}
						disabled={busy || !value.trim()}
						data-testid={`${testid}-save`}
						className="shrink-0 text-xs text-foreground underline-offset-2 hover:underline disabled:text-muted-foreground/40 disabled:no-underline"
					>
						{t("settings.save")}</button>
					<button
						type="button"
						onClick={onCancel}
						disabled={busy}
						data-testid={`${testid}-cancel`}
						className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-foreground hover:underline"
					>
						{t("settings.cancel")}</button>
					{status.present && status.source === "file" && onDelete && (
						<button
							type="button"
							onClick={async () => {
								setBusy(true);
								setError(await onDelete());
								setBusy(false);
							}}
							disabled={busy}
							data-testid={`${testid}-delete`}
							className="shrink-0 text-xs text-muted-foreground/70 underline-offset-2 hover:text-error hover:underline"
						>
							{t("settings.delete")}</button>
					)}
				</div>
				{error && (
					<p role="alert" data-testid={`${testid}-error`} className="px-1 text-xs text-error">
						{error}
					</p>
				)}
			</div>
		);
	}

	return (
		<div data-testid={testid}>
			<button
				type="button"
				aria-expanded={expanded}
				data-testid={`${testid}-row`}
				onClick={onToggle}
				className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-sm px-1 py-1.5 text-left transition-colors hover:bg-accent/50"
			>
				<span className="font-ui text-xs text-foreground">{label}</span>
				<span className="flex items-center gap-2">
					{docsUrl && (
						<a
							href={docsUrl}
							target="_blank"
							rel="noreferrer"
							onClick={(e) => e.stopPropagation()}
							className="text-[10px] text-muted-foreground/60 underline-offset-2 hover:text-foreground hover:underline"
						>
							{t("settings.getKey")}</a>
					)}
					<span data-testid={`${testid}-status`} className="font-mono text-[11px] text-muted-foreground">
						{keyStatusLine(status, t)}
					</span>
				</span>
			</button>
			{error && (
				<p role="alert" data-testid={`${testid}-error`} className="pl-6 text-xs text-error">
					{error}
				</p>
			)}
		</div>
	);
}

export function KeysSection({
	/** A deep-linked row to unfold on arrival (zero-keys wave): the
	 *  dictation error's click lands here on DEEPGRAM_API_KEY. Followed
	 *  while mounted too — the settings dialog's while-open retarget
	 *  pattern. undefined = nothing seeded. */
	initialRow,
}: {
	initialRow?: string;
}) {
	const { t, locale } = useI18n();
	const subscriptionsUnavailable = useSubscriptionsUnavailable();
	const [statuses, setStatuses] = useState<AuthKeyStatus[] | null>(null);
	const [providers, setProviders] = useState<ProviderKeyInfo[] | undefined>(undefined);
	const [localSpeech, setLocalSpeech] = useState<SpeechOverviewInput | null>(null);
	const [loading, setLoading] = useState(true);
	const [readError, setReadError] = useState<string | null>(null);
	const [openRow, setOpenRow] = useState<string | null>(initialRow ?? null);
	const editorScopeRef = useRef<HTMLDivElement>(null);
	useInteractionLayer({
		kind: "view", rootRef: editorScopeRef,
		enabled: openRow !== null,
		onClose: () => {
			setOpenRow(null);
			return "closed";
		},
	});

	const reload = async () => {
		try {
			const response = await fetch("/api/keys");
			const body = await response.json() as KeysResponse & { error?: string };
			if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
			setStatuses(body.keys);
			setProviders(body.providers);
			setReadError(null);
		} catch (error) {
			setReadError((error as Error).message);
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void reload();
	}, []);
	useSettingsSaved(section => {
		if (section === "models") void reload();
	});

	// The deep-link follow: a retarget while the section is open (the
	// same while-open pattern the dialog's section nav uses) unfolds the
	// named row; a fresh mount seeds it via the useState initializer.
	useEffect(() => {
		if (initialRow !== undefined) setOpenRow(initialRow);
	}, [initialRow]);

	async function writeKey(id: string, value?: string): Promise<string | null> {
		try {
			const response = await fetch(`/api/keys/${encodeURIComponent(id)}`, value === undefined ? {
				method: "DELETE",
			} : {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ value }),
			});
			if (!response.ok) {
				const body = await response.json() as { error?: string };
				return body.error ?? `HTTP ${response.status}`;
			}
			setOpenRow(null);
			await reload();
			notifySettingsSaved("keys");
			return null;
		} catch (error) {
			return (error as Error).message;
		}
	}

	const { providerRows, toolRows, unknownRows } = classifyKeys(statuses ?? [], providers);
	function keyRow(status: AuthKeyStatus, testid: string) {
		return <KeyTableRow
			key={status.id}
			label={providerKeyLabel(status.id, providers) ?? status.info?.label ?? status.id}
			docsUrl={status.info?.docsUrl}
			status={status}
			expanded={openRow === status.id}
			onToggle={() => setOpenRow(openRow === status.id ? null : status.id)}
			onSave={(value) => writeKey(status.id, value)}
			onDelete={() => writeKey(status.id)}
			onCancel={() => setOpenRow(null)}
			testid={testid}
		/>;
	}

	return (
		<div ref={editorScopeRef} className="contents">
			{readError && <p role="alert" className="px-6 py-2 text-xs text-error">{readError}</p>}
			<EffectiveModelsOverview onSpeechStatus={setLocalSpeech} />
			<ModelServicesPanel />
			<IllustrateSettingsSection />
			{loading && <p className="px-6 py-5 text-xs text-muted-foreground/70">{t("settings.loadingKeys")}</p>}
			{providerRows.length + unknownRows.length > 0 && <SettingsGroup label={t("settings.modelKeys")} testid="group-provider-keys">
				{providerRows.map(status => keyRow(status, `key-${status.id.toLowerCase()}`))}
				{unknownRows.length > 0 && <div data-testid="group-unknown-keys">
					{unknownRows.map(status => keyRow(status, `unknown-${status.id}`))}
				</div>}
			</SettingsGroup>}

			{!subscriptionsUnavailable && <SettingsGroup label={t("settings.subscriptions")} testid="group-subscriptions">
				<SubscriptionConnections />
			</SettingsGroup>}

			<SettingsGroup label={t("settings.externalCLI")} testid="group-external-cli">
				<ExternalCliGuide />
				<ClaudeCodeInstallationStatus />
				<AntigravityInstallationStatus />
			</SettingsGroup>

			{(["Dictation", "Search"] as const).map((label) => <SettingsGroup key={label} label={t(label === "Dictation" ? "settings.dictation" : "settings.search")} testid={label === "Dictation" ? "group-dictation" : "group-search"}>
				{label === "Dictation" && localSpeech?.healthy && (
					<p
						data-testid="dictation-local-speech-status"
						className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 text-xs leading-relaxed text-foreground"
					>
						{locale === "zh-CN"
							? "当前已启用本地语音识别（SenseVoice），日常可直接语音输入；仅需云端备选时再填写 Deepgram API 密钥。"
							: "Local speech recognition (SenseVoice) is active for everyday dictation. Only add a Deepgram API key if you want a cloud fallback."}
					</p>
				)}
				{statuses && toolRows.filter(status => label === "Dictation" ? status.id === "DEEPGRAM_API_KEY" : status.id !== "DEEPGRAM_API_KEY")
					.map(status => keyRow(status, `key-${status.id.toLowerCase()}`))}
				{label === "Dictation" && <>
					<DictationLanguageSetting />
					<p data-testid="dictation-setup-hint" className="px-1 text-[11px] leading-relaxed text-muted-foreground/70">
						{t("settings.createA")}{" "}<a
							href="https://console.deepgram.com/"
							target="_blank"
							rel="noreferrer"
							className="underline underline-offset-2 hover:text-foreground"
						>{t("settings.deepgramKey")}</a>{" "}{/* [i18n] Keep one space before the role guidance. */}{t("settings.deepgramRole")}</p>
				</>}
			</SettingsGroup>)}

		</div>
	);
}
