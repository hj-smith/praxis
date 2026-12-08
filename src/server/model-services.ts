import { getSupportedThinkingLevels } from "../core/thinking-levels.ts";
import { randomUUID } from "node:crypto";
import {
  normalizeContext,
} from "@earendil-works/pi-ai";
import {
  readModelServices,
  customProviderConnection,
  savedCustomServiceModels,
  modelServiceSchema,
  modelServicesSchema,
  type ModelService,
} from "../core/model-services.ts";
import { normalizeBaseUrl, modelServiceUrl, AUTH_PROVIDER_KEYS, isExternalCliProvider } from "../core/index.ts";
import { customBindingMatches } from "../core/custom-provider-auth.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { AUTH_FILE } from "../../config.ts";
import { StoreFileError } from "../store/read-file.ts";
import { authStore } from "../store/auth.ts";
import { piModels, piEngineForSpec } from "../agent/models.ts";
import {
  serviceKeyName,
  liveServiceModels,
  currentServicePolicy,
} from "./model-service-runtime.ts";
import { customAuthState, customKeyAuthorized } from "./custom-provider-auth.ts";
import { applyCustomProviderMutation } from "./custom-provider-http.ts";
import { discoverModels } from "./custom-provider.ts";
import { keyValue, saveKey, deleteKey, keyStatuses, providerKeyPresent } from "./keys.ts";
import { modelCatalog } from "./model-catalog.ts";
import { gatewayModelUnlisted, liveGatewayModels, refreshGatewayModels, setGatewayModels } from "./gateway-models.ts";
import "./stores.ts";

