"use client";

import { useT, useI18n, type Language, englishT, type T, type TranslationKey } from "@/lib/i18n";
/**
 * The Appearance + Graph sections (thin settings wave).
 *
 * Appearance controls resolve against the factory in the provider; writes
 * PUT the whole appearance section and hand the delta back so the CSS
 * variables move IMMEDIATELY (the section's whole point — it must DO
 * something). Theme wave (2026-11-04): the theme grid (./theme-cards.tsx)
 * sits on top and sets every color; the "Colors" block below holds one
 * hex override per theme color (empty = the theme's), kept across theme
 * switches; "Typography" holds the type knobs. Hex inputs commit on
 * blur/Enter.
 *
 * Graph graying (owner, 2026-09-20) follows the graph viewer's render-panel
 * convention: the whole row dims when a parent is off (stored values
 * persist but resolve inert — the switch shows stored, the dim effective).
 *
 * Reading font (appearance wave, 2026-09-26, owner ruling): a searchable
 * dropdown of the user's INSTALLED fonts (FontMenuList over model-menu's
 * machine) fed by window.queryLocalFonts() in the desktop shell — the
 * enumeration is click-bound (the API requires user activation), deduped
 * to unique families, the factory family excluded (the DEFAULT row is
 * it). In a plain dev browser the API is absent → a small curated list
 * + a footer that says exactly that — never a fabricated system list.
 * The custom-family input inside the menu is the manual escape path.
 * Empty/unset keeps meaning Source Sans 3.
 *
 * Overrides live in two homes by design: `background` and
 * `mdRendering.boldColor/italicColor` keep their pre-theme keys (existing
 * records keep their colors); the other nine sit in `colors`. core/
 * themes.ts effectiveColors is the one place they merge.
 */

import { useEffect, useRef, useState } from "react";
import { applyExpandByDefault } from "@/components/disclosure-store";
import { isHexColor } from "@/src/core/settings";
import {
	clamp,
	EXTRACTION_CHUNK_TOKENS_FLOOR,
	HEADING_WEIGHT_RANGE,
	PROSE_FONT_RANGE,
	TRANSCRIPT_WIDTH_RANGE,
	UI_SCALE_RANGE,
	resolveSettings,
	THEME_COLOR_KEYS,
	type AppearanceSettings,
	type GraphSettings,
	type ThemeColorKey,
} from "@/src/core";
import { MenuShell } from "@/components/menu-shell";
import { useInteractionLayers } from "@/components/interaction-layers";
import { Hint } from "@/components/ui/hint";
import { BUNDLED_READING_FONTS, useAppearance } from "./appearance.tsx";
import { FontMenuList } from "./model-menu";
import { ThemeCards } from "./theme-cards.tsx";
import { CommitInput, SettingsMenuTrigger, SettingsRow, ThinSelect, Toggle } from "./controls.tsx";

/** The slider position past the last width step: Full (no cap). */
const TRANSCRIPT_FULL_POSITION = TRANSCRIPT_WIDTH_RANGE[1] + 1;

/** The transcript width's label: px at the root's 16px rem, or Full.
 *  Exported for tests. */
export function transcriptWidthLabel(rem: number | null, t: T = englishT): string {
	return rem === null ? t("upstream.transcriptFull") : `${rem * 16}px`;
}

/**
 * Transcript width: a slider whose last position is Full. The thumb moves
 * a local draft while dragging; the section PUT happens once, on the
 * native `change` (release / keyboard step) — not one write per tick.
 */
