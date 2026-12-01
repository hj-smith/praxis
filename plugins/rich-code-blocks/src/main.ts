import { pluginText } from './i18n.ts';
import type { PluginFrontendContext, PluginSettingsSchema, PluginWidgetHandle } from "learnharness-plugin-api";
import { FAMILIES, LABELS, LANGUAGES, parseSettings, type Family, type Settings } from "./contract.ts";

import { RenderService } from "./render.ts";

const DISABLED_COPY: Record<Family, string> = {
  chemicalStructures: "Chemical structure rendering is off.",
  musicalNotation: "Musical notation rendering is off.",
  technicalDiagrams: "Technical diagram rendering is off.",
};

export async function activate(ctx: PluginFrontendContext): Promise<() => void> {
  const rendering = new RenderService();
  let current: Settings | undefined;
  let registration: PluginWidgetHandle<PluginSettingsSchema> | undefined;
  const renderers = new Map<Family, () => void>();
  const subscriptions: (() => void)[] = [];
  let disposed = false;
  let resync: Promise<void> = Promise.resolve();
  async function setFamily(family: Family, enabled: boolean): Promise<void> {
    const accepted = await ctx.call("set-family", { family, enabled });
    apply(accepted);
  }
  const rows = (settings: Settings): PluginSettingsSchema["rows"] => FAMILIES.map(family => ({
    key: family, type: "toggle" as const, label: pluginText(LABELS[family]), value: settings[family],
    onChange: (enabled: boolean) => setFamily(family, enabled),
  }));
  function apply(value: unknown): void {
    if (disposed || ctx.signal.aborted) return;
    const next = parseSettings(value);
    const previous = current;
    if (previous && next.revision <= previous.revision) return;
    const familiesChanged = FAMILIES.filter(family => previous?.[family] !== next[family]);
    current = next;
    if (!next.technicalDiagrams) rendering.stopTex();
    if (familiesChanged.length) rendering.clearCache();
    for (const family of familiesChanged) {
      renderers.get(family)?.();
      renderers.set(family, ctx.registerCodeBlock({
        language: LANGUAGES[family],
        mount: (container, block) => rendering.mount(container, block, next[family] ? undefined : {
          message: pluginText(DISABLED_COPY[family]),
          enable: () => setFamily(family, true),
        }),
      }));
    }
    if (registration) registration.update({ rows: rows(next) });
    else registration = ctx.registerSettings({ rows: rows(next) });
  }
  function refresh(): Promise<void> {
    // A reconnect needs a fresh read after any older in-flight snapshot, not a
    // join to a read captured before notifications were lost. No standing polling.
    const task = resync.catch(() => {}).then(async () => {
      if (!disposed && !ctx.signal.aborted) apply(await ctx.call("get-settings"));
    });
    resync = task;
    return task;
  }
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    subscriptions.splice(0).forEach(unsubscribe => unsubscribe());
    renderers.forEach(unregister => unregister()); renderers.clear();
    registration?.dispose(); rendering.dispose();
  };
  ctx.cleanup(dispose);
  subscriptions.push(ctx.onNotification(event => {
    if (event.topic === "settings-changed") apply(event.data);
  }));
  subscriptions.push(ctx.onResync(() => {
    void refresh().catch(error => { if (!disposed) console.error(pluginText("Rich code blocks settings resync failed; retaining the last accepted settings."), error); });
  }));
  try { await refresh(); }
  catch (error) { dispose(); throw error; }
  return dispose;
}
