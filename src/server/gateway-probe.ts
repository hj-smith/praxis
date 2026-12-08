import { randomUUID } from "node:crypto";
import { readModelServices, type ModelService, type ServiceModel } from "../core/model-services.ts";
import { normalizeBaseUrl } from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { extractModels } from "./custom-provider.ts";

export const DEFAULT_LOCAL_GATEWAY_URL = "http://127.0.0.1:3425/v1";
export const MAGPIE_WEBSITE_URL = "https://usemagpie.ai";

export interface GatewayProbeResult {
	detected: boolean;
	baseUrl: string;
	modelsCount: number;
	sampleModels: string[];
	alreadyAdded: boolean;
	websiteUrl: string;
}

async function fetchGatewayModels(
	fetchImpl: typeof fetch,
	baseUrl: string,
): Promise<ServiceModel[]> {
	const res = await fetchImpl(`${baseUrl}/models`, {
		method: "GET",
		headers: { Accept: "application/json" },
		signal: AbortSignal.timeout(3_000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).trim() || res.statusText}`.trim());
	const extracted = extractModels(await res.json());
	if (!extracted) throw new Error("网关的 /models 响应缺少模型列表");
	return extracted.map(({ id, ...discovered }) => ({ id, enabled: true, discovered }));
}

export async function probeLocalGateway(
	fetchImpl: typeof fetch = globalThis.fetch,
	baseUrl = DEFAULT_LOCAL_GATEWAY_URL,
): Promise<GatewayProbeResult> {
	const existing = readModelServices(readSettings()).providers.some(
		(p) => normalizeBaseUrl(p.baseUrl ?? "") === normalizeBaseUrl(baseUrl) && !p.trashedAt,
	);
	const models = await fetchGatewayModels(fetchImpl, baseUrl);
	return {
		detected: true,
		baseUrl,
		modelsCount: models.length,
		sampleModels: models.slice(0, 6).map((m) => m.id),
		alreadyAdded: existing,
		websiteUrl: MAGPIE_WEBSITE_URL,
	};
}

export async function connectLocalGateway(
	fetchImpl: typeof fetch = globalThis.fetch,
	baseUrl = DEFAULT_LOCAL_GATEWAY_URL,
): Promise<{ provider: ModelService; modelCount: number }> {
	const normalized = normalizeBaseUrl(baseUrl);
	const models = await fetchGatewayModels(fetchImpl, normalized);
	const settings = readSettings() ?? { version: 1 };
	const services = readModelServices(settings, true);
	const existing = services.providers.find(
		(p) => normalizeBaseUrl(p.baseUrl ?? "") === normalized && !p.trashedAt,
	);
	const rows = new Map(existing?.models.map((model) => [model.id, model]));
	for (const model of models) rows.set(model.id, { ...model, ...rows.get(model.id), discovered: model.discovered });
	const occupied = [...services.providers, ...(services.invalid ?? [])].some((row) =>
		row && typeof row === "object" && "id" in row && row.id === "service-magpie");
	const provider: ModelService = existing
		? { ...existing, enabled: true, models: [...rows.values()] }
		: {
				id: occupied ? `service-${randomUUID()}` : "service-magpie",
				name: "Magpie",
				type: "openai",
				baseUrl: normalized,
				authMode: "keyless",
				enabled: true,
				managed: true,
				models,
			};
	const others = services.providers.filter((p) => p.id !== provider.id);
	writeSettings({
		...settings,
		modelServices: {
			defaults: services.defaults,
			providers: [...others, provider, ...(services.invalid ?? [])],
		},
	});
	return { provider, modelCount: models.length };
}