function TranscriptWidthSlider({ value, onCommit }: { value: number | null; onCommit: (rem: number | null) => void }) {
	const t = useT();
	const position = value ?? TRANSCRIPT_FULL_POSITION;
	const [draft, setDraft] = useState(position);
	const inputRef = useRef<HTMLInputElement>(null);
	const commitRef = useRef(onCommit);
	commitRef.current = onCommit;
	useEffect(() => setDraft(position), [position]);
	useEffect(() => {
		const input = inputRef.current;
		if (!input) return;
		const onChange = () => {
			const next = Number(input.value);
			commitRef.current(next >= TRANSCRIPT_FULL_POSITION ? null : next);
		};
		input.addEventListener("change", onChange);
		return () => input.removeEventListener("change", onChange);
	}, []);
	const draftRem = draft >= TRANSCRIPT_FULL_POSITION ? null : draft;
	return (
		<span className="flex items-center gap-2">
			<input
				ref={inputRef}
				type="range"
				aria-label={t("upstream.transcriptWidth")}
				aria-valuetext={transcriptWidthLabel(draftRem, t)}
				data-testid="input-transcript-width"
				min={TRANSCRIPT_WIDTH_RANGE[0]}
				max={TRANSCRIPT_FULL_POSITION}
				step={1}
				value={draft}
				onChange={(e) => setDraft(Number(e.target.value))}
				className="h-1.5 w-40 accent-primary"
			/>
			<span data-testid="transcript-width-value" className="w-12 text-right text-[11px] tabular-nums text-muted-foreground">{transcriptWidthLabel(draftRem, t)}</span>
		</span>
	);
}

/** The factory reading family — the DEFAULT row's identity (unset =
 *  this). Exported for tests. */
export const DEFAULT_READING_FONT = "Barlow";

/** The dev-browser fallback list (queryLocalFonts is absent there):
 *  the app's own knowns plus a handful of ubiquitous macOS families,
 *  honestly LABELED as common — never presented as the system's real
 *  list. The factory family is absent: the DEFAULT row is it. Exported
 *  for tests. */
export const CURATED_FALLBACK_FONTS: readonly string[] = [
	"Arial",
	"CMU Serif",
	"Courier New",
	"Georgia",
	"Helvetica",
	"Helvetica Neue",
	"JetBrains Mono",
	"Menlo",
	"Times New Roman",
	"Trebuchet MS",
	"Verdana",
];

/** window.queryLocalFonts' shape as this section consumes it (family is
 *  the only field used; the API returns one FontData per FACE — the
 *  caller dedupes). */
type LocalFontsApi = () => Promise<Array<{ family: string }>>;

/** The Local Font Access seam — read lazily (SSR has no window, and
 *  render-time access would evaluate the API on the server). */
function localFontsApi(): LocalFontsApi | null {
	if (typeof window === "undefined") return null;
	return (window as unknown as { queryLocalFonts?: LocalFontsApi }).queryLocalFonts ?? null;
}

/** Compose the reading-font pick: null (or blank) = the factory
 *  Source Sans 3; otherwise the family verbatim (trimmed — the
 *  sanitizer trims again server-side). Pure — exported for tests. */
export function composeFontFamily(
	appearance: AppearanceSettings | undefined,
	family: string | null,
): AppearanceSettings {
	const value = family?.trim() ?? "";
	return { ...appearance, fontFamily: value === "" ? null : value };
}

/** The Colors grid's labels and the one hint that explains a key. */
const COLOR_LABELS: Record<ThemeColorKey, { label: TranslationKey; note?: TranslationKey }> = {
	background: { label: "upstream.colorBackground" },
	accent: { label: "upstream.colorAccent", note: "upstream.colorAccentNote" },
	surface: { label: "upstream.colorSurface", note: "upstream.colorSurfaceNote" },
	bold: { label: "upstream.colorBold" },
	border: { label: "upstream.colorBorder" },
	italic: { label: "upstream.colorItalic" },
	text: { label: "upstream.colorText" },
	code: { label: "upstream.colorCode" },
	textMuted: { label: "upstream.colorMuted" },
	error: { label: "upstream.colorError" },
	success: { label: "upstream.colorSuccess" },
	warning: { label: "upstream.colorWarning" },
};

/** The legacy test ids of the three pre-theme rows (kept stable). */
const LEGACY_TESTIDS: Partial<Record<ThemeColorKey, string>> = {
	background: "input-background",
	bold: "input-bold-color",
	italic: "input-italic-color",
};

/** The stored override for one theme color ("" = none). Pure — exported
 *  for tests. */
