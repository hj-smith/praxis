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
  name: z.string().min(1).max(100),
  type: z.enum(["openai", "anthropic", "builtin", "cli"]),
  baseUrl: z.string().optional(),
  authMode: z.enum(["keyless", "apiKey"]).default("keyless"),
  enabled: z.boolean().default(true),
  models: z.array(serviceModelSchema).default([]),
  managed: z.boolean().default(false),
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
};
export function readModelServices(
  record: { modelServices?: unknown } | null | undefined,
): ModelServices {
  const raw = record?.modelServices as { providers?: unknown; defaults?: unknown } | null | undefined;
  const providers: ModelService[] = [];
  const invalid: unknown[] = [];
  if (Array.isArray(raw?.providers)) {
    for (const provider of raw.providers) {
      const parsed = modelServiceSchema.safeParse(provider);
      if (parsed.success) providers.push(parsed.data);
      else invalid.push(provider);
    }
  }
  const defaults = modelServicesSchema.shape.defaults.safeParse(raw?.defaults);
  return {
    providers,
    defaults: defaults.success ? defaults.data : {},
    ...(invalid.length ? { invalid } : {}),
    ...(!defaults.success ? { invalidDefaults: raw?.defaults } : {}),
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
    available: service?.enabled !== false && model?.enabled !== false,
  };
}
