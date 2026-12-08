"use client";

import { FeedbackEntry } from "@/components/feedback";
import { useT } from "@/lib/i18n";
import { pluginName } from "@/lib/i18n/plugin-copy";
/**
 * THE SETTINGS DIALOG (settings-app wave, 2026-09-20): the thin settings
 * page graduated into the designed surface — a centered modal over
 * everything, left section nav + one scrolling content column.
 *
 * Owner decisions this wave:
 * - Dialog, not a page: opens over whatever screen you're on (the payoff:
 *   appearance edits restyle the chat LIVE behind the dialog). Escape,
 *   backdrop, and ✕ all close. Modal-only — /settings redirects, so
 *   nothing links into a dead surface.
 * - Left section nav in the app's mono chrome, with small decorative
 *   Lucide icons for the built-in sections; active = bg-accent. Icons
 *   inherit the row's color, without a separate palette.
 * - The dialog is surface-agnostic by construction: the sections talk to
 *   same-origin APIs and localStorage, so this shell can be re-mounted
 *   as a true OS window in the Electron round with near-zero churn.
 *
 * The record + the single `write` seam moved here from the thin page:
 * one record instance for the whole dialog, sections write through it,
 * switching sections never refetches.
 */

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useRef,
	useState,
	type ReactElement,
	type ReactNode,
	type RefObject,
} from "react";
import { BotIcon, KeyIcon, KeyboardIcon, MicIcon, PaletteIcon, PlugIcon, PuzzleIcon, SettingsIcon, UserRoundIcon, WaypointsIcon, type LucideIcon } from "lucide-react";
import { HostDialog } from "@/components/host-dialog";
import { useInteractionLayers, useOptionalInteractionLayers, type CloseOutcome } from "@/components/interaction-layers";
import {
	CURRENT_SETTINGS_VERSION,
	type AppearanceSettings,
	type CompactionSettings,
	type GraphSettings,
	type UserSettings,
} from "@/src/core";
import { useAppearance } from "./appearance.tsx";
import { SettingsSection } from "./controls.tsx";
import { UpdateSettings } from "./update-settings.tsx";
import { DevicePairingSection } from "./device-pairing-section.tsx";
import { AgentSection, composePromptSwitch } from "./agent-section.tsx";
import type { ModelsSettings } from "@/src/core";
import type { FileAccessDiagnostic } from "@/src/core/file-access";
import { notifySettingsSaved } from "@/components/settings-signal";
import { KeysSection } from "./keys-section.tsx";
import { Hint } from "@/components/ui/hint";
import { AppearanceSection, GraphSection } from "./appearance-section.tsx";
import { KeyboardSection } from "./keyboard-section.tsx";
import { PluginsSection } from "./plugins-section.tsx";
import { PluginSettingsPage } from "./plugin-settings-page.tsx";
import { usePlugins } from "@/components/plugins";
import { ChatGPTUIProvider } from "./chatgpt-connection.tsx";
import { NativeSubscriptionUIProvider } from "./subscription-connections.tsx";
import { VoiceSection } from "@/components/settings/voice-section";
import { ProfileSection } from "./profile-section"; // [review]

/** Owner (2026-09-20): hints earn their place — mechanics-explaining
 *  prose is out; only the keyboard note stays (storage location is a
 *  real question users ask). */