export function colorOverride(appearance: AppearanceSettings | undefined, key: ThemeColorKey): string {
	if (key === "background") return appearance?.background ?? "";
	if (key === "bold") return appearance?.mdRendering?.boldColor ?? "";
	if (key === "italic") return appearance?.mdRendering?.italicColor ?? "";
	return appearance?.colors?.[key] ?? "";
}

/** Compose one override into the section ("" = back to the theme's).
 *  Every other field rides along untouched. Pure — exported for tests. */
export function composeColorOverride(
	appearance: AppearanceSettings | undefined,
	key: ThemeColorKey,
	value: string,
): AppearanceSettings {
	const v = value === "" ? null : value;
	if (key === "background") return { ...appearance, background: v };
	if (key === "bold") return { ...appearance, mdRendering: { ...appearance?.mdRendering, boldColor: v } };
	if (key === "italic") return { ...appearance, mdRendering: { ...appearance?.mdRendering, italicColor: v } };
	const colors = { ...appearance?.colors };
	if (v === null) delete colors[key];
	else colors[key] = v;
	return { ...appearance, colors };
}

/** "Reset all": every color back to the theme's; type knobs untouched. */
export function clearColorOverrides(appearance: AppearanceSettings | undefined): AppearanceSettings {
	const { background: _bg, colors: _colors, ...rest } = appearance ?? {};
	const md = appearance?.mdRendering;
	if (!md) return rest;
	const { boldColor: _b, italicColor: _i, ...mdRest } = md;
	return { ...rest, mdRendering: mdRest };
}

function ColorOverrideRow({
	colorKey,
	value,
	themeColor,
	effective,
	onCommit,
}: {
	colorKey: ThemeColorKey;
	value: string;
	themeColor: string;
	effective: string;
	onCommit: (next: string) => boolean | Promise<boolean>;
}) {
	const t = useT();
	const [invalid, setInvalid] = useState(false);
	const copy = COLOR_LABELS[colorKey];
	const label = t(copy.label);
	const empty = t("upstream.colorEmpty", { themeColor });
	return (
		<SettingsRow label={label} hint={copy.note ? `${t(copy.note)} · ${empty}` : empty} testid={`row-color-${colorKey}`}>
			<span className="flex items-center gap-2">
				<span
					aria-hidden
					data-testid={`swatch-${colorKey}`}
					className="size-4 shrink-0 rounded-sm border border-border"
					style={{ background: effective }}
				/>
				<CommitInput
					value={value}
					placeholder={themeColor}
					ariaLabel={t("upstream.colorHex", { value1: label.toLowerCase() })}
					testid={LEGACY_TESTIDS[colorKey] ?? `input-color-${colorKey}`}
					onCommit={(next) => {
						const rejected = colorKey === "background" && next !== "" && !isHexColor(next);
						setInvalid(rejected);
						return rejected ? false : onCommit(next);
					}}
				/>
				{invalid && <span role="alert" className="text-xs text-error">{t("upstream.colorUnknown")}</span>}
			</span>
		</SettingsRow>
	);
}

