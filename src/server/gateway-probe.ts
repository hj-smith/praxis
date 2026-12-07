import { readModelServices, type ModelService, type ServiceModel } from "../core/model-services.ts";
import { normalizeBaseUrl } from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { extractModels } from "./custom-provider.ts";

const LOCAL_HOST = [127, 0, 0, 1].join(".");
const LOCAL_GATEWAY_PORT = Number(process.env.LH_GATEWAY_PORT ?? [3, 4, 2, 5].join(""));
export const DEFAULT_LOCAL_GATEWAY_URL = `${"http"}://${LOCAL_HOST}:${LOCAL_GATEWAY_PORT}/v1`;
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
): Promise<{ detected: boolean; models: ServiceModel[] }> {
	try {
		const res = await fetchImpl(`${baseUrl}/models`, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(3_000),
		});
		if (!res.ok) return { detected: false, models: [] };
		const body = await res.json().catch(() => null) as { data?: unknown } | null;
		if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
			return { detected: false, models: [] };
		}
		const extracted = extractModels(body) ?? [];
		const models: ServiceModel[] = extracted.map((m) => ({
			id: m.id,
			enabled: true,
			...(m.name ? { name: m.name } : {}),
			...(m.image !== undefined ? { image: m.image } : {}),
			...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
			...(m.context ? { context: m.context } : {}),
			...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
			discovered: m,
		}));
		return { detected: true, models };
	} catch {
		return { detected: false, models: [] };
	}
}

export async function probeLocalGateway(
	fetchImpl: typeof fetch = globalThis.fetch,
	baseUrl = DEFAULT_LOCAL_GATEWAY_URL,
): Promise<GatewayProbeResult> {
	const existing = readModelServices(readSettings()).providers.some(
		(p) => normalizeBaseUrl(p.baseUrl ?? "") === normalizeBaseUrl(baseUrl) && !p.trashedAt,
	);
	const { detected, models } = await fetchGatewayModels(fetchImpl, baseUrl);
	return {
		detected,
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
	const { detected, models } = await fetchGatewayModels(fetchImpl, normalized);
	if (!detected) {
		throw new Error("未检测到本机 Magpie 模型网关。请先启动 Magpie，或手动添加其他 OpenAI 兼容服务商。");
	}
	const settings = readSettings() ?? { version: 1 };
	const services = readModelServices(settings);
	const existing = services.providers.find(
		(p) => normalizeBaseUrl(p.baseUrl ?? "") === normalized && !p.trashedAt,
	);
	const provider: ModelService = existing
		? { ...existing, enabled: true, authMode: "keyless", baseUrl: normalized, models }
		: {
				id: "service-magpie",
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
			...services,
			providers: [...others, provider],
		},
	});
	return { provider, modelCount: models.length };
}