const SECTIONS = [
	{ id: "keys", label: "settings.providers", icon: KeyIcon },
	{ id: "agent", label: "settings.agent", icon: BotIcon },
	{ id: "appearance", label: "settings.appearance", icon: PaletteIcon },
	{ id: "voice", label: "voice.title", icon: MicIcon, hint: "Stored on this device" },
	{ id: "profile", label: "review.profile", icon: UserRoundIcon }, // [review]
	{ id: "graph", label: "settings.graph", icon: WaypointsIcon },
	{ id: "keyboard", label: "settings.keyboard", hint: "Stored on this device", icon: KeyboardIcon },
	{ id: "general", label: "settings.general", icon: SettingsIcon },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"] | "plugins" | "core-plugins" | `plugin:${string}`;

/** `open(section?, row?)` — the optional ROW deep-links into the Keys
 *  section with that row unfolded (zero-keys wave: the dictation error's
 *  click lands on the Deepgram row). `row` is the KEY ID (the env-var
 *  name, e.g. DEEPGRAM_API_KEY — KeysSection's openRow state), not the
 *  row's testid. */
const DialogContext = createContext<{ open: (section?: string, row?: string) => void }>({ open: () => {} });
// Authority belongs to the persistent Settings host, not a particular field or
// open/close lifetime: a delayed response must not roll back a newer ACK.
interface SettingsWriteOrder {
	issued: number;
	acknowledged: number;
	record?: UserSettings;
	fileAccessError?: FileAccessDiagnostic | null;
	deletedPrompts: Map<string, number>;
	promptDeletion?: Promise<void>;
	listeners: Set<(record: UserSettings, fileAccessError: FileAccessDiagnostic | null) => void>;
}
const newWriteOrder = (): SettingsWriteOrder => ({ issued: 0, acknowledged: 0, deletedPrompts: new Map(), listeners: new Set() });
// Settings runs on supported browsers that predate Promise.withResolvers.
function settingsCompletion() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}
const WriteOrderContext = createContext<RefObject<SettingsWriteOrder> | null>(null);

/** AppShell-level mount: the sidebar row and the mod+, chord call this.
 *  `open(section)` lands the dialog on a specific section (the first-run
 *  setup flow deep-links to Keys when no provider key exists yet). */
export function SettingsDialogProvider({
	children,
}: {
	children: React.ReactNode;
}) {
	const interactions = useInteractionLayers();
	const layerId = useId();
	const writeOrder = useRef(newWriteOrder());
	const [show, setShow] = useState(false);
	const [landOn, setLandOn] = useState<SectionId>("keys");
	const [landOnRow, setLandOnRow] = useState<string | null>(null);
	const [navigationRequest, setNavigationRequest] = useState(0);
	const open = useCallback((section?: string, row?: string) => {
		// Returning to this singleton is a bounded request, not a forced pop.
		// Controlled layers may accept closure before React commits it.
		if (interactions.getLayer(layerId) && interactions.popTo(layerId) !== "closed") return;
		interactions.invalidateOpening();
		setNavigationRequest(request => request + 1);
		setLandOn(section ? section as SectionId : "keys");
		setLandOnRow(row ?? null);
		setShow(true);
	}, [interactions, layerId]);
	const close = useCallback((): CloseOutcome => { setShow(false); return "closed"; }, []);
	useEffect(() => window.lh?.onOpenSettings?.((section) => open(section)), [open]);
	useEffect(() => {
		const onPluginSettings = (event: Event) => {
			const pluginId: unknown = (event as CustomEvent<unknown>).detail;
			if (typeof pluginId === "string") open(`plugin:${pluginId}`);
		};
		window.addEventListener("lh:open-plugin-settings", onPluginSettings);
		return () => window.removeEventListener("lh:open-plugin-settings", onPluginSettings);
	}, [open]);
	return (
		<ChatGPTUIProvider><NativeSubscriptionUIProvider><WriteOrderContext.Provider value={writeOrder}><DialogContext.Provider value={{ open }}>
			{children}
			{show && (
				<SettingsDialog onClose={close} initialSection={landOn} initialRow={landOnRow} navigationRequest={navigationRequest} layerId={layerId} />
			)}
		</DialogContext.Provider></WriteOrderContext.Provider></NativeSubscriptionUIProvider></ChatGPTUIProvider>
	);
}

export function useSettingsDialog() {
	return useContext(DialogContext);
}