function servicesView() {
  const record = readSettings(),
    stored = readModelServices(record),
    collection = piModels(),
    catalog = modelCatalog();
  const trashed = stored.trashed ?? [];
  const trashedIds = new Set(trashed.map((service) => service.id));
  const ids = new Set([
    ...catalog.providers.filter((p) => p.keyPresent && !trashedIds.has(p.id)).map((p) => p.id),
    ...stored.providers.map((p) => p.id),
    ...(record?.customProvider?.baseUrl && !trashedIds.has("custom") ? ["custom"] : []),
  ]);
  const providers = [...ids].map((id) => {
    const saved = stored.providers.find((p) => p.id === id),
      provider = collection.getProvider(id),
      cp = id === "custom" ? record?.customProvider : undefined;
    const customAuth = cp ? customAuthState(cp.authMode === "apiKey") : undefined;
    const keyNeedsReentry = cp?.authMode === "apiKey" && customAuth?.readable &&
      (!customBindingMatches(cp, customAuth.binding) || (Boolean(customAuth.key) && !customKeyAuthorized(cp, customAuth)));
    const rows = collection.getModels(id).length
      ? collection.getModels(id)
      : catalog.models
          .filter((m) => m.provider === id)
          .map((m) => ({
            ...m,
            contextWindow: m.contextWindow ?? undefined,
            maxTokens: m.maxTokens ?? undefined,
          }));
    const nativeKey = AUTH_PROVIDER_KEYS.find((p) => p.id === id)?.envVar;
    const keySource =
      id === "custom"
        ? customAuth?.source
        : nativeKey
          ? keyStatuses().find((s) => s.id === nativeKey)?.source
          : undefined;
    const baseUrl = cp?.baseUrl ?? saved?.baseUrl ?? provider?.baseUrl ?? "";
    const isGateway = id === "custom" || (saved?.managed && saved.type === "openai");
    const live = isGateway ? liveGatewayModels(id, baseUrl) : undefined;
    const gatewayRows = isGateway ? liveServiceModels(
      id === "custom" ? savedCustomServiceModels(cp, saved?.models) : (saved?.models ?? []),
      live,
    ).map(model => ({ ...model, ...(gatewayModelUnlisted(id, baseUrl, model.id) ? { offline: true } : {}) })) : undefined;
    return {
      id,
      name: saved?.name ?? provider?.name ?? id,
      type:
        saved?.type ??
        (isExternalCliProvider(id) ? "cli" : id === "custom" ? "openai" : "builtin"),
      managed: saved?.managed ?? false,
      enabled: saved?.enabled ?? true,
      baseUrl,
      authMode:
        cp?.authMode ?? saved?.authMode ?? (nativeKey ? "apiKey" : "keyless"),
      keyNeedsReentry: Boolean(keyNeedsReentry),
      keyPresent:
        id === "custom"
          ? Boolean(customAuth?.key) && !keyNeedsReentry
          : Boolean(
              keyValue(saved?.managed ? serviceKeyName(id) : (nativeKey ?? "")),
            ),
      keySource,
      models: gatewayRows ?? (rows.length ? rows.map((model) => ({
        id: model.id,
        name: model.name,
        enabled: true,
        context: isExternalCliProvider(id) ? undefined : model.contextWindow ?? undefined,
        maxTokens: isExternalCliProvider(id) ? undefined : model.maxTokens ?? undefined,
        image: model.input.includes("image"),
        reasoning: model.reasoning,
        levels:
          "api" in model
            ? getSupportedThinkingLevels(model)
            : (catalog.models.find(
                (m) => m.provider === id && m.id === model.id,
              )?.supportedLevels ?? ["off"]),
        ...saved?.models.find((pin) => pin.id === model.id),
      })) : saved?.models ?? []),
    };
  });
  return {
    providers,
    trashed,
    defaults: stored.defaults,
    available: catalog.models,
    addable: AUTH_PROVIDER_KEYS.map((p) => ({
      id: p.id,
      name: p.label,
    })).filter((p) => !ids.has(p.id) && !trashedIds.has(p.id)),
  };
}
function servicesForEditor() {
  try { return servicesView(); }
  catch (error) {
    if (!(error instanceof StoreFileError) || error.file !== AUTH_FILE) throw error;
    const record = readSettings();
    const settings = readModelServices(record);
    const providers = [...settings.providers];
    const custom = record?.customProvider;
    if (custom && !providers.some(row => row.id === "custom")) {
      providers.push(modelServiceSchema.parse({
        id: "custom", name: "Custom", type: "openai", ...custom,
        models: savedCustomServiceModels(custom),
      }));
    }
    return {
      providers, trashed: settings.trashed ?? [], defaults: settings.defaults, available: [],
      addable: AUTH_PROVIDER_KEYS.filter(key => !providers.some(row => row.id === key.id)).map(key => ({ id: key.id, name: key.label })),
      authError: error.message,
    };
  }
}
function writeServices(value: ReturnType<typeof readModelServices>, migrateCustomModels = false) {
  const record = readSettings() ?? { version: 1 };
  writeSettings({
    ...record,
    ...(migrateCustomModels && record.customProvider ? { customProvider: customProviderConnection(record.customProvider) } : {}),
    modelServices: { providers: [...value.providers, ...(value.invalid ?? [])], defaults: value.defaults },
  });
}
function serviceCredential(service: ModelService) {
  if (service.authMode === "keyless") return undefined;
  if (service.id === "custom") {
    const cp = readSettings()?.customProvider;
    const auth = customAuthState(true, cp);
    return customKeyAuthorized(cp, auth) ? auth.key : undefined;
  }
  return service.managed
    ? authStore.authVars()[serviceKeyName(service.id)]
    : keyValue(
        AUTH_PROVIDER_KEYS.find((p) => p.id === service.id)?.envVar ?? "",
      );
}
function scrub(text: string, submittedKey?: unknown) {
  if (typeof submittedKey === "string" && submittedKey.trim()) {
    text = text.split(submittedKey.trim()).join("[redacted]");
  }
  try {
    for (const value of Object.values(authStore.authVars())) {
      if (value.length > 6) text = text.split(value).join("[redacted]");
    }
  } catch (error) {
    if (!(error instanceof StoreFileError)) throw error;
  }
  for (const name of AUTH_PROVIDER_KEYS.map(provider => provider.envVar)) {
    const value = process.env[name];
    if (value && value.length > 6) text = text.split(value).join("[redacted]");
  }
  return text
    .replace(/(?:Bearer|sk-)[A-Za-z0-9_.\-]+/gi, "[redacted]")
    .slice(0, 500);
}
async function applyCustomServiceMutation(action: "save" | "purge", fields: Record<string, unknown> = {}, service?: ModelService) {
  try {
    return await applyCustomProviderMutation(action, fields, { allowDiscoveryFailure: true, service });
  } catch (error) {
    return { ok: false, error: scrub(error instanceof Error ? error.message : String(error), fields.key), status: 500 } as const;
  }
}

