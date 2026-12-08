import { piModels, type ResolvedModelSpec } from "../agent/models.ts";
import { AUTH_PROVIDER_KEYS, CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import {
	expandEquivalentModelRoutes,
	imageGenerationModelRank,
	isImageGenerationModel,
	isTextChatModel,
	lightweightTextRank,
	sameCanonicalModel,
	webResearchModelRank,
	type DiscoverableModel,
} from "../core/model-discovery.ts";
import {
	readModelServices,
	savedCustomServiceModels,
	serviceKeyName,
	serviceModelPolicy,
	type ModelServices,
} from "../core/model-services.ts";
import { modelServiceUrl, normalizeBaseUrl, type CustomModel, type UserSettings } from "../core/settings.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { readSettings } from "../store/settings.ts";
import { customAuthState } from "./custom-provider-auth.ts";
import { customProviderAvailable, extractModels } from "./custom-provider.ts";
import { gatewayModelUnlisted, liveGatewayModels, liveGatewayModelsByBaseUrl, refreshGatewayModels } from "./gateway-models.ts";
import { keyValue, providerKeyPresent } from "./keys.ts";
import { purposeDefault } from "./model-service-runtime.ts";

/** True only when a provider is explicitly configured/keyed (matches modelCatalog federation). */
export function isRuntimeProviderConfigured(
	providerId: string,
	services: ModelServices,
): boolean {
	if (providerId === CUSTOM_PROVIDER.id) return customProviderAvailable();
	if (isExternalCliProvider(providerId)) return providerKeyPresent(providerId);
	const managed = services.providers.find((p) => p.id === providerId && p.managed);
	if (managed) {
		if (!managed.enabled || managed.trashedAt) return false;
		return managed.authMode === "keyless" || Boolean(keyValue(serviceKeyName(managed.id)));
	}
	const builtin = AUTH_PROVIDER_KEYS.find((p) => p.id === providerId);
	if (builtin) return keyValue(builtin.envVar) !== undefined;
	return false;
}

/**
 * Collect all currently registered, keyed, policy-enabled models across providers,
 * carrying online/offline status and discovered image-output capabilities.
 */
export function discoverableRuntimeModels(options?: {
	includeCli?: boolean;
	excludedProvider?: string;
	requireImageInput?: boolean;
	settings?: UserSettings | null;
}): DiscoverableModel[] {
	const includeCli = options?.includeCli ?? false;
	const excludedProvider = options?.excludedProvider;
	const requireImageInput = options?.requireImageInput ?? false;
	const settings = options?.settings ?? readSettings();
	const services = readModelServices(settings);
	const registry = piModels();
	const out: DiscoverableModel[] = [];

	for (const provider of registry.getProviders()) {
		if (excludedProvider && provider.id === excludedProvider) continue;
		if (!includeCli && isExternalCliProvider(provider.id)) continue;
		if (!isRuntimeProviderConfigured(provider.id, services)) continue;
		const savedService = services.providers.find((p) => p.id === provider.id);
		const live = provider.baseUrl ? liveGatewayModels(provider.id, provider.baseUrl) : undefined;
		const liveMap = live ? new Map(live.map((m) => [m.id, m])) : undefined;
		for (const m of registry.getModels(provider.id)) {
			const policy = serviceModelPolicy(services, provider.id, m.id);
			if (policy.available === false) continue;
			if (requireImageInput && !m.input.includes("image")) continue;
			const savedModel = savedService?.models.find((row) => row.id === m.id);
			const liveModel = liveMap?.get(m.id);
			const imageOutput =
				liveModel?.imageOutput ??
				savedModel?.imageOutput ??
				savedModel?.discovered?.imageOutput ??
				isImageGenerationModel({ id: m.id, name: m.name });
			out.push({
				provider: provider.id,
				id: m.id,
				name: m.name,
				image: m.input.includes("image"),
				imageOutput,
				reasoning: m.reasoning,
				offline: gatewayModelUnlisted(provider.id, m.baseUrl, m.id),
				context: m.contextWindow,
				type: m.type,
			});
		}
	}
	return out;
}

/**
 * Expand a preferred model spec into ordered candidates that transparently
 * substitute equivalent channel spellings (e.g. `channel-a/x` ↔ `channel-b/x`).
 */
export function resolveEquivalentSpecs(
	preferred: ResolvedModelSpec,
	pool: readonly DiscoverableModel[],
	options?: { sameProviderOnly?: boolean; includePreferredWhenMissing?: boolean },
): ResolvedModelSpec[] {
	const expanded = expandEquivalentModelRoutes(preferred, pool, {
		sameProviderOnly: options?.sameProviderOnly ?? false,
		includePreferredWhenMissing: options?.includePreferredWhenMissing ?? false,
	});
	return expanded.map((item) => ({
		provider: item.provider,
		id: item.id,
		thinkingLevel: preferred.thinkingLevel,
	}));
}

/** Resolve one purpose slot. Automatic selection may use other routes of the same model. */
export async function resolveTaskModelCandidates(
	purpose: "auxiliary" | "visual",
	settings: UserSettings | null,
	thinkingLevel: ResolvedModelSpec["thinkingLevel"],
	requireImageInput = false,
): Promise<ResolvedModelSpec[]> {
	const selected = readModelServices(settings).defaults[purpose];
	if (selected) return [{ ...selected, thinkingLevel: selected.thinkingLevel ?? thinkingLevel }];
	await refreshGatewayModels();
	const pool = discoverableRuntimeModels({ settings, requireImageInput }).filter((model) => !model.offline && isTextChatModel(model));
	const first = pool.sort((a, b) => lightweightTextRank(a) - lightweightTextRank(b) || a.id.localeCompare(b.id))[0];
	return first ? resolveEquivalentSpecs({ provider: first.provider, id: first.id, thinkingLevel }, pool) : [];
}

/**
 * Build an ordered list of available lightweight text models for auxiliary tasks
 * (translation, review grading, visual planning, graph naming).
 * Zero hardcoded gateway route names.
 */
export function resolveAuxiliaryModelCandidates(options?: {
	purpose?: keyof ModelServices["defaults"];
	defaultThinkingLevel?: ResolvedModelSpec["thinkingLevel"];
	excludedProvider?: string;
	excludeModel?: { provider: string; id: string };
	requireImageInput?: boolean;
	includeCli?: boolean;
	settings?: UserSettings | null;
}): ResolvedModelSpec[] {
	const settings = options?.settings ?? readSettings();
	const services = readModelServices(settings);
	const pool = discoverableRuntimeModels({
		includeCli: options?.includeCli ?? false,
		excludedProvider: options?.excludedProvider,
		requireImageInput: options?.requireImageInput ?? false,
		settings,
	}).filter((m) => isTextChatModel(m));

	const out: ResolvedModelSpec[] = [];
	const seen = new Set<string>();
	const defaultLevel = options?.defaultThinkingLevel ?? "minimal";

	const pushSpec = (spec: ResolvedModelSpec | null | undefined, thinkingFallback = defaultLevel) => {
		if (!spec?.provider || !spec?.id) return;
		if (options?.excludedProvider && spec.provider === options.excludedProvider) return;
		if (!options?.includeCli && isExternalCliProvider(spec.provider)) return;
		const expanded = resolveEquivalentSpecs(
			{ ...spec, thinkingLevel: spec.thinkingLevel ?? thinkingFallback },
			pool,
		);
		for (const candidate of expanded) {
			if (
				options?.excludeModel &&
				candidate.provider === options.excludeModel.provider &&
				candidate.id === options.excludeModel.id
			) {
				continue;
			}
			const key = `${candidate.provider}:${candidate.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(candidate);
		}
	};

	if (options?.purpose) {
		pushSpec(services.defaults[options.purpose]);
	}
	pushSpec(services.defaults.auxiliary);
	pushSpec(resolveSlot(settings?.models?.cheap));

	const ranked = [...pool].sort(
		(a, b) => lightweightTextRank(a) - lightweightTextRank(b) || a.id.localeCompare(b.id),
	);
	for (const m of ranked) {
		if (
			options?.excludeModel &&
			m.provider === options.excludeModel.provider &&
			m.id === options.excludeModel.id
		) {
			continue;
		}
		const key = `${m.provider}:${m.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ provider: m.provider, id: m.id, thinkingLevel: defaultLevel });
	}

	pushSpec(resolveSlot(settings?.models?.strong));
	return out;
}

export function translationModel(): ResolvedModelSpec {
	const candidate = resolveAuxiliaryModelCandidates({
		purpose: "translation",
		defaultThinkingLevel: "minimal",
	})[0];
	if (!candidate) {
		throw new Error("未找到可用的翻译模型，请在「设置 → 模型服务」中选择翻译或辅助小模型。");
	}
	return candidate;
}

/** Find the first enabled OpenAI-compatible gateway in user settings (custom or managed). */
export function resolveConfiguredOpenAiGateway(
	settings?: UserSettings | null,
): { providerId: string; baseUrl: string; apiKey?: string } | null {
	const record = settings ?? readSettings();
	const services = readModelServices(record);
	const customService = services.providers.find((p) => p.id === "custom");
	const cp = record?.customProvider;
	const cpUrl = normalizeBaseUrl(cp?.baseUrl ?? "");
	if (cpUrl && customService?.enabled !== false && !customService?.trashedAt) {
		const apiKey = cp?.authMode === "apiKey"
			? (customAuthState(true, cp).key ?? keyValue("LH_CUSTOM_API_KEY")?.trim())
			: undefined;
		return { providerId: "custom", baseUrl: cpUrl, apiKey };
	}
	for (const provider of services.providers) {
		if (!provider.enabled || provider.trashedAt || provider.type !== "openai") continue;
		const url = normalizeBaseUrl(provider.baseUrl ?? "");
		if (!url) continue;
		const apiKey = provider.authMode === "apiKey"
			? (provider.managed ? keyValue(serviceKeyName(provider.id))?.trim() : keyValue("LH_CUSTOM_API_KEY")?.trim())
			: undefined;
		return { providerId: provider.id, baseUrl: url, apiKey };
	}
	return null;
}

/** Read cached models (live in-memory + saved settings snapshot) for a specific gateway baseUrl. */
export function cachedModelsForGateway(
	baseUrl: string,
	settings?: UserSettings | null,
	providerId?: string,
): Array<CustomModel & { offline?: boolean }> {
	const normalized = normalizeBaseUrl(baseUrl);
	const record = settings ?? readSettings();
	const services = readModelServices(record);

	const live =
		(providerId ? liveGatewayModels(providerId, normalized) : undefined) ??
		liveGatewayModelsByBaseUrl(normalized);

	const matchedService =
		(providerId ? services.providers.find((p) => p.id === providerId) : undefined) ??
		services.providers.find((p) => normalizeBaseUrl(p.baseUrl ?? "") === normalized && !p.trashedAt);
	const cp = record?.customProvider;
	const cpMatches = normalizeBaseUrl(cp?.baseUrl ?? "") === normalized;
	const savedRows = cpMatches
		? savedCustomServiceModels(cp, matchedService?.models)
		: (matchedService?.models ?? []);
	const disabled = new Set(savedRows.filter((r) => r.enabled === false).map((r) => r.id));

	const merged = new Map<string, CustomModel & { offline?: boolean }>();
	if (live) {
		for (const item of live) {
			if (disabled.has(item.id)) continue;
			merged.set(item.id, { ...item, offline: false });
		}
		for (const row of savedRows) {
			if (row.enabled === false) continue;
			const existing = merged.get(row.id);
			if (existing) {
				merged.set(row.id, {
					...existing,
					...(row.imageOutput !== undefined ? { imageOutput: row.imageOutput } : {}),
					...(row.image !== undefined ? { image: row.image } : {}),
				});
			} else if (row.manual) {
				merged.set(row.id, {
					id: row.id,
					name: row.name,
					image: row.image,
					imageOutput: row.imageOutput ?? row.discovered?.imageOutput,
					reasoning: row.reasoning,
					offline: true,
				});
			}
		}
	} else {
		for (const row of savedRows) {
			if (row.enabled === false) continue;
			merged.set(row.id, {
				id: row.id,
				name: row.name ?? row.discovered?.name,
				image: row.image ?? row.discovered?.image,
				imageOutput: row.imageOutput ?? row.discovered?.imageOutput,
				reasoning: row.reasoning ?? row.discovered?.reasoning,
				context: row.context ?? row.discovered?.context,
				maxTokens: row.maxTokens ?? row.discovered?.maxTokens,
				offline: false,
			});
		}
	}
	return [...merged.values()];
}

/**
 * Fetch live `/models` from the configured gateway and report upstream errors.
 */
export async function fetchOrCachedGatewayModels(args: {
	baseUrl: string;
	apiKey?: string;
	fetchImpl?: typeof fetch;
	settings?: UserSettings | null;
	providerId?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<{ models: Array<CustomModel & { offline?: boolean }>; liveFetched: boolean }> {
	const normalized = normalizeBaseUrl(args.baseUrl);
	if (!normalized) throw new Error("Invalid gateway URL");

	const fetchFn = args.fetchImpl ?? globalThis.fetch;
	const timeoutMs = args.timeoutMs ?? 4_000;
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (args.signal) {
		if (args.signal.aborted) controller.abort();
		else args.signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (args.apiKey?.trim()) headers.Authorization = `Bearer ${args.apiKey.trim()}`;
		const res = await fetchFn(modelServiceUrl(normalized, "models"), {
			method: "GET",
			headers,
			signal: controller.signal,
		});
		if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).trim() || res.statusText}`.trim());
		const extracted = extractModels(await res.json());
		if (!extracted) throw new Error("Gateway /models response has no model list");
		const record = args.settings ?? readSettings();
		const services = readModelServices(record);
		const matchedService =
			(args.providerId ? services.providers.find((p) => p.id === args.providerId) : undefined) ??
			services.providers.find((p) => normalizeBaseUrl(p.baseUrl ?? "") === normalized && !p.trashedAt);
		const disabled = new Set((matchedService?.models ?? []).filter((r) => r.enabled === false).map((r) => r.id));
		const liveRows = extracted
			.filter((m) => !disabled.has(m.id))
			.map((m) => ({ ...m, offline: false }));
		return { models: liveRows, liveFetched: true };
	} finally {
		clearTimeout(timer);
		args.signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Resolve ordered image generation model IDs for a gateway endpoint:
 * - Honors explicit model (`preferredModel`), transparently promoting an online
 *   equivalent channel spelling (e.g. `channel-b/image-model` when `channel-a/image-model`
 *   is missing from `/models`) and keeping equivalent channels as failover candidates.
 * - In automatic mode (no explicit model), picks exclusively from discovered/cached
 *   models with image-output capability or image-model naming (zero hardcoded gateway routes).
 */
export function selectImageGenerationCandidates(args: {
	preferredModel?: string;
	gatewayModels: readonly (CustomModel & { offline?: boolean })[];
	liveFetched?: boolean;
}): string[] {
	const pool: DiscoverableModel[] = args.gatewayModels.map((m) => ({
		provider: "gateway",
		id: m.id,
		name: m.name,
		image: m.image,
		imageOutput: m.imageOutput,
		offline: m.offline,
	}));
	const imagePool = pool
		.filter((m) => isImageGenerationModel(m))
		.sort((a, b) => imageGenerationModelRank(a) - imageGenerationModelRank(b) || a.id.localeCompare(b.id));

	const out: string[] = [];
	const seen = new Set<string>();
	const push = (id: string) => {
		const trimmed = id.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		out.push(trimmed);
	};

	const preferred = args.preferredModel?.trim();
	if (preferred) {
		const expanded = expandEquivalentModelRoutes(
			{ provider: "gateway", id: preferred },
			pool,
			{ includePreferredWhenMissing: true },
		);
		for (const item of expanded) {
			// If live /models confirmed the preferred spelling is absent while an online equivalent exists,
			// online equivalents already come first in `expanded`.
			push(item.id);
		}
		for (const img of imagePool) {
			if (!img.offline) push(img.id);
		}
		return out;
	}

	for (const img of imagePool) {
		push(img.id);
	}
	return out;
}

/**
 * Resolve ordered model IDs for gateway web research (`/responses` with `web_search`):
 * - Honors explicit override / user setting first (with equivalent-channel failover).
 * - In automatic mode, ranks available non-local text models from `/models` + cache
 *   without relying on any hardcoded gateway route constant.
 */
export function selectWebResearchCandidates(args: {
	preferredModel?: string;
	gatewayModels: readonly (CustomModel & { offline?: boolean })[];
}): string[] {
	const pool: DiscoverableModel[] = args.gatewayModels.map((m) => ({
		provider: "gateway",
		id: m.id,
		name: m.name,
		image: m.image,
		imageOutput: m.imageOutput,
		offline: m.offline,
	}));
	const textPool = pool
		.filter((m) => isTextChatModel(m))
		.sort((a, b) => webResearchModelRank(a) - webResearchModelRank(b) || a.id.localeCompare(b.id));

	const out: string[] = [];
	const seen = new Set<string>();
	const push = (id: string) => {
		const trimmed = id.trim();
		if (!trimmed || seen.has(trimmed)) return;
		seen.add(trimmed);
		out.push(trimmed);
	};

	const preferred = args.preferredModel?.trim();
	if (preferred) {
		const expanded = expandEquivalentModelRoutes(
			{ provider: "gateway", id: preferred },
			pool,
			{ includePreferredWhenMissing: true },
		);
		for (const item of expanded) push(item.id);
	}

	for (const candidate of textPool) {
		if (preferred && sameCanonicalModel(candidate.id, preferred)) {
			push(candidate.id);
		}
	}
	for (const candidate of textPool) {
		push(candidate.id);
	}
	return out;
}

export function resolvePurposeOrDefault(
	purpose: keyof ModelServices["defaults"],
): ResolvedModelSpec | undefined {
	return purposeDefault(purpose);
}