function SettingsDialog({
	onClose,
	initialSection,
	initialRow,
	navigationRequest,
	layerId,
}: {
	onClose: () => CloseOutcome;
	initialSection: SectionId;
	navigationRequest: number;
	layerId: string;
	/** The keys-section row to unfold (see DialogContext above). */
	initialRow: string | null;
}) {
	const t = useT();
	// Keep the original visual frame and plain dim backdrop. The shared
	// untransformed boundary also contains this modal's portaled menus.
	return <SettingsDialogBody onClose={onClose} initialSection={initialSection}
		initialRow={initialRow} navigationRequest={navigationRequest}
		renderFrame={frame => <HostDialog open layerId={layerId} ownerId={null}
			onClose={onClose} frame={frame} aria-label={t("upstream.settingsTitle")}
			backdropProps={{
				className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80",
				"data-testid": "settings-backdrop",
			}}>{frame.props.children}</HostDialog>} />;
}

/** The dialog without the portal/backdrop — the SSR-testable frame
 *  (portals render nothing under renderToStaticMarkup). */
export function SettingsDialogBody({
	onClose,
	initialSection = "keys",
	initialRow = null,
	navigationRequest = 0,
	renderFrame,
}: {
	onClose: () => void;
	/** The runtime supplies the shared modal shell; standalone SSR retains the frame. */
	renderFrame?: (frame: ReactElement<{ children: ReactNode }>) => ReactNode;
	initialSection?: SectionId;
	/** Repeated opens must retarget even when the requested section is unchanged. */
	navigationRequest?: number;
	/** The keys row to unfold on arrival (null = none). While-open
	 *  retargets follow it exactly like initialSection below. */
	initialRow?: string | null;
}) {
	const t = useT();
	const { onAppearanceChange } = useAppearance();
	const inheritedWriteOrder = useContext(WriteOrderContext);
	const standaloneWriteOrder = useRef(newWriteOrder());
	const writeOrder = inheritedWriteOrder ?? standaloneWriteOrder;
	const { snapshot } = usePlugins();
	const [record, setRecord] = useState<UserSettings | null | undefined>(
		undefined,
	);
	const [error, setError] = useState<string | null>(null);
	const [fileAccessError, setFileAccessError] = useState<FileAccessDiagnostic | null>(null);
	const interactions = useOptionalInteractionLayers();
	function closeMenusOnScroll(column: HTMLDivElement) {
		if (!interactions) return;
		for (const layer of [...interactions.getSnapshot()].reverse()) {
			const anchor = layer.anchorRef?.current;
			if (layer.rootRef.current?.hasAttribute("data-lh-menu") && anchor && column.contains(anchor)) {
				interactions.requestClose(layer.id, "outside");
			}
		}
	}
	const [active, setActive] = useState<SectionId>(initialSection);
	// A deep-link fired while the dialog is ALREADY open (first exercised by
	// the wave-6 embedding picker's "Add a provider key first…" link — the
	// picker itself died with wave 7, the mechanism is general) changes
	// initialSection under our feet — follow it, or the link silently does
	// nothing.
	useEffect(() => {
		setActive(initialSection);
	}, [initialSection, navigationRequest]);

	const enabledPlugins = snapshot.plugins.filter(plugin => plugin.info.enabled);
	const activePluginId = active.startsWith("plugin:") ? active.slice("plugin:".length) : null;
	const activePlugin = enabledPlugins.find(plugin => plugin.info.id === activePluginId);
	// Keep a deep link pending while discovery loads. Once discovery settles,
	// disabled/uninstalled destinations return to management, never stale DOM.
	const missingPlugin = activePluginId !== null && !activePlugin && !snapshot.loading;
	const management = snapshot.plugins.find(plugin => plugin.info.id === activePluginId)?.info.origin === "core" ? "core-plugins" : "plugins";
	useEffect(() => {
		if (missingPlugin) setActive(management);
	}, [missingPlugin, management]);
	const selected = missingPlugin ? management : active;
	const navSections: { id: SectionId; label: string; icon?: LucideIcon }[] = [
		...SECTIONS.map(section => ({ ...section, label: t(section.label) })),
		{ id: "core-plugins", label: t("upstream.corePlugins"), icon: PlugIcon },
		{ id: "plugins", label: t("upstream.communityPlugins"), icon: PuzzleIcon },
		...enabledPlugins.map(plugin => ({ id: `plugin:${plugin.info.id}` as const, label: pluginName(t, plugin.info) })),
	];

	// A save may finish after its original dialog closes. Publish its
	// acknowledged snapshot to whichever Settings instance is mounted now.
	useEffect(() => {
		const authority = writeOrder.current;
		const apply = (record: UserSettings, fileAccessError: FileAccessDiagnostic | null) => {
			setRecord(record);
			setFileAccessError(fileAccessError);
		};
		authority.listeners.add(apply);
		return () => { authority.listeners.delete(apply); };
	}, [writeOrder]);

	// Fetch once per dialog mount. 200 {settings: null} is FIRST BOOT.
	// A GET started before a newer acknowledged save cannot roll it back.
	useEffect(() => {
		const authority = writeOrder.current;
		const recordAtRead = authority.record;
		const acknowledgedAtRead = authority.acknowledged;
		let alive = true;
		const applyLoaded = (loaded: UserSettings | null, fileAccessError: FileAccessDiagnostic | null = null) => {
			if (!alive) return;
			const unchanged = authority.acknowledged === acknowledgedAtRead && authority.record === recordAtRead;
			if (unchanged && loaded) {
				authority.record = loaded;
				authority.fileAccessError = fileAccessError;
			}
			setRecord(unchanged ? loaded : authority.record ?? loaded);
			setFileAccessError(unchanged ? fileAccessError : authority.fileAccessError ?? null);
		};
		fetch("/api/settings")
			.then(async (response) => {
				if (response.ok) return response.json();
				const body = await response.json().catch(() => null) as { error?: string } | null;
				throw new Error(body?.error ?? `status ${response.status}`);
			})
			.then((body: { settings: UserSettings | null; fileAccessError?: FileAccessDiagnostic; settingsNotice?: string }) => {
				applyLoaded(body?.settings ?? { version: CURRENT_SETTINGS_VERSION }, body?.fileAccessError ?? null);
				if (alive && body?.settingsNotice) setError(body.settingsNotice);
			})
			.catch((cause: unknown) => {
				applyLoaded(null);
				if (alive) setError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => { alive = false; };
	}, [writeOrder]);

	/** ONE writer for the whole dialog: PUT the whole section, keep the
	 *  record mirror in sync, surface route errors inline (a 400 is a
	 *  schema mistake caught by the validation surface). */
	const write = useCallback(
		async (
			section: "general" | "agent" | "models" | "appearance" | "graph" | "compaction",
			body: object,
			confirms?: (stored: UserSettings) => boolean,
			request?: () => Promise<Response>,
		): Promise<boolean> => {
			const authority = writeOrder.current;
			while (authority.promptDeletion) await authority.promptDeletion;
			const ticket = ++authority.issued;
			setError(null);
			try {
				const res = request ? await request() : await fetch(`/api/settings/${section}`, {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
				if (!res.ok) {
					const detail = (await res.json().catch(() => ({}))) as {
						error?: string;
					};
					if (ticket === writeOrder.current.issued) setError(`${section}: ${detail.error ?? res.status}`);
					return false;
				}
				// Only the acknowledged record is canonical: never substitute the
				// request body, including when normalization leaves the old value.
				const reply = await res.json() as { settings?: UserSettings; fileAccessError?: FileAccessDiagnostic } | null;
				let stored = reply?.settings ?? { version: CURRENT_SETTINGS_VERSION };
				if (ticket >= authority.acknowledged) {
					// A PUT issued before DELETE can return its old prompt switch in a later ACK.
					for (const [path, throughTicket] of authority.deletedPrompts) {
						if (ticket > throughTicket) authority.deletedPrompts.delete(path);
						else if (stored.agent?.prompts?.[path] !== undefined) {
							stored = { ...stored, agent: composePromptSwitch(stored.agent, path, false) };
						}
					}
					authority.acknowledged = ticket;
					authority.record = stored;
					authority.fileAccessError = reply?.fileAccessError ?? null;
					for (const apply of authority.listeners) apply(stored, authority.fileAccessError);
					// Every accepted response is a full canonical record, including
					// appearance saved by an earlier, still-pending section request.
					onAppearanceChange(stored.appearance);
				}
				notifySettingsSaved(section);
				return confirms?.(stored) ?? true;
			} catch (error) {
				if (ticket === writeOrder.current.issued) setError(`${section}: ${error instanceof Error ? error.message : String(error)}`);
				return false;
			}
		},
		[onAppearanceChange, writeOrder],
	);

	async function deletePromptOverride(path: string, remove: () => Promise<boolean>) {
		const authority = writeOrder.current;
		while (authority.promptDeletion) await authority.promptDeletion;
		const settled = settingsCompletion();
		authority.promptDeletion = settled.promise;
		try {
			if (!await remove()) return "delete-failed" as const;
			authority.deletedPrompts.set(path, authority.issued);
			const stored = authority.record;
			if (stored?.agent?.prompts?.[path] !== undefined) {
				const patched = { ...stored, agent: composePromptSwitch(stored.agent, path, false) };
				authority.record = patched;
				for (const apply of authority.listeners) apply(patched, authority.fileAccessError ?? null);
			}
			return "deleted" as const;
		} finally {
			authority.promptDeletion = undefined;
			settled.resolve();
		}
	}

	const frame = (
		<div
			tabIndex={-1}
			role="dialog"
			aria-modal="true"
			aria-label={t("settings.settings")}
			data-testid="settings-dialog"
			className="settings-dialog-pop flex h-[620px] max-h-[85vh] w-[920px] max-w-[90vw] max-sm:h-[92dvh] max-sm:max-h-[92dvh] max-sm:max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-md border border-border bg-card shadow-xl"
			onClick={(e) => e.stopPropagation()}
		>
			{/* Header — the app's quiet CMU title language. */}
			<header className="flex h-15 shrink-0 items-center gap-3 border-b border-border px-5">
				<h2 className="font-title text-2xl tracking-tight">{t("settings.settings")}</h2>
				<Hint
						// Esc closes through the shared interaction owner.
						label={t("settings.close")}
						binding="escape"
						side="left"
					>
						<button
					type="button"
					aria-label={t("settings.closeSettings")}
					data-testid="settings-close"
					className="ml-auto size-7 rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					onClick={onClose}
				>
					<svg
						viewBox="0 0 16 16"
						className="mx-auto size-3.5"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.5"
					>
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
					</Hint>
			</header>

			<div className="flex min-h-0 flex-1 max-sm:flex-col">
				{/* Left nav — mono labels and theme-inherited decorative icons,
					    active = bg-accent. */}
				<nav
					aria-label={t("settings.sections")}
					data-testid="settings-nav"
					className="flex min-h-0 w-48 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-2 max-sm:w-full max-sm:flex-row max-sm:overflow-x-auto max-sm:border-r-0 max-sm:border-b"
				>
					{navSections.map((s, index) => (
						<div key={s.id} className="shrink-0">
							{index === SECTIONS.length && <hr className="my-2 border-border" />}
							<button
								type="button"
								data-testid={`settings-nav-${s.id}`}
								aria-current={selected === s.id}
								className={`flex w-full items-center gap-2 break-words rounded-sm px-3 py-1.5 text-left font-ui text-sm transition-colors ${
									selected === s.id
										? "bg-accent text-foreground"
										: "text-muted-foreground hover:bg-accent hover:text-foreground"
								}`}
								onClick={() => setActive(s.id)}
							>
								{s.icon && <s.icon aria-hidden="true" focusable="false" className="size-3.5 shrink-0" />}
								<span className="min-w-0">{s.label}</span>
							</button>
							{s.id === "plugins" && <hr className="my-2 border-border" />}
						</div>
					))}
				</nav>

				<div
					onScroll={(event) => closeMenusOnScroll(event.currentTarget)}
					className="min-w-0 flex-1 overflow-y-auto"
					data-testid="settings-content"
				>
					{error && !activePluginId && selected !== "plugins" && selected !== "core-plugins" && (
						<p
							role="alert"
							className="m-4 rounded-sm border border-error/40 px-3 py-2 text-xs text-error"
							data-testid="settings-error"
						>
							{error}
						</p>
					)}
					{selected === "plugins" || selected === "core-plugins" ? <PluginsSection origin={selected === "core-plugins" ? "core" : "community"} onOpenSettings={pluginId => setActive(`plugin:${pluginId}`)} />
						: activePlugin ? <PluginSettingsPage key={`${activePlugin.info.id}/${activePlugin.info.revision}`} plugin={activePlugin} />
							: activePluginId !== null ? <p role="status" className="px-6 py-5 text-xs text-muted-foreground">{t("upstream.pluginsLoading")}</p>
								: record === undefined ? (
						<p className="px-6 py-5 text-xs text-muted-foreground/70">
							{t("settings.loadingSettings")}</p>
					) : record === null ? (
						<p className="px-6 py-5 text-xs text-muted-foreground/70">
							{t("settings.settingsFailed")}</p>
					) : (
						<div>
							{active === "general" && (
								<SettingsSection
									title={t("settings.general")}
									testid="section-general"
								>
									<UpdateSettings
										autoUpdate={record.general?.autoUpdate ?? true}
										onAutoUpdateChange={(on) =>
											void write("general", { ...record.general, autoUpdate: on })
										}
									/>
									<DevicePairingSection />
									<FeedbackEntry />
								</SettingsSection>
							)}
							{active === "keys" && (
								<SettingsSection title={t("settings.providers")} testid="section-keys">
									<KeysSection initialRow={initialRow ?? undefined} />
								</SettingsSection>
							)}
							{active === "agent" && (
								<SettingsSection
									title={t("settings.agent")}
									testid="section-agent"
								>
									<AgentSection
										agent={record.agent}
										fileAccessError={fileAccessError}
										models={record.models}
										graph={record.graph}
										compaction={record.compaction}
										onModelsChange={(next: ModelsSettings) =>
											void write("models", next)
										}
										onSectionChange={(next, confirms) =>
											write("agent", next, confirms && (stored => confirms(stored.agent ?? {})))
										}
										onDeletePromptOverride={deletePromptOverride}
										onCompactionChange={(next: CompactionSettings) =>
											write("compaction", next)
										}
									/>
								</SettingsSection>
							)}
							{active === "appearance" && (
								<SettingsSection
									title={t("settings.appearance")}
									testid="section-appearance"
								>
									<AppearanceSection
										appearance={record.appearance}
										onSectionChange={(next: AppearanceSettings) =>
											write("appearance", next)
										}
										onThemeChange={(request) => write("appearance", {}, undefined, request)}
									/>
								</SettingsSection>
							)}
							{active === "voice" && (
								<SettingsSection title={t("voice.title")} testid="section-voice">
									<VoiceSection />
								</SettingsSection>
							)}
							{/* [review] */}
							{active === "profile" && <ProfileSection />}
							{active === "graph" && (
								<SettingsSection
									title={t("settings.graph")}
									testid="section-graph"
								>
									<GraphSection
										graph={record.graph}
										onSectionChange={(next: GraphSettings) =>
											write("graph", next)
										}
									/>
								</SettingsSection>
							)}
							{active === "keyboard" && (
								<SettingsSection
									title={t("settings.keyboard")}
									hint={t("settings.localStorage")}
									testid="section-keyboard"
								>
									<KeyboardSection />
								</SettingsSection>
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	);
	return renderFrame ? renderFrame(frame) : frame;
}
