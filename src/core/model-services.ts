import { ULTRA } from "./thinking-level-value.ts";
import { z } from "zod";
import type { CustomModel, CustomProviderSettings } from "./settings.ts";
export const serviceLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  ULTRA,
] as const;
export const serviceModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  manual: z.literal(true).optional(),
  /** Last advertised metadata, kept apart from user overrides. */
  discovered: z.object({
    name: z.string().optional(),
    levels: z.array(z.string()).optional(),
    image: z.boolean().optional(),
    imageOutput: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    context: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
  }).optional(),
  advertisedLevels: z.array(z.string()).optional(),
  enabled: z.boolean().default(true),
  context: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  image: z.boolean().optional(),
  imageOutput: z.boolean().optional(),
  tools: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  levels: z.array(z.enum(serviceLevels)).min(1).optional(),
  thinkingLevel: z.enum(serviceLevels).optional(),
});
export const modelServiceSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(""),
  type: z.enum(["openai", "anthropic", "builtin", "cli"]),
  baseUrl: z.string().optional(),
  authMode: z.enum(["keyless", "apiKey"]).default("keyless"),
  enabled: z.boolean().default(true),
  models: z.array(serviceModelSchema).default([]),
  managed: z.boolean().default(false),
  trashedAt: z.string().optional(),
});
export const modelPurposes = [
  "teaching",
  "practice",
  "language",
  "review",
  "visual",
  "translation",
  "speechTidy",
  "backup",
  "webResearch",
  "imageGeneration",
  "auxiliary",
] as const;
export const purposeModelSchema = z.object({
  provider: z.string().min(1),
  id: z.string().min(1),
  thinkingLevel: z.enum(serviceLevels).optional(),
});
export const modelServicesSchema = z.object({
  providers: z.array(modelServiceSchema).default([]),
  defaults: z
    .object({
      teaching: purposeModelSchema.optional(),
      practice: purposeModelSchema.optional(),
      language: purposeModelSchema.optional(),
      review: purposeModelSchema.optional(),
      visual: purposeModelSchema.optional(),
      translation: purposeModelSchema.optional(),
      speechTidy: purposeModelSchema.optional(),
      backup: purposeModelSchema.optional(),
      webResearch: purposeModelSchema.optional(),
      imageGeneration: purposeModelSchema.optional(),
      auxiliary: purposeModelSchema.optional(),
    })
    .default({}),
});
export type ServiceModel = z.infer<typeof serviceModelSchema>;
export type ModelService = z.infer<typeof modelServiceSchema>;
export type ModelServices = z.infer<typeof modelServicesSchema> & {
  invalid?: unknown[];
  trashed?: ModelService[];
};
function readableFields(value: unknown, shape: z.ZodRawShape): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(shape).flatMap(([key, schema]) => {
    const parsed = (schema as z.ZodType).safeParse((value as Record<string, unknown>)[key]);
    return parsed.success && parsed.data !== undefined ? [[key, parsed.data]] : [];
  }));
}

export function readModelServices(
  record: { modelServices?: unknown } | null | undefined,
  includeTrashed = false,
): ModelServices {
  const raw = record?.modelServices as { providers?: unknown; defaults?: unknown } | null | undefined;
  const providers: ModelService[] = [];
  const trashed: ModelService[] = [];
  const invalid: unknown[] = [];
  if (Array.isArray(raw?.providers)) {
    for (const provider of raw.providers) {
      const fields = readableFields(provider, modelServiceSchema.shape);
      const rows = (provider as { models?: unknown } | null)?.models;
      const models = Array.isArray(rows) ? rows.flatMap(row => {
        const fields = readableFields(row, serviceModelSchema.shape);
        const result = serviceModelSchema.loose().safeParse({
          ...Object.fromEntries(Object.entries(row ?? {}).filter(([key]) => !(key in serviceModelSchema.shape))),
          ...fields,
        });
        return result.success ? [result.data] : [];
      }) : [];
      const parsed = modelServiceSchema.loose().safeParse({
        ...Object.fromEntries(Object.entries(provider ?? {}).filter(([key]) => !(key in modelServiceSchema.shape))),
        type: fields.managed || fields.id === "custom" ? "openai" : "builtin",
        ...fields,
        baseUrl: fields.baseUrl,
        trashedAt: fields.trashedAt,
        models,
      });
      if (!parsed.success) invalid.push(provider);
      else if (parsed.data.trashedAt && !includeTrashed) trashed.push(parsed.data);
      else providers.push(parsed.data);
    }
  }
  const defaults = modelServicesSchema.shape.defaults.parse(readableFields(raw?.defaults, modelServicesSchema.shape.defaults.unwrap().shape));
  for (const purpose of modelPurposes) {
    if (trashed.some((service) => service.id === defaults[purpose]?.provider)) delete defaults[purpose];
  }
  return {
    providers,
    defaults,
    ...(trashed.length ? { trashed } : {}),
    ...(invalid.length ? { invalid } : {}),
  };
}
/** Read old custom rows until a model write moves them to the service. */
export function savedCustomServiceModels(cp: CustomProviderSettings | undefined, saved: ServiceModel[] = []): ServiceModel[] {
  const rows = new Map<string, ServiceModel>();
  for (const id of cp?.manualModels ?? []) {
    rows.set(id, { id, enabled: true, ...cp?.overrides?.[id], manual: true });
  }
  for (const { id, ...discovered } of cp?.models ?? []) {
    rows.set(id, { id, enabled: true, ...rows.get(id), discovered, ...cp?.overrides?.[id] });
  }
  for (const pin of saved) rows.set(pin.id, { ...rows.get(pin.id), ...pin });
  return [...rows.values()];
}

export function customProviderConnection(cp: CustomProviderSettings): CustomProviderSettings {
  const { models: _models, manualModels: _manual, overrides: _overrides, ...connection } = cp;
  return connection;
}

/** Model data in the shape used by the legacy endpoint and settings response. */
export function customModelSettings(rows: ServiceModel[]) {
  const models: CustomModel[] = rows.map(row => ({ id: row.id, ...row.discovered })).sort((a, b) => a.id.localeCompare(b.id));
  const manualModels = rows.filter(row => row.manual).map(row => row.id);
  const overrides = Object.fromEntries(rows.flatMap(({ id, context, maxTokens, reasoning }) => {
    const pin = {
      ...(context !== undefined ? { context } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    };
    return Object.keys(pin).length ? [[id, pin]] : [];
  }));
  return { models, manualModels, overrides };
}

export const serviceKeyName = (id: string) =>
  `LH_SERVICE_${id.replace(/[^a-zA-Z0-9]/g, "_")}`;

export function serviceModelPolicy(
  settings: ModelServices,
  provider: string,
  id: string,
) {
  const service = settings.providers.find((service) => service.id === provider);
  const model = service?.models.find((model) => model.id === id);
  return {
    ...model,
    available: !settings.trashed?.some((service) => service.id === provider)
      && !service?.trashedAt && service?.enabled !== false && model?.enabled !== false,
  };
}
