import { serviceLevels, readModelServices, savedCustomServiceModels } from "../core/model-services.ts";
import { authStore } from "../store/auth.ts";
import { currentServicePolicy, managedServiceProvider, applyServiceModel, selectableServiceModels, withModelServiceQuery } from "./model-service-runtime.ts";
import { gatewayRevision, liveGatewayModels } from "./gateway-models.ts";
/**
 * The custom OpenAI-compatible endpoint: turns the user's non-secret config
 * (base URL + discovered models) into a pi-ai provider registered in
 * `piModels()`, so its models fill the same slots as any built-in. Keyless
 * local servers work via a placeholder key resolved at request time.
 */

import { createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { configureProviderSource, piModels } from "../agent/models.ts";
import { readSettings } from "../store/settings.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";
import { AUTH_PROVIDER_KEYS, CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { customBindingMatches } from "../core/custom-provider-auth.ts";
import { customAuthState, customKeyAuthorized } from "./custom-provider-auth.ts";
import {
	CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW,
	CUSTOM_MODEL_DEFAULT_MAX_TOKENS,
	customProviderUsable,
	normalizeBaseUrl,
	modelServiceUrl,
	type CustomModel,
	type CustomModelOverride,
} from "../core/settings.ts";


/** Placeholder bearer for keyless endpoints (the OpenAI client needs *a* key). */
const KEYLESS_PLACEHOLDER = "not-needed";

/** Narrow an unknown to a plain object (not null, not an array). */
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Install the sole custom source: donor settings + explicit authentication.
 * Publication captures a consistent snapshot; an already-started operation
 * cannot acquire a later endpoint's key. No file configuration source exists. */
export function installCustomProviderSource(readAuth = customAuthState, nativeCredential = (name: string) => authStore.authVars()[name]): void {
	let fingerprint: string | undefined;
 const originals = new Map<string, Provider<Api>>();
	configureProviderSource({
		isCustom: (id) => id === CUSTOM_PROVIDER.id || readModelServices(readSettings()).providers.some(p=>p.managed && p.id===id),
 modelPolicy: currentServicePolicy,
		sync(models) {
			const cp = readSettings()?.customProvider;
			// Validate the durable nonce/URL/mode before resolving ANY credential.
			// Keyless reads only the nonsecret marker, never a file/env key.
			const auth = readAuth(cp?.authMode === "apiKey", cp);
			const key = auth.key;
			const ready = customProviderUsable(cp) && auth.readable && customBindingMatches(cp, auth.binding) && (cp.authMode === "keyless" || customKeyAuthorized(cp, auth));
			const services = readModelServices(readSettings());
 const next = JSON.stringify([cp, auth, services, authStore.authVars(), gatewayRevision()]); // Private in-memory fingerprint, never a public revision.
			if (next === fingerprint) return;
			if (ready) {
				const service = services.providers.find(p => p.id === CUSTOM_PROVIDER.id);
				const live = liveGatewayModels(CUSTOM_PROVIDER.id, cp.baseUrl);
				const rows = selectableServiceModels(savedCustomServiceModels(cp, service?.models), live);
				models.setProvider(service?.type === "anthropic"
					? managedServiceProvider({ ...service, models: rows }, undefined, () => key)
					: buildOpenAiCompatibleProvider({
					baseUrl: cp.baseUrl,
					models: rows.map(row => ({ ...row, levels: row.levels ?? row.advertisedLevels })),
					apiKey: key,
				}));
			} else models.deleteProvider(CUSTOM_PROVIDER.id);
			for(const [id,provider] of originals)models.setProvider(provider);
 for (const service of services.providers) {
  if ((service.type === "openai" || service.type === "anthropic") && service.id !== CUSTOM_PROVIDER.id) {
    const original = originals.get(service.id) ?? models.getProvider(service.id);
    if (!service.managed && original && !originals.has(service.id)) originals.set(service.id, original);
    const baseUrl = normalizeBaseUrl(service.baseUrl || (!service.managed ? original?.baseUrl : "") || "");
    if (!baseUrl) {
      models.deleteProvider(service.id);
      continue;
    }
    const live = service.type === "openai" ? liveGatewayModels(service.id, baseUrl) : undefined;
    const nativeKey = AUTH_PROVIDER_KEYS.find((entry) => entry.id === service.id)?.envVar;
    models.setProvider(managedServiceProvider({ ...service, baseUrl }, live,
      !service.managed && nativeKey ? () => nativeCredential(nativeKey) : undefined));
  }
  else {
    const provider = models.getProvider(service.id);
    if (!provider) continue;
    const legacy = service.id === CUSTOM_PROVIDER.id;
    if (!legacy && !originals.has(service.id)) originals.set(service.id, provider);
    const source = legacy ? provider : originals.get(service.id)!;
    // The legacy address is carried by the credential-bound provider.
    const baseUrl = legacy ? source.baseUrl : service.baseUrl || source.baseUrl;
    const projectRows = () => {
      const rows = source.getModels().map((model) => ({
        ...applyServiceModel(model, service.models.find((pin) => pin.id === model.id)),
        ...(!legacy && service.baseUrl ? { baseUrl: service.baseUrl } : {}),
      }));
      if (!legacy) {
        for (const pin of service.models) {
          if (!rows.some((model) => model.id === pin.id) && rows[0]) {
            rows.push(applyServiceModel({ ...rows[0], id: pin.id, name: pin.id }, pin));
          }
        }
      }
      return rows;
    };
    models.setProvider({ ...source, name: service.name, baseUrl, getModels: projectRows, getAllModels: projectRows });
  }
 }
 for(const provider of models.getProviders())if(provider.id.startsWith("service-")&&!services.providers.some(service=>service.id===provider.id))models.deleteProvider(provider.id);
 fingerprint = next;
		},
	});
}

export function customProviderAvailable(): boolean {
	return piModels().getProvider(CUSTOM_PROVIDER.id) !== undefined;
}

/** Map a discovered model to a pi-ai entry: image→input, reasoning→thinking
 *  levels, context/maxTokens→limits. Resolution ladder (owner, 2026-10-27):
 *  the user's pin wins, then the endpoint's own metadata, then the compiled
 *  default — a local server that says nothing (or says 8k) can be corrected.
 *  baseUrl is stamped per-model. */
function toPiModel(
	model: CustomModel,
	baseUrl: string,
	overrides: Record<string, CustomModelOverride>,
): Model<Api> {
	const pin = overrides[model.id];
	return {
		id: model.id,
		name: model.name ?? model.id,
		api: "openai-completions",
		provider: CUSTOM_PROVIDER.id,
		baseUrl,
		// Pin wins; else detected from the endpoint's metadata (see
		// detectReasoning). true makes pi-ai offer the standard levels and send
		// reasoning_effort on the wire; no thinkingLevelMap → the default
		// off/minimal/low/medium/high set.
		reasoning: pin?.reasoning ?? Boolean(model.reasoning),
		...(model.levels?.length ? { thinkingLevelMap: Object.fromEntries(serviceLevels.map(level => [level, model.levels!.includes(level) ? level : null])) } : {}),
		input: model.image ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: pin?.context ?? model.context ?? CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW,
		maxTokens: pin?.maxTokens ?? model.maxTokens ?? CUSTOM_MODEL_DEFAULT_MAX_TOKENS,
		type: "chat",
	};
}

/** Build an OpenAI-compatible provider from parts. baseUrl must be normalized. */
export function buildOpenAiCompatibleProvider(input: {
	baseUrl: string;
	models: readonly CustomModel[];
	/** User pins by model id (see CustomModelOverride) — absent = none. */
	overrides?: Record<string, CustomModelOverride>;
	/** Already resolved for this publication; absent means explicit keyless. */
	apiKey?: string;
}): Provider<Api> {
	const overrides = input.overrides ?? {};
	return createProvider<Api>({
		id: CUSTOM_PROVIDER.id,
		name: CUSTOM_PROVIDER.label,
		baseUrl: input.baseUrl,
		auth: { apiKey: {
			name: `${CUSTOM_PROVIDER.label} API key`,
			resolve: async () => ({ auth: { apiKey: input.apiKey ?? KEYLESS_PLACEHOLDER }, source: input.apiKey ? CUSTOM_PROVIDER.envVar : "keyless" }),
		} },
		models: input.models.map((m) => toPiModel(m, input.baseUrl, overrides)),
		api: withModelServiceQuery(openAICompletionsApi()),
	});
}

/** Re-sync the provider into piModels() (idempotent): usable → rebuild;
 *  not usable → remove. Never throws. */
export function syncCustomProvider(): void {
	piModels();
}

/** Outcome of a model-discovery probe. `status` is the endpoint's HTTP status
 *  when it answered at all, so callers can tell a rejected key from a missing
 *  model list. */
export type DiscoverResult =
	| { ok: true; models: CustomModel[] }
	| { ok: false; error: string; status?: number; fatal?: boolean };

/** Probe GET {baseUrl}/models for model ids. Scheme validated (http/https
 *  only); keyless endpoints answer without a bearer. Non-2xx or unparseable
 *  body → honest error, never a silent empty list. */
export async function discoverModels(baseUrl: string, apiKey?: string): Promise<DiscoverResult> {
	const base = normalizeBaseUrl(baseUrl);
	if (!base) return { ok: false, error: "Base URL must be a valid http(s) URL" };
	const key = apiKey?.trim();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15_000);
	try {
		const res = await fetch(modelServiceUrl(base, "models"), {
			headers: key ? { authorization: `Bearer ${key}` } : {},
			signal: controller.signal,
		});
		if (!res.ok) { await res.body?.cancel(); return { ok: false, error: `Endpoint returned HTTP ${res.status}`, status: res.status }; }
		const body = await readBoundedJson(res, 8 * 1024 * 1024);
		const list = extractModels(body);
		if (list === null) return { ok: false, error: "Endpoint response was not a model list" };
		return { ok: true, models: list };
	} catch (err) {
		return { ok: false, error: controller.signal.aborted ? "Endpoint timed out" : err instanceof Error ? err.message : String(err), fatal: err instanceof CustomBodyLimitError };
	} finally {
		clearTimeout(timer);
	}
}

/** The connect's model list: what the endpoint advertises, plus every typed id
 *  it does not advertise (at default limits, so the pins can correct them).
 *  Discovered metadata always wins over a typed id of the same name. */
export function mergeManualModels(discovered: readonly CustomModel[], manualIds: readonly string[]): CustomModel[] {
	const byId = new Map(discovered.map((m) => [m.id, m]));
	for (const id of manualIds) if (!byId.has(id)) byId.set(id, { id });
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Model rows from a list response ({data:[…]} | {models:[…]} | bare array),
 *  or null if unrecognized. */
function modelRows(body: unknown): unknown[] | null {
	if (Array.isArray(body)) return body;
	if (isRecord(body)) {
		if (Array.isArray(body.data)) return body.data;
		if (Array.isArray(body.models)) return body.models;
	}
	return null;
}

/** Does a /models row advertise image input? Scans the common modality/
 *  capability fields; absent or unrecognized → false (text-only). */
function detectImage(row: Record<string, unknown>): boolean {
	const architecture = isRecord(row.architecture) ? row.architecture : undefined;
	const candidates = [
		architecture?.input_modalities,
		row.input_modalities,
		isRecord(row.modalities) ? row.modalities.input : undefined,
		row.modalities,
		row.supported_modalities,
		row.capabilities,
	];
	for (const c of candidates) {
		if (Array.isArray(c) && c.some((v) => typeof v === "string" && /image|vision/i.test(v))) return true;
	}
	return false;
}

/** Does a /models row advertise image output / image generation capability?
 *  Never treats input modalities as image output. */
function detectImageOutput(row: Record<string, unknown>): boolean {
	if (row.image_output === true || row.imageOutput === true || row.image_generation === true) return true;
	const architecture = isRecord(row.architecture) ? row.architecture : undefined;
	const outputCandidates = [
		architecture?.output_modalities,
		row.output_modalities,
		isRecord(row.modalities) ? row.modalities.output : undefined,
	];
	for (const c of outputCandidates) {
		if (Array.isArray(c) && c.some((v) => typeof v === "string" && /image/i.test(v))) return true;
	}
	const capabilities = row.capabilities;
	if (Array.isArray(capabilities) && capabilities.some((v) => typeof v === "string" && /image[_-]?gen|text[_-]?to[_-]?image|image[_-]?output/i.test(v))) {
		return true;
	}
	if (typeof row.type === "string" && /^image/i.test(row.type)) return true;
	return false;
}

/** Does a /models row advertise reasoning? Metadata only — no name guessing,
 *  because a false positive sends reasoning_effort an endpoint will reject.
 *  Trusted signals: an explicit boolean (reasoning / supports_reasoning /
 *  thinking) or a reasoning token in the capability/parameter lists servers
 *  publish (vLLM + OpenRouter's supported_parameters, capabilities, tags).
 *  Absent or unrecognized → false (thinking stays "off"). */
function detectReasoning(row: Record<string, unknown>): boolean {
	for (const key of ["reasoning", "supports_reasoning", "thinking"] as const) {
		if (row[key] === true) return true;
	}
	const architecture = isRecord(row.architecture) ? row.architecture : undefined;
	const candidates = [row.supported_parameters, row.capabilities, row.tags, architecture?.output_modalities];
	return candidates.some(
		(list) =>
			Array.isArray(list) &&
			list.some((v) => typeof v === "string" && (/reasoning/i.test(v) || v.toLowerCase() === "thinking")),
	);
}

/** First positive integer among `keys` on a row (endpoints name limits
 *  inconsistently). */
function firstPositive(row: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const value = row[key];
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return undefined;
}

// Field names seen in the wild for each limit (first present wins).
const CONTEXT_KEYS = ["max_input_tokens", "context_length", "context_window", "max_context", "n_ctx", "max_seq_len", "max_position_embeddings"] as const;
const MAX_TOKEN_KEYS = ["max_output_tokens"] as const;
// llama.cpp's llama-server nests the runtime context (per slot) under `meta`.
// Its sibling `n_ctx_train` is the model's training maximum, not what the
// server accepts, so it is deliberately not read.
const META_CONTEXT_KEYS = ["n_ctx"] as const;

/** Pull models from a list response (objects with `id` or bare strings), each
 *  with detected image + token limits. Null if the shape is unrecognized. */
export function extractModels(body: unknown): CustomModel[] | null {
	const rows = modelRows(body);
	if (rows === null) return null;
	if (rows.length > 10_000) throw new CustomBodyLimitError("Model list exceeds 10000 entries");
	const byId = new Map<string, CustomModel>();
	for (const row of rows) {
		if (typeof row === "string") {
			if (row.trim()) byId.set(row, { id: row });
			continue;
		}
		if (isRecord(row) && typeof row.id === "string" && row.id.trim()) {
			const model: CustomModel = { id: row.id };
			if (typeof row.display_name === "string") model.name = row.display_name;
			const efforts = row.reasoning_levels ?? row.supported_reasoning_levels;
			if (Array.isArray(efforts)) {
				model.levels = efforts.flatMap(e => typeof e === "string" ? [e] : isRecord(e) && typeof e.effort === "string" ? [e.effort] : []);
				if (model.levels.length) model.reasoning = true;
			}
			if (detectImage(row)) model.image = true;
			if (detectImageOutput(row)) model.imageOutput = true;
			if (detectReasoning(row)) model.reasoning = true;
			const limit = isRecord(row.limit) ? row.limit : {};
			const context =
				firstPositive(row, CONTEXT_KEYS) ??
				(isRecord(row.meta) ? firstPositive(row.meta, META_CONTEXT_KEYS) : undefined) ??
				firstPositive(limit, ["context"]);
			if (context) model.context = context;
			const maxTokens = firstPositive(row, MAX_TOKEN_KEYS) ?? firstPositive(limit, ["output"]);
			if (maxTokens) model.maxTokens = maxTokens;
			byId.set(row.id, model);
		}
	}
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
