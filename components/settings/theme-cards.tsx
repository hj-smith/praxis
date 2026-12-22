"use client";
import { useI18n } from "@/lib/i18n";

/**
 * THE THEME PICKER (theme wave, 2026-11-04): a grid of theme cards — the
 * presets, then the imported customs, then the dashed "Import JSON" card —
 * under a header that names the active theme and offers "Export JSON".
 *
 * Each card previews its theme with literal colors (never the page's live
 * tokens): an "Aa ai" sample on the theme background (text + accent ink)
 * and four dots — surface, accent, error, success. Picking a card only
 * changes `appearance.theme`; overrides ride along untouched. Imports POST
 * the file's JSON to /api/themes (the server validates; its error shows in
 * the import card). Export downloads the ACTIVE theme with every override
 * applied — re-importing it reproduces what is on screen.
 */

import { useRef, useState } from "react";
import { CheckIcon, DownloadIcon, PencilIcon, PlusIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { sourceResponseError } from "@/components/source-directory";
import { exportThemeFile, THEME_COLOR_KEYS, type AppearanceSettings, type Theme, type ThemeFile } from "@/src/core";

const COLOR_LABELS = {
	background: "upstream.colorBackground", accent: "upstream.colorAccent", surface: "upstream.colorSurface",
	bold: "upstream.colorBold", border: "upstream.colorBorder", italic: "upstream.colorItalic",
	text: "upstream.colorText", code: "upstream.colorCode", textMuted: "upstream.colorMuted",
	error: "upstream.colorError", success: "upstream.colorSuccess", warning: "upstream.colorWarning",
} as const;

function inputColor(hex: string) {
	return hex.length === 4 ? hex.replace(/[^#]/g, (digit) => digit + digit) : hex;
}

/** The selected card's frame: a 2px gap in the dialog surface, then a 1px
 *  ring in the theme accent (the check by the name does the rest). */
const SELECTED_FRAME = "shadow-[0_0_0_2px_var(--card),0_0_0_3px_var(--lh-accent)]";

function Dot({ color, edge }: { color: string; edge?: string }) {
	return (
		<span
			aria-hidden
			className="size-3 rounded-full"
			style={{ background: color, ...(edge ? { border: `1px solid ${edge}` } : {}) }}
		/>
	);
}

/** The literal-color miniature: never reads the page tokens. */
function Preview({ theme }: { theme: Theme }) {
	const { t } = useI18n();
	const c = theme.colors;
	return (
		<span
			aria-hidden
			className="flex h-11 items-center justify-between rounded-md border px-3"
			style={{ background: c.background, borderColor: c.border }}
		>
			<span className="font-prose text-xl font-semibold" style={{ color: c.text }}>
				{t("upstream.themePreviewAa")} <i className="font-normal" style={{ color: c.accent }}>{t("upstream.themePreviewAi")}</i>
			</span>
			<span className="flex gap-1.5">
				<Dot color={c.surface} edge={c.border} />
				<Dot color={c.accent} />
				<Dot color={c.error} />
				<Dot color={c.success} />
			</span>
		</span>
	);
}

/** Save a JSON file through a transient object URL (browser + Electron). */
function downloadJson(filename: string, data: unknown) {
	const url = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, "\t")}\n`], { type: "application/json" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

/** The Theme row of Settings → Appearance (see the file header). */
export function ThemeCards({
	themes,
	trashed,
	active,
	appearance,
	onSelect,
	onImported,
	onMutate,
}: {
	/** Presets, then customs (the provider's catalog). */
	themes: readonly Theme[];
	trashed: readonly Theme[];
	/** The active theme — its card is pressed. */
	active: Theme;
	/** The record delta — the export applies its overrides. */
	appearance: AppearanceSettings | undefined;
	onSelect: (id: string) => void;
	onImported: () => Promise<void>;
	onMutate?: (request: () => Promise<Response>) => Promise<boolean>;
}) {
	const { t, locale } = useI18n();
	const zh = locale === "zh-CN";
	const editLabel = zh ? "编辑主题" : "Edit theme";
	const newLabel = zh ? "新建主题" : "New theme";
	const modeLabel = (mode: Theme["mode"]) => t(mode === "light" ? "upstream.themeLight" : "upstream.themeDark");
	const themeName = (theme: Theme) => {
		if (!theme.builtin) return theme.name;
		if (theme.id === "default") return t("upstream.themePresetDefault");
		if (theme.id === "ivory") return t("upstream.themePresetIvory");
		if (theme.id === "praxis-dark") return t("upstream.themePresetPraxisDark");
		if (theme.id === "pastel") return t("upstream.themePresetPastel");
		return theme.name;
	};
	const fileRef = useRef<HTMLInputElement>(null);
	const [importError, setImportError] = useState<string | null>(null);
	const [themeError, setThemeError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [showTrash, setShowTrash] = useState(false);
	const [editor, setEditor] = useState<(ThemeFile & { id?: string; builtin?: boolean })>();

	const create = async (body: unknown) => {
		const res = await fetch("/api/themes", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const out = (await res.json().catch(() => ({}))) as { theme?: Theme; error?: string };
		if (!res.ok || !out.theme) throw new Error(out.error ?? t("upstream.themeImportStatus", { value1: res.status }));
		await onImported();
		return out.theme;
	};

	const importFile = async (file: File) => {
		setImportError(null);
		let body: unknown;
		try {
			body = JSON.parse(await file.text());
		} catch {
			setImportError(t("upstream.themeInvalid", { value1: file.name }));
			return;
		}
		setBusy(true);
		try {
			await create(body);
		} catch (error) {
			setImportError(error instanceof Error ? error.message : t("upstream.themeImportNetwork"));
		} finally {
			setBusy(false);
		}
	};

	const run = async (action: () => Promise<void>) => {
		setThemeError(null);
		setBusy(true);
		try {
			await action();
		} catch (error) {
			setThemeError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	};
	const mutate = async (id: string, suffix: string, options: RequestInit) => {
		const request = async () => {
			const res = await fetch(`/api/themes/${encodeURIComponent(id)}${suffix}`, options);
			if (!res.ok) throw await sourceResponseError(res);
			return res;
		};
		if (onMutate) return onMutate(request);
		await request();
		await onImported();
		return true;
	};
	const save = () => run(async () => {
		if (!editor) return;
		const original = editor.id ? themes.find((theme) => theme.id === editor.id) : undefined;
		const builtinMetaChanged = Boolean(
			editor.builtin && original && (editor.name.trim() !== original.name || editor.mode !== original.mode),
		);
		if (editor.id && !builtinMetaChanged) {
			if (!await mutate(editor.id, "", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(editor),
			})) return;
		} else {
			const created = await create({ name: editor.name, mode: editor.mode, colors: editor.colors });
			if (builtinMetaChanged) onSelect(created.id);
		}
		setEditor(undefined);
	});

	return (
		<div data-testid="row-theme" className="flex flex-col gap-3 py-1">
			<div className="flex items-end justify-between gap-4">
				<span className="min-w-0">
					<span className="block font-prose text-(length:--lh-prose-size)">{t("upstream.theme")}</span>
					<span data-testid="theme-hint" className="block text-xs text-muted-foreground/70">
						{t("upstream.themeHint", { name: themeName(active), mode: modeLabel(active.mode) })}
					</span>
				</span>
				<span className="flex shrink-0 flex-wrap justify-end gap-2">
					<button type="button" className="lh-button" disabled={busy} onClick={() => setEditor({ name: "", mode: active.mode, colors: active.colors })}>
						<PlusIcon className="size-3.5" />{newLabel}
					</button>
					<button
						type="button"
						data-testid="theme-export"
						onClick={() => downloadJson(`${active.id}.json`, exportThemeFile(active, appearance))}
						className="lh-button"
					>
						<DownloadIcon className="size-3.5" />
						{t("upstream.themeExport")}
					</button>
				</span>
			</div>
			{editor && (
				<div className="space-y-3 rounded-lg border p-3" data-testid="theme-editor">
					<h3 className="text-sm font-semibold">{editor.id ? `${editLabel} · ${editor.name}` : newLabel}</h3>
					<div className="grid grid-cols-2 gap-3">
						<label className="text-xs">{zh ? "主题名称" : "Theme name"}
							<input className="lh-field mt-1 w-full" value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} />
						</label>
						<label className="text-xs">{t("settings.mode")}
							<select className="lh-field mt-1 w-full" value={editor.mode} onChange={(event) => setEditor({ ...editor, mode: event.target.value as ThemeFile["mode"] })}>
								<option value="light">{modeLabel("light")}</option>
								<option value="dark">{modeLabel("dark")}</option>
							</select>
						</label>
					</div>
					<div className="grid grid-cols-2 gap-x-6 gap-y-2">
						{THEME_COLOR_KEYS.map((color) => (
							<label key={color} className="flex items-center justify-between gap-2 text-xs">
								{t(COLOR_LABELS[color])}
								<input type="color" value={inputColor(editor.colors[color])} onChange={(event) => setEditor({ ...editor, colors: { ...editor.colors, [color]: event.target.value } })} />
							</label>
						))}
					</div>
					<div className="flex justify-end gap-2">
						<button type="button" className="lh-button" onClick={() => setEditor(undefined)}>{t("common.cancel")}</button>
						<button type="button" className="lh-button lh-button-primary" disabled={busy} onClick={() => void save()}>{t("upstream.themeSave")}</button>
					</div>
				</div>
			)}
			<div className="grid grid-cols-3 gap-3">
				{themes.map((theme) => {
					const selected = theme.id === active.id;
					return (
						<div key={theme.id} className="relative min-w-0">
							<button
								type="button"
								data-testid={`theme-card-${theme.id}`}
								aria-pressed={selected}
								onClick={() => onSelect(theme.id)}
								className={cn(
									"flex w-full flex-col gap-2.5 rounded-lg border border-border bg-background p-3 text-left transition-colors",
									selected ? SELECTED_FRAME : "hover:border-muted-foreground/50",
								)}
							>
								<Preview theme={theme} />
								<span className="flex flex-wrap items-center justify-between gap-2">
									<span className="flex min-w-0 items-center gap-1.5 font-prose text-base">
										{selected && <CheckIcon className="size-3.5 shrink-0" strokeWidth={2.5} />}
										<span className="truncate">{themeName(theme)}</span>
									</span>
									<span className="shrink-0 rounded-sm border border-border px-1.5 font-ui text-xs uppercase tracking-wider text-muted-foreground">
										{theme.readError ?? (theme.builtin ? modeLabel(theme.mode) : t("upstream.themeCustom"))}
									</span>
								</span>
							</button>
							<div className="flex justify-end gap-2 pt-1">
								<button type="button" aria-label={`${editLabel} · ${themeName(theme)}`} disabled={busy} onClick={() => setEditor(theme)} className="flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground">
									<PencilIcon className="size-3.5" />
								</button>
								<button
									type="button"
									aria-label={t("upstream.themeRemove", { value1: themeName(theme) })}
									data-testid={`theme-remove-${theme.id}`}
									disabled={busy}
									onClick={() => void run(async () => {
										if (await mutate(theme.id, "", { method: "DELETE" }) && editor?.id === theme.id) setEditor(undefined);
									})}
									className="flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-error"
								>
									<Trash2Icon className="size-3.5" />
								</button>
							</div>
						</div>
					);
				})}
				<button
					type="button"
					data-testid="theme-import"
					disabled={busy}
					onClick={() => fileRef.current?.click()}
					className="flex min-h-27 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-muted-foreground/50 p-3 text-center font-ui text-xs text-muted-foreground transition-colors hover:text-foreground"
				>
					<UploadIcon className="size-4" />
					<span>{t("upstream.themeImport")}</span>
					{importError ? (
						<span data-testid="theme-import-error" className="text-error">{importError}</span>
					) : (
						<span className="text-muted-foreground/70">{t("upstream.themeFields")}</span>
					)}
				</button>
				<input
					ref={fileRef}
					type="file"
					accept=".json,application/json"
					hidden
					data-testid="theme-import-file"
					onChange={(e) => {
						const file = e.target.files?.[0];
						e.target.value = ""; // the same file can be picked again
						if (file) void importFile(file);
					}}
				/>
			</div>
			{themeError && <p role="alert" className="text-sm text-error">{themeError}</p>}
			<div className="space-y-2">
				<button type="button" className="lh-button" aria-expanded={showTrash} onClick={() => setShowTrash(!showTrash)}>
					{zh ? `回收站（${trashed.length}）` : `Trash (${trashed.length})`}
				</button>
				{showTrash && (trashed.length ? <ul className="divide-y rounded-md border px-3">
					{trashed.map((theme) => <li key={theme.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
						<span className="min-w-0 flex-1 break-words">{themeName(theme)}</span>
						<button type="button" className="lh-button" disabled={busy} onClick={() => void run(async () => { await mutate(theme.id, "/restore", { method: "POST" }); })}>
							{t("main.restoreSession")}
						</button>
						<button type="button" className="lh-button text-destructive" disabled={busy} onClick={() => {
							if (window.confirm(zh ? `彻底删除「${themeName(theme)}」？删了就找不回来了。` : `Permanently delete ${themeName(theme)}? You can’t recover it.`)) {
								void run(async () => { await mutate(theme.id, "?purge=1", { method: "DELETE" }); });
							}
						}}>{zh ? "彻底删除" : "Delete permanently"}</button>
					</li>)}
				</ul> : <p className="text-sm text-muted-foreground">{zh ? "回收站是空的" : "The trash is empty."}</p>)}
			</div>
		</div>
	);
}