export function AppearanceSection({
	appearance,
	onSectionChange,
	onThemeChange,
}: {
	/** The record's appearance delta (absent = factory). */
	appearance: AppearanceSettings | undefined;
	/** PUT the whole appearance section; the page re-applies on success. */
	onSectionChange: (next: AppearanceSettings) => boolean | Promise<boolean>;
	onThemeChange?: (request: () => Promise<Response>) => Promise<boolean>;
}) {
	const t = useT();
	const { appearance: resolved, activeTheme, colors, themes, trashedThemes, refreshThemes } = useAppearance();
	const { setLanguage } = useI18n();
	const md = appearance?.mdRendering;

	// The font dropdown's open state + its enumeration cache. undefined =
	// not enumerated yet (desktop: click-bound queryLocalFonts pending);
	// null = enumeration UNAVAILABLE (the API is absent in a plain
	// browser, rejected, or resolved EMPTY — Electron 44's local-fonts
	// grant passes and the enumeration still yields zero fonts,
	// reproduced 2026-09-26) → the curated fallback; a list = the deduped
	// families. enumEmpty distinguishes WHY it fell back, for the footer.
	const [fontMenuOpen, setFontMenuOpen] = useState(false);
	const [localFonts, setLocalFonts] = useState<string[] | null | undefined>(undefined);
	const [enumEmpty, setEnumEmpty] = useState(false);
	const menuAnchorRef = useRef<HTMLSpanElement>(null);
	const interactions = useInteractionLayers();

	// The enumeration runs INSIDE the trigger click — queryLocalFonts
	// requires user activation, so it cannot be a mount effect. First
	// open only: the families are cached for the section's life (font
	// installs mid-dialog are not a case); ANY unavailable enumeration
	// (absent / rejected / empty) falls back to the curated list rather
	// than an empty picker.
	const openFontMenu = () => {
		setFontMenuOpen((open) => {
			if (!open && localFonts === undefined) {
				const api = localFontsApi();
				if (api === null) {
					setLocalFonts(null);
					setEnumEmpty(false);
				} else {
					void api()
						.then((fonts) => {
							const installed = fonts.map((f) => f.family);
							// The bundled families join the installed ones (they
							// render whether or not the OS has them), but only
							// when the OS list was actually read.
							const families = [...new Set(installed.length ? [...installed, ...Object.keys(BUNDLED_READING_FONTS)] : [])]
								.filter((f) => f !== DEFAULT_READING_FONT)
								.sort((a, b) => a.localeCompare(b));
							if (families.length === 0) {
								// Resolved-but-empty: not a failure the catch sees —
								// an honest unavailable (this Electron 44 build
								// enumerates nothing even granted).
								setLocalFonts(null);
								setEnumEmpty(true);
							} else {
								setLocalFonts(families);
							}
						})
						.catch(() => {
							setLocalFonts(null);
							setEnumEmpty(false);
						});
				}
			}
			return !open;
		});
	};

	const pickFont = (family: string | null) => {
		setFontMenuOpen(false);
		onSectionChange(composeFontFamily(appearance, family));
	};

	// The dropdown contract (agent-section's, mirrored): any click
	// outside the open menu — or an Esc — closes it. Esc is CLAIMED with
	// stopPropagation so the settings dialog behind does NOT also close.
	useEffect(() => {
		if (!fontMenuOpen) return;
		const onPointerDown = (e: PointerEvent) => {
			if (!interactions.isElementEligible(document.querySelector<HTMLElement>('[data-testid="font-menu"]'))) return;
			const target = e.target as Node;
			if (menuAnchorRef.current?.contains(target)) return;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			if (target instanceof Element && target.closest('[role="dialog"]')) {
				setFontMenuOpen(false);
			}
			// else: outside the dialog — the dialog's own close handles it.
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [fontMenuOpen, interactions]);

	return (
		<>
			<SettingsRow label={t("settings.language")} testid="row-language">
				<ThinSelect value={appearance?.language ?? "auto"} ariaLabel={t("settings.language")} testid="select-language" onChange={(value) => {
					const language = value as Language;
					setLanguage(language);
					onSectionChange({ ...appearance, language });
				}}>
					<option value="auto">{t("settings.automatic")}</option>
					<option value="en">English</option>
					<option value="zh-CN">简体中文</option>
				</ThinSelect>
			</SettingsRow>
			<SettingsRow label={t("settings.mode")} testid="row-mode">
				<ThinSelect value={resolved.mode} ariaLabel={t("settings.modeAccessible")} onChange={(mode) => onSectionChange({ ...appearance, theme: undefined, mode: mode as "dark" | "light" | "system" })} testid="select-mode">
					<option value="system">{t("settings.automatic")}</option>
					<option value="dark">{t("settings.dark")}</option>
					<option value="light">{t("common.lightMode")}</option>
				</ThinSelect>
			</SettingsRow>
			<SettingsRow label={t("common.interfaceScale")} hint={`${appearance?.uiScale ?? 100}%`} testid="row-ui-scale">
				<CommitInput
					type="number"
					value={String(appearance?.uiScale ?? "")}
					placeholder="100"
					ariaLabel={t("common.interfaceScale")}
					testid="input-ui-scale"
					onCommit={(v) => onSectionChange({ ...appearance, uiScale: v === "" ? undefined : clamp(Math.round(Number(v)), ...UI_SCALE_RANGE) })}
				/>
			</SettingsRow>
			<ThemeCards
				themes={themes}
				trashed={trashedThemes}
				active={activeTheme}
				appearance={appearance}
				onSelect={(id) => onSectionChange({ ...appearance, theme: id })}
				onImported={refreshThemes}
				onMutate={onThemeChange && (async (request) => {
					if (!await onThemeChange(request)) return false;
					await refreshThemes();
					return true;
				})}
			/>
			<div data-testid="group-colors" className="mt-5 flex flex-col gap-2">
				<div className="flex items-end justify-between gap-4">
					<p className="text-xs uppercase tracking-widest text-muted-foreground">
						{t("upstream.colors")}{" "}
						<span className="normal-case tracking-normal text-muted-foreground/70">
							{t("upstream.colorOverrides")}
						</span>
					</p>
					<button
						type="button"
						data-testid="colors-reset"
						onClick={() => onSectionChange(clearColorOverrides(appearance))}
						className="h-6 shrink-0 rounded-sm px-2 font-ui text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						{t("upstream.resetColors")}
					</button>
				</div>
				<div className="grid grid-cols-2 gap-x-10 gap-y-2">
					{THEME_COLOR_KEYS.map((key) => (
						<ColorOverrideRow
							key={key}
							colorKey={key}
							value={colorOverride(appearance, key)}
							themeColor={activeTheme.colors[key]}
							effective={colors[key]}
							onCommit={(v) => onSectionChange(composeColorOverride(appearance, key, v))}
						/>
					))}
				</div>
			</div>
			<p className="mt-5 mb-2 text-xs uppercase tracking-widest text-muted-foreground">{t("upstream.typography")}</p>
			<SettingsRow
				label={t("settings.readingFont")}
				hint={t("settings.emptyDefault", { value: DEFAULT_READING_FONT })}
				testid="row-font"
			>
				<span ref={fontMenuOpen ? menuAnchorRef : undefined} className="relative flex items-center gap-2">
					{/* The shared Agent/Appearance collapsed-menu trigger.
					    The tooltip rides the CLOSED button ONLY
					    (owner ruling 2026-09-26: never while
					    the dropdown is out — it popped over the open
					    menu when the wrap covered the whole anchor
					    span). */}
					{(() => {
						const triggerButton = (
							<SettingsMenuTrigger
								value={appearance?.fontFamily || DEFAULT_READING_FONT}
								aria-label={t("settings.readingFont")}
								aria-expanded={fontMenuOpen}
								data-testid="font-trigger"
								onClick={openFontMenu}
								className="min-w-20"
							/>
						);
						return fontMenuOpen ? (
							triggerButton
						) : (
							<Hint label={t("settings.chooseFont")} side="left">
								{triggerButton}
							</Hint>
						);
					})()}
					{fontMenuOpen && (
						<MenuShell
							preferredSide="down"
							anchorTestid="font-trigger"
							testid="font-menu"
							onClose={() => { setFontMenuOpen(false); return "closed"; }}
							menuClass="flex w-[18rem] flex-col gap-0.5 rounded-xl border border-border bg-card p-2 text-xs shadow-xl"
						>
							<FontMenuList
								families={localFonts === undefined ? undefined : (localFonts ?? [...CURATED_FALLBACK_FONTS])}
								effectiveFamily={appearance?.fontFamily ?? null}
								onPick={pickFont}
								footer={
									localFonts === undefined
										? undefined
										: localFonts === null
											? enumEmpty
												? t("settings.commonFontsFailed")
												: t("settings.commonFontsDesktop")
											: t("settings.installedFonts")
								}
							/>
						</MenuShell>
					)}
				</span>
			</SettingsRow>
			<SettingsRow label={t("settings.readingFontSize")} hint={`${resolved.proseFontSize}px`} testid="row-prose-size">
				<CommitInput
					type="number"
					value={String(appearance?.proseFontSize ?? "")}
					placeholder="16"
					ariaLabel={t("settings.proseFontSize")}
					testid="input-prose-size"
					onCommit={(v) => {
						// Empty = factory default (owner, fix wave): omit the key so the record
						// UNSETS and the field stays empty (absence, not null, is the
						// unset for numbers). Number("") is 0, so the old clamp wrote 12.
						if (v === "") {
							return onSectionChange({ ...appearance, proseFontSize: undefined });
						}
						const n = Number(v);
						if (!Number.isFinite(n)) return false; // bad input: no write, factory stays
						return onSectionChange({ ...appearance, proseFontSize: clamp(Math.round(n), ...PROSE_FONT_RANGE) });
					}}
				/>
			</SettingsRow>
			<SettingsRow label={t("upstream.codeLigatures")} testid="row-code-ligatures">
				<Toggle
					checked={resolved.codeLigatures}
					label={t("upstream.codeLigatures")}
					onChange={(on) => onSectionChange({ ...appearance, codeLigatures: on })}
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.serifNames")} testid="row-session-serif">
				<Toggle
					checked={resolved.sessionNameSerif}
					label={t("settings.serifNamesAccessible")}
					onChange={(on) => onSectionChange({ ...appearance, sessionNameSerif: on })}
				/>
			</SettingsRow>
			<SettingsRow label={t("upstream.compactSessions")} testid="row-compact-session-list">
				<Toggle
					checked={resolved.compactSessionList}
					label={t("upstream.compactSessions")}
					onChange={(on) => onSectionChange({ ...appearance, compactSessionList: on })}
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.headingWeight")} hint={`${resolved.mdRendering.headingWeight}`} testid="row-heading-weight">
				<CommitInput
					type="number"
					value={String(md?.headingWeight ?? "")}
					placeholder="900"
					ariaLabel={t("settings.headingWeightAccessible")}
					testid="input-heading-weight"
					onCommit={(v) => {
						// Empty = factory default (owner, fix wave): Number("") is 0, so
						// Absence is the unset representation — the old clamp wrote 100.
						if (v === "") {
							return onSectionChange({ ...appearance, mdRendering: { ...md, headingWeight: undefined } });
						}
						const n = Number(v);
						if (!Number.isFinite(n)) return false;
						return onSectionChange({
							...appearance,
							mdRendering: { ...md, headingWeight: clamp(Math.round(n), ...HEADING_WEIGHT_RANGE) },
						});
					}}
				/>
			</SettingsRow>
			<SettingsRow label={t("upstream.transcriptWidth")} testid="row-transcript-width">
				<TranscriptWidthSlider
					value={resolved.transcriptMaxWidth}
					// Full = absence (the unset representation for numbers).
					onCommit={(rem) => { void onSectionChange({ ...appearance, transcriptMaxWidth: rem ?? undefined }); }}
				/>
			</SettingsRow>
			<SettingsRow label={t("upstream.adaptQuestions")} testid="row-adaptive-questions">
				<Toggle
					checked={resolved.adaptiveQuestions}
					label={t("upstream.adaptQuestions")}
					onChange={(on) => onSectionChange({ ...appearance, adaptiveQuestions: on })}
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.expandWhyByDefault")} testid="row-expand-why">
				<Toggle
					checked={resolved.expandByDefault.why}
					label={t("settings.expandWhyByDefault")}
					onChange={(on) => {
						applyExpandByDefault("why", on);
						return onSectionChange({
							...appearance,
							expandByDefault: { ...appearance?.expandByDefault, why: on },
						});
					}}
				/>
			</SettingsRow>
			<div className="mt-6 flex justify-end">
				<button
					type="button"
					data-testid="appearance-reset"
					onClick={() => onSectionChange({ language: appearance?.language })}
					className="lh-button"
				>
					{t("upstream.resetAppearance")}
				</button>
			</div>
		</>
	);
}

export function GraphSection({
	graph,
	onSectionChange,
}: {
	graph: GraphSettings | undefined;
	onSectionChange: (next: GraphSettings) => boolean | Promise<boolean>;
}) {
	const t = useT();
	// Wave 7 collapse (owner ruling 2026-09-23): the section is the MASTER
	// SWITCH — the embedding/clustering/labeling rungs are gone; clustering
	// is the free birth-session partition derived on read, labels ARE session
	// names. The chunk budget (2026-10-02) joined it as the section's second
	// and only other control: it denominates the coverage ring AND gates the
	// auto-extraction trigger (turn settle ≥ budget fires the run).
	//
	// Resolved through the SAME core resolver the server's effective
	// settings use (one source of truth, the 4096-fallback fix 2026-10-02):
	// the hint and placeholder report exactly the number the trigger waits
	// for — never a second hand-rolled default.
	const resolved = resolveSettings(graph === undefined ? null : { version: 1, graph }).graph;
	return (
		<>
			{/* EXTRACTION (renamed, owner 2026-10-06): this switch is the DATA
			    channel — the pipeline, the auditor, the prober's graph tools. It
			    was born labeled "Graph" and that label lied once the rendering
			    switch below arrived: off ≠ no graph, off = the graph stops
			    growing. The testid keeps the old name's shape (row-enabled) so
			    this stays one rename, not a test re-pin. */}
			<SettingsRow label={t("settings.propositionLanguage")} hint={t("settings.propositionLanguageHint")} testid="graph-row-proposition-language">
				<ThinSelect value={graph?.propositionLanguage ?? "auto"} ariaLabel={t("settings.propositionLanguage")} testid="select-proposition-language" onChange={(value) => onSectionChange({ ...graph, propositionLanguage: value as "auto" | "source" | "en" | "zh-CN" })}>
					<option value="auto">{t("settings.languageFollowUi")}</option>
					<option value="zh-CN">简体中文</option>
					<option value="en">English</option>
					<option value="source">{t("settings.languageSource")}</option>
				</ThinSelect>
			</SettingsRow>
			<SettingsRow label={t("settings.extraction")} hint={t("settings.extractionHint")} testid="graph-row-enabled">
				<Toggle
					checked={graph?.enabled ?? true}
					label={t("settings.extractionEnabled")}
					onChange={(on) =>
						// Compose, never replace-whole (the section PUT is, but the
					// row must not drop its sibling field — fixed with the budget
					// row's arrival: the old { enabled: on } wiped a stored budget).
						onSectionChange({ ...graph, enabled: on })
					}
				/>
			</SettingsRow>
			{/* GRAPH RENDERING (owner, 2026-10-06 — the release graph-controls
			    round): display-only. Off = the home shows the chains view
			    instead of the canvas. The ledgers, the pipeline, everything
			    data keeps working — that is the extraction switch above. */}
			<SettingsRow label={t("settings.rendering")} hint={t("settings.renderingHint")} testid="graph-row-rendering">
				<Toggle
					checked={graph?.rendering ?? true}
					label={t("settings.renderingEnabled")}
					onChange={(on) => onSectionChange({ ...graph, rendering: on })}
				/>
			</SettingsRow>
			<SettingsRow
				label={t("settings.extractionBudget")}
				hint={`${resolved.extractionChunkTokens} tok`}
				testid="graph-row-chunk-tokens"
			>
				<CommitInput
					type="number"
					value={String(graph?.extractionChunkTokens ?? "")}
					placeholder={String(resolved.extractionChunkTokens)}
					ariaLabel={t("settings.extractionBudgetAccessible")}
					testid="input-chunk-tokens"
					onCommit={(v) => {
						// Empty = factory default (the fix-wave discipline): absence is
						// the unset for numbers — Number("") is 0, so clamping would
						// write the floor instead of unsetting.
						if (v === "") {
							return onSectionChange({ ...graph, extractionChunkTokens: undefined });
						}
						const n = Number(v);
						if (!Number.isFinite(n)) return false; // bad input: no write
						// Mirror the server sanitize exactly: floor only (cost
						// protection), no ceiling — a big budget is the user's call.
						return onSectionChange({
							...graph,
							extractionChunkTokens: clamp(Math.floor(n), EXTRACTION_CHUNK_TOKENS_FLOOR),
						});
					}}
				/>
			</SettingsRow>
		</>
	);
}