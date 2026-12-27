"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import {
  ANTIGRAVITY_PROVIDER,
  modelPurposes,
  isExternalCliProvider,
  isImageGenerationModel,
  serviceLevels,
  type ModelService,
  type ModelServices,
  type ServiceModel,
  type ModelCatalogEntry,
} from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { GatewayGuide } from "./gateway-guide";

export function normalizeProviderKey(provider: string | undefined): string {
  return (provider ?? "").trim().toLowerCase();
}

export function purposeAllowsModel(
  purpose: (typeof modelPurposes)[number],
  provider: string,
): boolean {
  return (
    (purpose !== "imageGeneration" && purpose !== "webResearch") ||
    !isExternalCliProvider(normalizeProviderKey(provider))
  );
}

export function matchPurposePin<T extends { provider: string; id: string }>(
  pin: { provider: string; id: string } | undefined,
  options: readonly T[],
  providers: readonly { id: string; name?: string }[] = [],
): T | undefined {
  if (!pin?.provider || !pin?.id) return undefined;
  const exact = options.find(
    (model) => model.provider === pin.provider && model.id === pin.id,
  );
  if (exact) return exact;
  const targetProvider = normalizeProviderKey(pin.provider);
  const targetId = pin.id.trim();
  const targetIdLower = targetId.toLowerCase();
  const matchedProvider = providers.find(
    (provider) =>
      normalizeProviderKey(provider.id) === targetProvider ||
      normalizeProviderKey(provider.name) === targetProvider,
  );
  const canonicalProvider = matchedProvider
    ? normalizeProviderKey(matchedProvider.id)
    : targetProvider;
  return (
    options.find(
      (model) =>
        normalizeProviderKey(model.provider) === canonicalProvider &&
        model.id.trim() === targetId,
    ) ??
    options.find(
      (model) =>
        normalizeProviderKey(model.provider) === canonicalProvider &&
        model.id.trim().toLowerCase() === targetIdLower,
    )
  );
}
type Provider = Omit<ModelService, "models"> & { models: (ServiceModel & { offline?: boolean })[]; keyPresent?: boolean; keySource?: string; keyNeedsReentry?: boolean };
type View = { authError?: string } & {
  providers: Provider[];
  trashed?: Provider[];
  defaults: ModelServices["defaults"];
  available: ModelCatalogEntry[];
  addable: { id: string; name: string }[];
  discoveryWarning?: string;
};
const blank: Provider = {
  id: "",
  name: "",
  type: "openai",
  baseUrl: "",
  authMode: "keyless",
  enabled: true,
  managed: true,
  models: [],
};
export function ModelServicesPanel() {
  const { t, locale } = useI18n();
  const zh = locale === "zh-CN";
  const [view, setView] = useState<View>(),
    [selected, setSelected] = useState<Provider>(),
    [key, setKey] = useState(""),
    [reuseKey, setReuseKey] = useState(false),
    [visible, setVisible] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [search, setSearch] = useState(""),
    [manual, setManual] = useState(""),
    [builtin, setBuiltin] = useState(""),
    [showTrash, setShowTrash] = useState(false),
    [defaults, setDefaults] = useState<ModelServices["defaults"]>({}),
    [tested, setTested] = useState<{
      id: string;
      ok: boolean;
      latencyMs?: number;
      error?: string;
    }>();
  const errorText = (code: string) =>
    code === "key_required"
      ? t("services.keyRequired")
      : code === "new_key_required"
        ? t("services.changeKey")
        : code === "save_provider_first"
          ? t("services.saveFirst")
          : code === "claude_code_unavailable"
            ? t("services.cliUnavailable")
            : `${t("services.requestFailed")} (${code})`;
  const request = async (body?: unknown) => {
    const r = await fetch("/api/model-services", {
      cache: "no-store",
      ...(body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
    return data;
  };
  const load = useCallback(async () => {
    try {
      const data: View = await request();
      setView(data);
      if (data.authError) setMessage(data.authError);
      setDefaults(data.defaults);
      setSelected((previous) =>
        previous?.id
          ? (data.providers.find((p) => p.id === previous.id) ?? previous)
          : (previous ?? data.providers[0]),
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useSettingsSaved((section) => {
    if (section === "antigravity") void load();
  });
  const choose = (provider: Provider | undefined) => {
    setSelected(structuredClone(provider));
    setKey("");
    setReuseKey(false);
    setVisible(false);
    setMessage("");
    setSearch("");
    setTested(undefined);
    setBuiltin("");
  };
  const update = (patch: Partial<Provider>) =>
    setSelected((current) => (current ? { ...current, ...patch } : current));
  const updateModel = (id: string, patch: Partial<ServiceModel>) =>
    update({
      models: selected!.models.map((model) =>
        model.id === id ? { ...model, ...patch } : model,
      ),
    });
  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(
        errorText(error instanceof Error ? error.message : "request_failed"),
      );
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    act(async () => {
      const data: View = await request({
        action: "save",
        provider: selected,
        key: key || undefined,
        reuseKey,
        builtin: builtin || undefined,
      });
      setView(data);
      const saved =
        data.providers.find((p) => p.id === selected?.id) ??
        data.providers.at(-1);
      if (saved) choose(saved);
      setKey("");
      setMessage(data.discoveryWarning
        ? t("services.savedDiscoveryWarning", { reason: data.discoveryWarning })
        : t("services.saved"));
      notifySettingsSaved("models");
    });
  const move = (action: "delete" | "restore" | "purge", provider: Provider) =>
    act(async () => {
      const data: View = await request({ action, id: provider.id });
      setView(data);
      setDefaults(data.defaults);
      if (action === "delete") {
        choose(data.providers[0]);
        setMessage(zh ? "已移到回收站。" : "Moved to trash.");
      }
      notifySettingsSaved("models");
    });
  const test = (id?: string) =>
    act(async () => {
      const data = await request({
        action: "test",
        id: selected?.id,
        model: id,
      });
      setTested({ id: id ?? "", ...data });
    });
  const check = (
    label: string,
    value: boolean,
    onChange: (value: boolean) => void,
  ) => (
    <label className="flex min-h-11 items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={value}
        disabled={busy}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
  const trashed = view?.trashed ?? [];
  const available = (view?.available ?? []).map((model) => ({ ...model, offline: false }));
  const availableIds = new Set(available.map((model) => JSON.stringify([normalizeProviderKey(model.provider), model.id.trim()])));
  const savedModels = (view?.providers ?? []).filter((provider) => provider.enabled).flatMap((provider) => provider.models
    .filter((model) => model.enabled && !availableIds.has(JSON.stringify([normalizeProviderKey(provider.id), model.id.trim()])))
    .map((model) => ({ ...model, provider: provider.id, supportedLevels: model.levels ?? [], offline: true })));
  const selectableModels = [...available, ...savedModels];
  return (
    <div className="space-y-6" data-testid="model-services-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{t("services.title")}</h3>
        <button
          type="button"
          className="lh-button"
          disabled={busy}
          onClick={() => choose({ ...blank })}
        >
          {t("services.add")}
        </button>
      </div>
      <GatewayGuide
        onConnected={() => { void load(); }}
        onAddManual={() => choose({ ...blank, type: "openai", authMode: "apiKey" })}
      />
      <div className="grid min-w-0 gap-4 md:grid-cols-[11rem_minmax(0,1fr)]">
        <nav
          className="flex gap-1 overflow-x-auto md:flex-col"
          aria-label={t("services.title")}
        >
          {view?.providers.map((provider) => (
            <button
              type="button"
              key={provider.id}
              className={`lh-button shrink-0 justify-start truncate text-left ${selected?.id === provider.id ? "border-primary text-primary" : ""}`}
              aria-pressed={selected?.id === provider.id}
              onClick={() => choose(provider)}
            >
              {provider.name}
              {provider.enabled ? "" : ` · ${t("services.unavailable")}`}
            </button>
          ))}
        </nav>
        <div className="min-w-0 space-y-4">
          {!selected ? (
            <p>{t("services.empty")}</p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-sm">
                  {t("services.name")}
                  <input
                    className="lh-field mt-1 w-full"
                    value={selected.name}
                    onChange={(event) => update({ name: event.target.value })}
                  />
                </label>
                <label className="text-sm">
                  {t("services.type")}
                  <select
                    className="lh-field mt-1 w-full"

                    value={builtin ? "builtin" : selected.type}
                    onChange={(event) => {
                      update({ type: event.target.value as Provider["type"] });
                      setBuiltin("");
                    }}
                  >
                    <option value="openai">{t("services.openai")}</option>
                    <option value="anthropic">{t("services.anthropic")}</option>
                    <option value="builtin" disabled={Boolean(selected.id && selected.managed)}>{t("services.builtin")}</option>
                    <option value="cli" disabled>
                      {t("services.cli")}
                    </option>
                  </select>
                </label>
                {selected.type === "builtin" && !selected.id && (
                  <select
                    aria-label={t("services.builtin")}
                    className="lh-field"
                    value={builtin}
                    onChange={(event) => {
                      setBuiltin(event.target.value);
                      update({
                        name:
                          view?.addable.find((p) => p.id === event.target.value)
                            ?.name ?? "",
                        managed: false,
                      });
                    }}
                  >
                    <option value="">{t("services.builtin")}</option>
                    {view?.addable.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                )}
                {selected.type !== "cli" && (
                  <>
                    <label className="text-sm sm:col-span-2">
                      {t("services.base")}
                      <input
                        className="lh-field mt-1 w-full"
                        value={selected.baseUrl ?? ""}
                        onChange={(event) =>
                          update({ baseUrl: event.target.value })
                        }
                      />
                    </label>
                    <label className="text-sm">
                      {t("services.auth")}
                      <select
                        className="lh-field mt-1 w-full"
                        value={selected.authMode}

                        onChange={(event) =>
                          update({
                            authMode: event.target
                              .value as Provider["authMode"],
                          })
                        }
                      >
                        <option value="keyless">{t("services.keyless")}</option>
                        <option value="apiKey">{t("services.apiKey")}</option>
                      </select>
                    </label>
                    {selected.authMode === "apiKey" && (
                      <label className="text-sm">
                        {t("services.key")}
                        <div className="mt-1 flex gap-1">
                          <input
                            type={visible ? "text" : "password"}
                            autoComplete="new-password"
                            className="lh-field min-w-0 flex-1"
                            value={key}
                            placeholder={
                              selected.keyPresent ? t("services.savedKey") : ""
                            }
                            onChange={(event) => setKey(event.target.value)}
                          />
                          <button
                            type="button"
                            className="lh-button shrink-0"
                            onClick={() => setVisible(!visible)}
                            aria-label={t(
                              visible ? "services.hide" : "services.show",
                            )}
                          >
                            {t(visible ? "services.hide" : "services.show")}
                          </button>
                        </div>
                        {selected.keySource === "env" && (
                          <span>{t("services.keyEnv")}</span>
                        )}
                      </label>
                    )}
                    {selected.authMode === "apiKey" && selected.id === "custom" && (selected.keyPresent || selected.keyNeedsReentry) && !key.trim() && (
                      <label className="flex items-center gap-2 text-xs">
                        <input type="checkbox" data-testid="service-reuse-key" checked={reuseKey} onChange={event => setReuseKey(event.target.checked)} />
                        {t("settings.reuseKey")}
                      </label>
                    )}
                  </>
                )}
              </div>
              {check(t("services.enabled"), selected.enabled, (value) =>
                update({ enabled: value }),
              )}
              {selected.type === "cli" && (
                <p className="text-sm text-muted-foreground">
                  {t("services.cliNote")}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="lh-button lh-button-primary"
                  disabled={busy}
                  onClick={save}
                >
                  {t(busy ? "services.busy" : "services.save")}
                </button>
                <button
                  type="button"
                  className="lh-button"
                  disabled={busy || !selected.id}
                  onClick={() => void test()}
                >
                  {t("services.testProvider")}
                </button>
                <button
                  type="button"
                  className="lh-button text-destructive"
                  disabled={busy || !selected.id}
                  onClick={() => void move("delete", selected)}
                >
                  {t("services.delete")}
                </button>
              </div>
              <div className="space-y-3 border-t pt-4">
                <div className="flex flex-wrap gap-2">
                  <input
                    className="lh-field min-w-0 flex-1"
                    aria-label={t("services.search")}
                    placeholder={t("services.search")}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                  {selected.type !== "cli" && <button
                    type="button"
                    className="lh-button"
                    disabled={busy || !selected.id}
                    onClick={() =>
                      void act(async () => {
                        const data = await request({
                          action: "discover",
                          id: selected.id,
                        });
                        const fresh = (
                          data.models as {
                            id: string;
                            name?: string;
                            levels?: string[];
                            image?: boolean;
                            reasoning?: boolean;
                            context?: number;
                            maxTokens?: number;
                          }[]
                        ).map(({ id, ...discovered }) => ({
                          id,
                          enabled: true,
                          ...discovered,
                          advertisedLevels: discovered.levels,
                          levels: discovered.levels?.filter((level): level is (typeof serviceLevels)[number] => serviceLevels.includes(level as (typeof serviceLevels)[number])),
                          ...selected.models.find((old) => old.id === id),
                          discovered,
                          offline: undefined,
                        }));
                        update({
                          models: [
                            ...fresh,
                            ...selected.models
                              .filter((old) => !fresh.some((model) => model.id === old.id))
                              .map((old) => ({ ...old, offline: true })),
                          ],
                        });
                        if (Array.isArray(data.available)) {
                          setView((current) => current ? { ...current, available: data.available as ModelCatalogEntry[] } : current);
                        }
                        setMessage(t("services.fetched", { count: fresh.length }));
                        notifySettingsSaved("models");
                      })
                    }
                  >
                    {t("services.fetch")}
                  </button>}
                </div>
                <div className="flex gap-2">
                  <input
                    aria-label={t("services.manual")}
                    className="lh-field min-w-0 flex-1"
                    placeholder={t("services.manual")}
                    value={manual}
                    onChange={(event) => setManual(event.target.value)}
                  />
                  <button
                    type="button"
                    className="lh-button"
                    disabled={busy || !manual.trim()}
                    onClick={() => {
                      const id = manual.trim();
                      if (selected.models.some((model) => model.id === id)) {
                        updateModel(id, { manual: true });
                      } else {
                        update({ models: [...selected.models, { id, enabled: true, manual: true }] });
                      }
                      setManual("");
                    }}
                  >
                    {t("services.addModel")}
                  </button>
                </div>
                {selected.models.length === 0 && (
                  <p className="text-sm">{t("services.noModels")}</p>
                )}
                <div className="max-h-[32rem] divide-y overflow-y-auto">
                  {selected.models
                    .filter((model) =>
                      model.id.toLowerCase().includes(search.toLowerCase()),
                    )
                    .map((model) => (
                      <details key={model.id} className="py-2">
                        <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                          <input
                            type="checkbox"
                            aria-label={`${t("services.enabled")} ${model.id}`}
                            checked={model.enabled}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) =>
                              updateModel(model.id, {
                                enabled: event.target.checked,
                              })
                            }
                          />
                          <span className="min-w-0 flex-1 break-all text-sm" title={model.id}>
                            {model.id}
                            {model.name && model.name !== model.id && <span className="block text-xs text-muted-foreground">{model.name}</span>}
                          </span>
                          {model.offline && (
                            <span className="rounded-sm bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                              {t("services.offline")}
                            </span>
                          )}
                          <span className="text-xs text-muted-foreground">
                            {t("services.parameters")}
                          </span>
                        </summary>
                        <div className="space-y-3 py-3">
                          <div className="grid gap-3 sm:grid-cols-2">
                            {(
                              ["context", "maxTokens", "temperature"] as const
                            ).map((field) => (
                              <label key={field} className="text-sm">
                                {t(
                                  field === "context"
                                    ? "services.context"
                                    : field === "maxTokens"
                                      ? "services.output"
                                      : "services.temperature",
                                )}
                                <input
                                  type="number"
                                  min={field === "temperature" ? 0 : 1}
                                  step={field === "temperature" ? 0.1 : 1}
                                  max={field === "temperature" ? 2 : undefined}
                                  className="lh-field mt-1 w-full"
                                  value={model[field] ?? ""}
                                  disabled={selected.type === "cli" && !(selected.id === ANTIGRAVITY_PROVIDER && (field === "context" || field === "maxTokens"))}
                                  onChange={(event) =>
                                    updateModel(model.id, {
                                      [field]:
                                        event.target.value === ""
                                          ? undefined
                                          : Number(event.target.value),
                                    })
                                  }
                                />
                              </label>
                            ))}
                            {(["image", "tools", "reasoning"] as const).map(
                              (field) => (
                                <label key={field} className="text-sm">
                                  {t(`services.${field}`)}
                                  <select
                                    className="lh-field mt-1 w-full"
                                    disabled={selected.type === "cli"}
                                    value={
                                      model[field] === undefined
                                        ? ""
                                        : String(model[field])
                                    }
                                    onChange={(event) =>
                                      updateModel(model.id, {
                                        [field]:
                                          event.target.value === ""
                                            ? undefined
                                            : event.target.value === "true",
                                      })
                                    }
                                  >
                                    <option value="">
                                      {t("services.default")}
                                    </option>
                                    <option value="true">
                                      {t("services.yes")}
                                    </option>
                                    <option value="false">
                                      {t("services.no")}
                                    </option>
                                  </select>
                                </label>
                              ),
                            )}
                          </div>
                          <fieldset>
                            <legend className="text-sm">
                              {t("services.levels")}
                            </legend>
                            <div className="flex flex-wrap gap-x-3">
                              {serviceLevels.map((level) => (
                                <label
                                  key={level}
                                  className="flex min-h-11 items-center gap-1 text-sm"
                                >
                                  <input
                                    type="checkbox"
                                    checked={
                                      model.levels?.includes(level) ?? false
                                    }
                                    disabled={selected.type === "cli"}
                                    onChange={(event) => {
                                      const levels = event.target.checked
                                        ? [...(model.levels ?? []), level]
                                        : (model.levels ?? []).filter(
                                            (item) => item !== level,
                                          );
                                      updateModel(model.id, {
                                        levels: levels.length
                                          ? levels
                                          : undefined,
                                      });
                                    }}
                                  />
                                  {t(`services.${level}`)}
                                </label>
                              ))}
                            </div>
                          </fieldset>
                          <label className="block text-sm">
                            {t("services.defaultLevel")}
                            <select
                              className="lh-field ml-2"
                              value={model.thinkingLevel ?? ""}
                              onChange={(event) =>
                                updateModel(model.id, {
                                  thinkingLevel: (event.target.value ||
                                    undefined) as ServiceModel["thinkingLevel"],
                                })
                              }
                            >
                              <option value="">{t("services.default")}</option>
                              {(model.levels ?? ["off"]).map((level) => (
                                <option key={level} value={level}>
                                  {t(`services.${level}`)}
                                </option>
                              ))}
                            </select>
                          </label>
                          <button
                            type="button"
                            className="lh-button"
                            disabled={busy || !selected.id}
                            onClick={() => void test(model.id)}
                          >
                            {t("services.testModel")}
                          </button>
                          {model.manual && (
                            <button
                              type="button"
                              className="lh-button ml-2"
                              disabled={busy}
                              onClick={() => update({ models: selected.models.filter(({ id }) => id !== model.id) })}
                            >
                              {t("services.removeManualModel")}
                            </button>
                          )}
                        </div>
                      </details>
                    ))}
                </div>
              </div>
            </>
          )}
          {tested && (
            <p role="status" className="break-words text-sm">
              {tested.id} ·{" "}
              {t(tested.ok ? "services.success" : "services.failed")}
              {tested.latencyMs !== undefined
                ? ` · ${tested.latencyMs} ms`
                : ""}
              {tested.error ? ` · ${tested.error}` : ""}
            </p>
          )}
          {message && (
            <p role="status" className="break-words text-sm">
              {message}
            </p>
          )}
        </div>
      </div>
      <div className="space-y-2">
        <button type="button" className="lh-button" aria-expanded={showTrash} onClick={() => setShowTrash(!showTrash)}>
          {zh ? `回收站（${trashed.length}）` : `Trash (${trashed.length})`}
        </button>
        {showTrash && (trashed.length ? <ul className="divide-y rounded-md border px-3">
          {trashed.map((provider) => <li className="flex flex-wrap items-center gap-2 py-2 text-sm" key={provider.id}>
            <span className="min-w-0 flex-1 break-words">{provider.name}</span>
            <button type="button" className="lh-button" disabled={busy} onClick={() => void move("restore", provider)}>
              {t("main.restoreSession")}
            </button>
            <button type="button" className="lh-button text-destructive" disabled={busy} onClick={() => {
              if (window.confirm(zh ? `彻底删除「${provider.name}」？删了就找不回来了。` : `Permanently delete ${provider.name}? You can’t recover it.`)) {
                void move("purge", provider);
              }
            }}>{zh ? "彻底删除" : "Delete permanently"}</button>
          </li>)}
        </ul> : <p className="text-sm text-muted-foreground">{zh ? "回收站是空的" : "The trash is empty."}</p>)}
      </div>
      <section className="space-y-3 border-t pt-5">
        <h3 className="font-semibold">{t("services.defaults")}</h3>
        {modelPurposes.map((purpose) => {
          const pin = defaults[purpose];
          const defaultOptionLabel =
            purpose === "visual" ? t("services.visualDefault")
            : purpose === "translation" ? t("services.translationDefault")
            : purpose === "speechTidy" ? t("services.speechTidyDefault")
            : purpose === "backup" ? t("services.backupDefault")
            : purpose === "webResearch" ? t("services.webResearchDefault")
            : purpose === "imageGeneration" ? t("services.imageGenerationDefault")
            : purpose === "auxiliary" ? t("services.auxiliaryDefault")
            : t("services.legacy");
          const options = selectableModels
            .filter((model) => purposeAllowsModel(purpose, model.provider))
            .sort((a, b) => {
              if (purpose !== "imageGeneration") return 0;
              const aImg = a.imageOutput || isImageGenerationModel(a) ? 0 : 1;
              const bImg = b.imageOutput || isImageGenerationModel(b) ? 0 : 1;
              return aImg - bImg;
            });
          const matchedOption = matchPurposePin(pin, options, view?.providers);
          const value = matchedOption
            ? JSON.stringify([matchedOption.provider, matchedOption.id])
            : pin
              ? JSON.stringify([pin.provider, pin.id])
              : "";
          const providerLabelOf = (providerId: string) =>
            view?.providers.find((p) => normalizeProviderKey(p.id) === normalizeProviderKey(providerId))?.name ?? providerId;
          return (
            <div
              key={purpose}
              className="grid min-w-0 items-center gap-2 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]"
            >
              <span>{t(`services.${purpose}`)}</span>
              <select
                className="lh-field min-w-0 w-full"
                aria-label={t(`services.${purpose}`)}
                value={value}
                onChange={(event) => {
                  const pair = event.target.value
                    ? JSON.parse(event.target.value)
                    : undefined;
                  setDefaults({
                    ...defaults,
                    [purpose]: pair
                      ? { provider: pair[0], id: pair[1] }
                      : undefined,
                  });
                }}
              >
                <option value="">{defaultOptionLabel}</option>
                {pin && !matchedOption && (
                    <option value={value}>
                      {providerLabelOf(pin.provider)} · {pin.id} ({t("services.unavailable")})
                    </option>
                  )}
                {options.map((model) => {
                  const isImg = model.imageOutput || isImageGenerationModel(model);
                  return (
                    <option
                      key={JSON.stringify([model.provider, model.id])}
                      value={JSON.stringify([model.provider, model.id])}
                    >
                      {providerLabelOf(model.provider)} · {model.id}
                      {model.offline ? ` (${t("services.offline")})` : ""}
                      {purpose === "imageGeneration" && isImg ? ` (${t("services.imageTag")})` : ""}
                    </option>
                  );
                })}
              </select>
              {pin && <label className="flex flex-wrap items-center gap-2 sm:col-start-2">
                <span>{t("services.defaultLevel")}</span>
                <select className="lh-field" value={pin.thinkingLevel ?? ""}
                  onChange={event => setDefaults({ ...defaults, [purpose]: { ...pin, thinkingLevel: (event.target.value || undefined) as ServiceModel["thinkingLevel"] } })}>
                  <option value="">{t("services.default")}</option>
                  {(matchedOption?.supportedLevels ?? []).map(level =>
                    <option key={level} value={level}>{t(`services.${level}`)}</option>)}
                </select>
              </label>}
            </div>
          );
        })}
        <button
          type="button"
          className="lh-button"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const data: View = await request({
                action: "defaults",
                defaults,
              });
              setView(data);
              setMessage(t("services.saved"));
              notifySettingsSaved("models");
            })
          }
        >
          {t("services.defaultsSave")}
        </button>
      </section>
    </div>
  );
}
