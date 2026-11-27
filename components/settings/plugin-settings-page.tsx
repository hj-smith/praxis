"use client";
import { useT } from "@/lib/i18n";


import type { FrontendPlugin } from "@/components/plugin-manager";
import { pluginName } from "@/lib/i18n/plugin-copy";
import { PluginMountPoint } from "@/components/plugins";
import { PluginSettingsRows } from "@/components/plugin-ui-host";
import { SettingsSection } from "./controls";

/** Plugin persistence belongs to the registration; the host only presents it. */
export function PluginSettingsPage({ plugin }: { plugin: FrontendPlugin }) {
	const t = useT();
	const { info, settings } = plugin;
	const name = pluginName(t, info);
	return <SettingsSection title={name} testid={`section-plugin-${info.id}`}>
		{plugin.error && <p role="alert" className="break-words text-xs text-destructive">{plugin.error}</p>}
		{plugin.phase === "loading" ? <p role="status" className="text-xs text-muted-foreground">{t("upstream.pluginSettingsLoading")}</p>
			: plugin.phase === "error" ? !plugin.error && <p role="alert" className="text-xs text-destructive">{t("upstream.pluginSettingsError")}</p>
				: !settings ? <p className="text-xs text-muted-foreground">{t("upstream.pluginSettingsEmpty")}</p>
					: typeof settings === "function" ? <PluginMountPoint pluginId={info.id} mount={settings} label={t("upstream.pluginSettingsTitle", { name })} />
						: <PluginSettingsRows schema={settings} />}
	</SettingsSection>;
}