export async function modelServicesRequest(request: Request) {
  try {
    if (request.method === "GET") {
      try { await refreshGatewayModels({ awaitRefresh: true, timeoutMs: 3_000 }); }
      catch (error) {
        if (!(error instanceof StoreFileError) || error.file !== AUTH_FILE) throw error;
      }
      return Response.json(servicesForEditor(), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    const body = await request.json(),
      record = readSettings() ?? { version: 1 },
      settings = readModelServices(record, true);
    if (body.action === "defaults") {
      const defaults = modelServicesSchema.shape.defaults.parse(body.defaults);
      for (const purpose of Object.keys(defaults) as (keyof typeof defaults)[]) {
        const pin = defaults[purpose];
        if (!pin) continue;
        const previous = settings.defaults[purpose];
        // An existing offline assignment can ride along when another slot changes.
        if (previous?.provider === pin.provider && previous.id === pin.id && previous.thinkingLevel === pin.thinkingLevel) continue;
        if (
          !currentServicePolicy(pin.provider, pin.id).available ||
          !piModels().getModel(pin.provider, pin.id)
        )
          return Response.json({ error: "model_unavailable" }, { status: 400 });
      }
      // Keep existing assignments to trashed services until they are restored
      // or the user explicitly chooses a replacement.
      for (const [purpose, pin] of Object.entries(settings.defaults)) {
        const key = purpose as keyof typeof defaults;
        if (pin && !defaults[key] && settings.providers.some((p) => p.id === pin.provider && p.trashedAt)) {
          defaults[key] = pin;
        }
      }
      const backupChanged =
        settings.defaults.backup?.provider !== defaults.backup?.provider ||
        settings.defaults.backup?.id !== defaults.backup?.id ||
        settings.defaults.backup?.thinkingLevel !== defaults.backup?.thinkingLevel;
      settings.defaults = defaults;
      writeServices(settings);
      if (backupChanged) {
        const latestRecord = readSettings() ?? { version: 1 };
        const nextModels = { ...(latestRecord.models ?? {}) };
        if (defaults.backup) {
          nextModels.backup = {
            model: { provider: defaults.backup.provider, id: defaults.backup.id },
            ...(defaults.backup.thinkingLevel ? { thinkingLevel: defaults.backup.thinkingLevel } : {}),
          };
        } else {
          delete nextModels.backup;
        }
        writeSettings({ ...latestRecord, models: nextModels });
      }
      return Response.json(servicesForEditor());
    }
    const repairingCustom = body.action === "save" && body.provider?.id === "custom";
    const view = repairingCustom ? undefined : servicesForEditor();
    const known = repairingCustom
      ? settings.providers.find(p => p.id === "custom") ?? {
          id: "custom", type: "openai", managed: false, baseUrl: record.customProvider?.baseUrl, authMode: record.customProvider?.authMode ?? "keyless",
        }
      : view?.providers.find(p => p.id === body.provider?.id || p.id === body.id);
    if (body.action === "delete" || body.action === "restore") {
      const deleting = body.action === "delete";
      const service = settings.providers.find((p) => p.id === body.id);
      if (deleting ? !known : !service?.trashedAt) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      const existing = record.modelServices as { providers?: Array<{ id?: string; trashedAt?: string }> } | undefined;
      const providers = [...(Array.isArray(existing?.providers) ? existing.providers : [])];
      if (service) {
        const index = providers.findIndex((p) => p?.id === service.id);
        const entry = { ...providers[index] };
        if (deleting) entry.trashedAt = new Date().toISOString();
        else delete entry.trashedAt;
        providers[index] = entry;
      } else {
        providers.push(modelServiceSchema.parse({ ...known, trashedAt: new Date().toISOString() }));
      }
      writeSettings({ ...record, modelServices: { ...existing, providers } });
      return Response.json(servicesForEditor());
    }
    if (body.action === "purge") {
      const known = view?.trashed.find((p) => p.id === body.id);
      if (!known) return Response.json({ error: "not_found" }, { status: 404 });
      if (known.managed) {
        settings.providers = settings.providers.filter(
          (p) => p.id !== known.id,
        );
        authStore.deleteAuthVar(serviceKeyName(known.id));
      } else {
        settings.providers = settings.providers.filter(
          (p) => p.id !== known.id,
        );
        settings.providers.push(
          modelServiceSchema.parse({ ...known, trashedAt: undefined, enabled: false }),
        );
        if (known.id === "custom") {
          const result = await applyCustomServiceMutation("purge");
          if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
        } else {
          const name = AUTH_PROVIDER_KEYS.find(
            (p) => p.id === known.id,
          )?.envVar;
          if (name && keyStatuses().find((status) => status.id === name)?.source !== "env") deleteKey(name);
        }
      }
      for (const purpose of Object.keys(settings.defaults) as Array<keyof typeof settings.defaults>) {
        if (settings.defaults[purpose]?.provider === known.id) delete settings.defaults[purpose];
      }
      writeServices(settings);
      return Response.json(servicesForEditor());
    }
    if (body.action === "save") {
      const service = modelServiceSchema.parse({
        ...body.provider,
        name: body.provider?.name?.trim() || body.provider?.baseUrl?.trim() || "",
        trashedAt: undefined,
        id: known?.id ?? `service-${randomUUID()}`,
        managed: known?.managed ?? !body.builtin,
      });
      if (!known && body.builtin) {
        const native = AUTH_PROVIDER_KEYS.find((p) => p.id === body.builtin);
        if (!native)
          return Response.json({ error: "invalid_provider" }, { status: 400 });
        service.id = native.id;
        service.type = "builtin";
        service.managed = false;
      }
      if (known && !known.managed) {
        service.type = known.type as ModelService["type"];
        if(service.id !== "custom")service.authMode=known.authMode as ModelService["authMode"];
      }
      if (service.baseUrl && !normalizeBaseUrl(service.baseUrl))
        return Response.json({ error: "invalid_base_url" }, { status: 400 });
      if (service.managed && !["openai", "anthropic"].includes(service.type))
        return Response.json(
          { error: "unsupported_protocol" },
          { status: 400 },
        );
      let discoveryWarning: string | undefined;
      let discovered: Awaited<ReturnType<typeof discoverModels>> | undefined;
      const cp = record.customProvider;
      if (
        service.id === "custom" &&
        (body.key || body.reuseKey ||
          normalizeBaseUrl(service.baseUrl ?? "") !== (cp?.baseUrl ?? "") ||
          service.authMode !== (cp?.authMode ?? "keyless") ||
          !customBindingMatches(cp, customAuthState().binding))
      ) {
        const result = await applyCustomServiceMutation("save", {
          baseUrl: service.baseUrl,
          authMode: service.authMode,
          manualModels: service.models.filter(m => m.manual).map(m => m.id),
          reuseKey: body.reuseKey,
          ...(body.key ? { key: body.key } : {}),
        }, service);
        if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
        return Response.json({ ...servicesForEditor(), ...(result.discoveryWarning ? { discoveryWarning: scrub(result.discoveryWarning) } : {}) });
      } else {
        if (service.managed && service.type === "openai" && service.baseUrl &&
          (!known || service.baseUrl !== known.baseUrl || service.type !== known.type || service.authMode !== known.authMode || body.key)) {
          const key = service.authMode === "apiKey" ? body.key || serviceCredential(service) : undefined;
          discovered = await discoverModels(service.baseUrl, key);
          if (!discovered.ok) discoveryWarning = discovered.error;
        }
        if (body.key) {
          if (service.managed)
            authStore.setAuthVar(serviceKeyName(service.id), String(body.key));
          else {
            const name = AUTH_PROVIDER_KEYS.find((p) => p.id === service.id)?.envVar;
            if (!name || !saveKey(name, String(body.key)).ok)
              return Response.json({ error: "key_not_editable" }, { status: 400 });
          }
        }
      }
      const latest = readModelServices(readSettings(), true);
      latest.providers = latest.providers.filter((p) => p.id !== service.id).concat(service);
      writeServices(latest, service.id === "custom");
      if (discovered?.ok) setGatewayModels(service.id, service.baseUrl!, discovered.models);
      return Response.json({ ...servicesForEditor(), ...(discoveryWarning ? { discoveryWarning: scrub(discoveryWarning) } : {}) });
    }
    if (!known)
      return Response.json({ error: "save_provider_first" }, { status: 400 });
    const service = modelServiceSchema.parse(known);
    if ((body.action === "discover" || body.action === "test") && "keyNeedsReentry" in known && known.keyNeedsReentry)
      return Response.json({ error: "new_key_required" }, { status: 400 });
    if (body.action === "discover") {
      if (service.type === "cli")
        return Response.json({ error: "cli_discovery_unavailable" }, { status: 400 });
      const key = serviceCredential(service),
        anthropic =
          service.type === "anthropic" ||
          piModels().getModels(service.id)[0]?.api === "anthropic-messages";
      if (anthropic) {
        const res = await fetch(
          modelServiceUrl(service.baseUrl ?? "", "models"),
          {
            headers: {
              "x-api-key": key ?? "",
              "anthropic-version": "2023-06-01",
            },
            signal: AbortSignal.timeout(15000),
            redirect: "error",
          },
        );
        if (!res.ok)
          return Response.json(
            { error: `HTTP ${res.status}` },
            { status: 502 },
          );
        const json = await res.json();
        return Response.json({
          models: (json.data ?? []).map((m: { id: string }) => ({ id: m.id })),
        });
      }
      const result = await discoverModels(service.baseUrl ?? "", key);
      if (result.ok && (service.id === "custom" || service.managed)) setGatewayModels(service.id, service.id === "custom" ? readSettings()?.customProvider?.baseUrl ?? service.baseUrl ?? "" : service.baseUrl ?? "", result.models);
      return result.ok
        ? Response.json({ models: result.models, available: modelCatalog().models })
        : Response.json({ error: scrub(result.error) }, { status: 502 });
    }
    if (body.action === "test") {
      if (service.type === "cli" && !providerKeyPresent(service.id))
        return Response.json({ error: "claude_code_unavailable" }, { status: 400 });
      const id = body.model ?? service.models.find((m) => m.enabled)?.id;
      if (!id) return Response.json({ error: "select_model" }, { status: 400 });
      const start = performance.now(),
        engine = piEngineForSpec({
          provider: service.id,
          id,
          thinkingLevel: "off",
        });
      const result = await engine
        .streamFn(
          engine.model,
          normalizeContext({
            messages: [
              { role: "user", content: "Reply OK.", timestamp: Date.now() },
            ],
          }),
          { maxTokens: 16, signal: AbortSignal.timeout(45000) },
        )
        .result();
      return Response.json({
        ok: result.stopReason === "stop",
        latencyMs: Math.round(performance.now() - start),
        ...(result.stopReason !== "stop"
          ? { error: scrub(result.errorMessage ?? result.stopReason) }
          : {}),
      });
    }
    return Response.json({ error: "unknown_action" }, { status: 400 });
  } catch (error) {
    return Response.json(
      { error: scrub(error instanceof Error ? error.message : String(error)) },
      { status: error instanceof StoreFileError ? 500 : 400 },
    );
  }
}
