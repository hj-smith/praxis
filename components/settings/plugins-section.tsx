"use client";
import { useT } from "@/lib/i18n";


import { RefreshCw, Settings } from "lucide-react";
import { usePlugins } from "@/components/plugins";
import { pluginDescription, pluginName } from "@/lib/i18n/plugin-copy";
import type { FrontendPlugin } from "@/components/plugin-manager";
import { Button } from "@/components/ui/button";
import { SettingsRow, SettingsSection, Toggle } from "./controls";

export const PLUGIN_TRUST_WARNING = "Only enable plugins you trust. Plugins run trusted local code with broad file and network access; they are not sandboxed. A broken plugin may require restarting Praxis.";

export function PluginsSection({ onOpenSettings, origin = "community" }: { onOpenSettings?: (pluginId: string) => void; origin?: "core" | "community" }) {
	const t = useT();
	const { manager, snapshot } = usePlugins();
	const core = origin === "core";
	const plugins = snapshot.plugins.filter(plugin => plugin.info.origin === origin);
	return <SettingsSection title={core ? t("upstream.corePlugins") : t("upstream.communityPlugins")} testid={core ? "section-core-plugins" : "section-plugins"}>
		{!core && <>
		<p className="font-prose text-sm text-muted-foreground">{t("upstream.pluginTrust")}</p>
		<details data-testid="plugin-install-help" className="text-xs text-muted-foreground">
			<summary className="w-fit cursor-pointer list-none text-muted-foreground underline underline-offset-2 hover:text-foreground [&::-webkit-details-marker]:hidden">{t("upstream.pluginInstallHelp")}</summary>
			<ol className="mt-2 list-decimal space-y-2 pl-5">
				<li>{t("upstream.pluginInstallCopy")}</li>
				<li>{t("upstream.pluginInstallBuild")} <code>npm run build</code>{t("upstream.pluginInstallPrebuilt")} <code>dist/manifest.json</code> {t("upstream.pluginInstallNoBuild")}</li>
				<li>{t("upstream.pluginInstallEnable")}</li>
				<li>{t("upstream.pluginInstallRestart")} <code>data/</code> {t("upstream.pluginInstallBeside")} <code>dist/</code> {t("upstream.pluginInstallUpdating")}</li>
			</ol>
		</details>
		<div data-testid="plugin-authoring-help" className="space-y-2 border-t border-border/60 pt-3">
			<h3 className="text-xs uppercase tracking-widest">{t("upstream.pluginAuthor")}</h3>
			<p className="font-prose text-sm text-muted-foreground">{t("upstream.pluginAuthorHelp")}</p>
			<Button variant="outline" size="sm" asChild><a href="/plugin-authoring/learnharness-plugins.zip" download={`learnharness-plugins-${process.env.LH_VERSION ?? "authoring"}.zip`} data-testid="download-plugin-authoring">{t("upstream.pluginAuthorDownload")}</a></Button>
		</div>
		<div data-testid="plugin-directory" className="border-t border-border/60 pt-3">
			<p className="text-xs text-muted-foreground">{t("upstream.pluginDirectory")}</p>
			<div className="mt-1 flex items-center gap-3">
				<code className="min-w-0 flex-1 break-all text-xs select-text">{snapshot.directory}</code>
				<Button variant="outline" size="icon-sm" aria-label={t("upstream.pluginRefresh")} title={t("upstream.pluginRefresh")} aria-busy={snapshot.refreshing}
					disabled={!manager || snapshot.refreshing || snapshot.plugins.some(plugin => plugin.busy)} onClick={() => void manager?.refresh()}>
					<RefreshCw aria-hidden="true" className={snapshot.refreshing ? "animate-spin" : undefined} />
				</Button>
			</div>
		</div>
		{snapshot.conflicts.map(conflict => <p role="alert" key={conflict.id} className="break-words text-xs text-destructive">{conflict.error}</p>)}
		</>}
		{snapshot.error && <p role="alert" className="text-xs text-destructive">{snapshot.error}</p>}
		{snapshot.loading ? <p role="status" className="text-xs text-muted-foreground">{t("upstream.pluginsLoading")}</p>
			: plugins.length === 0 ? <p className="text-xs text-muted-foreground">{core ? t("upstream.pluginsCoreEmpty") : t("upstream.pluginsCommunityEmpty")}</p>
				: plugins.map(plugin => <PluginRow key={plugin.info.id} plugin={plugin}
					onSettings={() => onOpenSettings?.(plugin.info.id)} />)}
	</SettingsSection>;
}

function PluginRow({ plugin, onSettings }: { plugin: FrontendPlugin; onSettings: () => void }) {
	const t = useT();
	const { manager, snapshot } = usePlugins();
	const { info } = plugin;
	const name = pluginName(t, info);
	const description = pluginDescription(t, info);
	return <div className="border-t border-border/60 pt-3" data-testid={`plugin-${info.id}`}>
		<SettingsRow label={name} hint={[info.origin === "community" ? info.manifest?.version : undefined, plugin.busy ? t("upstream.pluginSaving") : plugin.error ? t("upstream.colorError") : plugin.phase === "loading" ? t("upstream.pluginLoadingShort") : info.enabled ? t("upstream.pluginEnabled") : t("upstream.pluginDisabled")].filter(Boolean).join(" · ")}>
			<div className="flex shrink-0 items-center gap-2">
				{info.enabled && <button type="button" aria-label={t("upstream.pluginSettingsFor", { name })} title={t("upstream.pluginSettingsFor", { name })}
					className="flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					onClick={onSettings}><Settings className="size-3.5" aria-hidden="true" /></button>}
				<Toggle label={t("upstream.pluginEnable", { name })} checked={info.enabled} disabled={!manager || plugin.busy || snapshot.refreshing || (!info.manifest && !info.enabled)} onChange={enabled => void manager?.setEnabled(info.id, enabled)} />
			</div>
		</SettingsRow>
		{description && <p className="mt-1 font-prose text-sm text-muted-foreground">{description}</p>}
		{info.warning && <p role="status" className="mt-2 break-words text-xs text-muted-foreground">{info.warning}</p>}
		{plugin.error && <p role="alert" className="mt-2 break-words text-xs text-destructive">{plugin.error}</p>}
	</div>;
}
