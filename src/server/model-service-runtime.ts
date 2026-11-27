import { createProvider, type Api, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { readSettings } from "../store/settings.ts";
import { authStore } from "../store/auth.ts";
import {
  readModelServices,
  serviceModelPolicy,
  type ModelService,
  type ServiceModel,
 serviceLevels,
} from "../core/model-services.ts";
import { normalizeBaseUrl, type CustomModel } from "../core/settings.ts";
export const serviceKeyName = (id: string) =>
  `LH_SERVICE_${id.replace(/[^a-zA-Z0-9]/g, "_")}`;
export const currentServicePolicy = (provider: string, id: string) =>
  serviceModelPolicy(readModelServices(readSettings()), provider, id);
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
/** The gateway's live list with saved per-model settings laid over it;
 *  saved models the gateway no longer lists drop out. */
export function liveServiceModels(saved: ServiceModel[], live: CustomModel[]): ServiceModel[] {
  return live.map((model) => ({
    id: model.id,
    enabled: true,
    ...(model.name ? { name: model.name } : {}),
    ...(model.image !== undefined ? { image: model.image } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.context ? { context: model.context } : {}),
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    ...(model.levels?.length ? { advertisedLevels: model.levels } : {}),
    ...(supportedLevels(model.levels).length ? { levels: supportedLevels(model.levels) } : {}),
    ...saved.find((pin) => pin.id === model.id),
  }));
}
export function managedServiceProvider(service: ModelService, live?: CustomModel[]) {
  const baseUrl = normalizeBaseUrl(service.baseUrl ?? "");
  if (!baseUrl) throw new Error("invalid_base_url");
  const rows = live ? liveServiceModels(service.models, live) : service.models;
  return createProvider<Api>({
    id: service.id,
    name: service.name,
    baseUrl,
    auth: {
      apiKey: {
        name: service.name,
        resolve: async () => {
          const key = service.authMode === "apiKey" ? authStore.authVars()[serviceKeyName(service.id)] : undefined;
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
    api:
      service.type === "anthropic"
        ? anthropicMessagesApi()
        : openAICompletionsApi(),
  });
}

export function purposeDefault(
  purpose: keyof import("../core/model-services.ts").ModelServices["defaults"],
) {
  return readModelServices(readSettings()).defaults[purpose];
}
