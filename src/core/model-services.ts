import { ULTRA } from "./thinking-level-value.ts";
import { z } from "zod";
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
  id: z.string().min(1).max(256),
  name: z.string().optional(),
  advertisedLevels: z.array(z.string()).optional(),
  enabled: z.boolean().default(true),
  context: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  image: z.boolean().optional(),
  tools: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  levels: z.array(z.enum(serviceLevels)).min(1).optional(),
  thinkingLevel: z.enum(serviceLevels).optional(),
});
export const modelServiceSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1),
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
    })
    .default({}),
});
export type ServiceModel = z.infer<typeof serviceModelSchema>;
export type ModelService = z.infer<typeof modelServiceSchema>;
export type ModelServices = z.infer<typeof modelServicesSchema> & {
  invalid?: unknown[];
  invalidDefaults?: unknown;
  trashed?: ModelService[];
};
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
      const parsed = modelServiceSchema.safeParse(provider);
      if (!parsed.success) invalid.push(provider);
      else if (parsed.data.trashedAt && !includeTrashed) trashed.push(parsed.data);
      else providers.push(parsed.data);
    }
  }
  const parsedDefaults = modelServicesSchema.shape.defaults.safeParse(raw?.defaults);
  const defaults = parsedDefaults.success ? parsedDefaults.data : {};
  for (const purpose of modelPurposes) {
    if (trashed.some((service) => service.id === defaults[purpose]?.provider)) delete defaults[purpose];
  }
  return {
    providers,
    defaults,
    ...(trashed.length ? { trashed } : {}),
    ...(invalid.length ? { invalid } : {}),
    ...(!parsedDefaults.success ? { invalidDefaults: raw?.defaults } : {}),
  };
}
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
