import { createProvider, type Api, type Model, type ProviderStreams, type StreamOptions } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { settingsStore } from "../store/settings.ts";
import { authStore } from "../store/auth.ts";
import {
  readModelServices,
  serviceKeyName,
  serviceModelPolicy,
  type ModelService,
  type ServiceModel,
  serviceLevels,
} from "../core/model-services.ts";
import { normalizeBaseUrl, type CustomModel } from "../core/settings.ts";
import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import { resolveSlot } from "../core/settings-resolution.ts";

export { serviceKeyName };

export const currentServicePolicy = (provider: string, id: string) =>
  serviceModelPolicy(readModelServices(settingsStore.readSettings()), provider, id);

export function applyServiceModel(
  model: Model<Api>,
  pin?: ServiceModel,
): Model<Api> {
  if (!pin) return model;
  return {
    ...model,
    name: pin.name ?? model.name,
    contextWindow: pin.context ?? model.contextWindow,
    maxTokens: pin.maxTokens ?? model.maxTokens,
    reasoning: pin.reasoning ?? model.reasoning,
    input:
      pin.image === undefined
        ? model.input
        : pin.image
          ? ["text", "image"]
          : ["text"],
    ...(pin.levels
      ? {
          thinkingLevelMap: Object.fromEntries(
            serviceLevels.map((level) => [level, pin.levels!.includes(level) ? level : null]),
          ),
        }
      : {}),
  } as Model<Api>;
}

const supportedLevels = (levels: string[] | undefined) =>
  (levels ?? []).filter((level): level is (typeof serviceLevels)[number] => (serviceLevels as readonly string[]).includes(level));

function modelMetadata(model: Omit<CustomModel, "id">) {
  const levels = supportedLevels(model.levels);
  return {
    ...(model.name ? { name: model.name } : {}),
    ...(model.image !== undefined ? { image: model.image } : {}),
    ...(model.imageOutput !== undefined ? { imageOutput: model.imageOutput } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.context ? { context: model.context } : {}),
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    ...(model.levels?.length ? { advertisedLevels: model.levels } : {}),
    ...(levels.length ? { levels } : {}),
  };
}

export function liveServiceModels(saved: ServiceModel[], live?: readonly CustomModel[]): ServiceModel[] {
  const pins = new Map(saved.map((pin) => [pin.id, pin]));
  const rows = (live ?? []).map(({ id, ...discovered }): ServiceModel => {
    const pin = pins.get(id);
    pins.delete(id);
    return { id, enabled: true, ...modelMetadata(discovered), ...pin, discovered };
  });
  return rows.concat([...pins.values()].map(pin => ({ ...modelMetadata(pin.discovered ?? {}), ...pin })));
}

export function selectableServiceModels(saved: ServiceModel[], live?: readonly CustomModel[]): ServiceModel[] {
  const rows = liveServiceModels(saved, live);
  if (!live) return rows;
  const advertised = new Set(live.map(model => model.id));
  return rows.filter(row => row.manual || advertised.has(row.id));
}

/** SDKs append the resource path to baseURL. Attach saved query parameters
 * after that step so they reach both OpenAI and Anthropic request URLs. */
export function withModelServiceQuery(api: ProviderStreams): ProviderStreams {
  function request(model: Model<Api>, options?: StreamOptions) {
    const base = new URL(model.baseUrl);
    const params = base.searchParams;
    const query = [...params];
    base.search = "";
    const send = options?.fetch ?? globalThis.fetch;
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === base.origin) {
        for (const [name, value] of query) url.searchParams.append(name, value);
      }
      return send(input instanceof Request ? new Request(url, input) : url, init);
    };
    return { model: { ...model, baseUrl: base.toString().replace(/\/$/, "") }, options: { ...options, fetch } };
  }
  return {
    ...api,
    stream(model, context, options) {
      if (!model.baseUrl.includes("?")) return api.stream(model, context, options);
      const routed = request(model, options);
      return api.stream(routed.model, context, routed.options);
    },
    streamSimple(model, context, options) {
      if (!model.baseUrl.includes("?")) return api.streamSimple(model, context, options);
      const routed = request(model, options);
      return api.streamSimple(routed.model, context, { ...options, fetch: routed.options.fetch });
    },
  };
}

export function managedServiceProvider(service: ModelService, live?: CustomModel[], credential = () => authStore.authVars()[serviceKeyName(service.id)]) {
  const baseUrl = normalizeBaseUrl(service.baseUrl ?? "");
  if (!baseUrl) throw new Error("invalid_base_url");
  const rows = selectableServiceModels(service.models, live);
  return createProvider<Api>({
    id: service.id,
    name: service.name,
    baseUrl,
    auth: {
      apiKey: {
        name: service.name,
        resolve: async () => {
          const key = service.authMode === "apiKey" ? credential() : undefined;
          if (service.authMode === "apiKey" && !key)
            throw new Error("provider_key_missing");
          return { auth: { apiKey: key ?? "not-needed" }, source: "file" };
        },
      },
    },
    models: rows.map((pin) =>
      applyServiceModel(
        {
          id: pin.id,
          name: pin.id,
          provider: service.id,
          api:
            service.type === "anthropic"
              ? "anthropic-messages"
              : "openai-completions",
          baseUrl,
          reasoning: pin.reasoning ?? false,
          input: pin.image ? ["text", "image"] : ["text"],
          contextWindow: pin.context ?? 128000,
          maxTokens: pin.maxTokens ?? 8192,
          type: "chat",
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        } as Model<Api>,
        pin,
      ),
    ),
    api: withModelServiceQuery(service.type === "anthropic" ? anthropicMessagesApi() : openAICompletionsApi()),
  });
}

export type RuntimeModelPurpose =
  | keyof import("../core/model-services.ts").ModelServices["defaults"]
  | "prober";

const HIGH_THINKING_LEVELS = new Set(["high", "xhigh", "max", "ultra"]);

export function capThinkingAtMedium<T extends string | undefined>(level: T): T | "medium" {
  if (!level) return level;
  return HIGH_THINKING_LEVELS.has(level) ? "medium" : level;
}

/** Auto-derive a fast L2 model from the user's configured `cheap` slot without
 *  asking the user to fill extra purpose forms. */
export function deriveFastL2Default(settings = settingsStore.readSettings()) {
  const cheap = resolveSlot(settings?.models?.cheap);
  if (!cheap) return undefined;
  return {
    provider: cheap.provider,
    id: cheap.id,
    thinkingLevel: (capThinkingAtMedium(cheap.thinkingLevel) ?? "medium") as
      | (typeof serviceLevels)[number]
      | undefined,
  };
}

export function purposeDefault(
  purpose: RuntimeModelPurpose,
  settings = settingsStore.readSettings(),
) {
  const services = readModelServices(settings);
  if (purpose === "prober") {
    const rawProber = (services.defaults as Record<string, { provider: string; id: string; thinkingLevel?: (typeof serviceLevels)[number] } | undefined>).prober;
    if (rawProber) return rawProber;
    return services.defaults.review ?? deriveFastL2Default(settings);
  }
  const configured = services.defaults[purpose];
  if (configured) return configured;
  if (purpose === "review") return deriveFastL2Default(settings);
  return undefined;
}

export function desktopAuxiliaryModel() {
  const slots = settingsStore.readSettings()?.models;
  return [resolveSlot(slots?.cheap), resolveSlot(slots?.strong)]
    .find((spec) => spec && !isExternalCliProvider(spec.provider)) ?? undefined;
}
