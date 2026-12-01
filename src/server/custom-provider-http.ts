/** PR #62's connect/manual-model/offline-pin workflow, with host request
 * and credential-binding boundaries. No secret reaches GET. */
import { randomBytes } from "node:crypto";
import { normalizeBaseUrl, parseModelIds, sanitizeCustomModelOverrides, type CustomProviderSettings } from "../core/settings.ts";
import { customModelSettings, customProviderConnection, readModelServices, savedCustomServiceModels, type ModelService, type ServiceModel } from "../core/model-services.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { readCustomAuth } from "../store/auth.ts";
import { customAuthState, customKeyAuthorized, persistCustomAuth } from "./custom-provider-auth.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { CUSTOM_ADDRESS_CHANGED, type CustomAuthBinding } from "../core/custom-provider-auth.ts";
import { discoverModels, mergeManualModels, syncCustomProvider } from "./custom-provider.ts";
import { setGatewayModels } from "./gateway-models.ts";
import { parseCustomModelOverridesBody } from "./settings-body.ts";

const failure = (error: string, status = 400) => Response.json({ error }, { status });

function response(body: object) {
	return Response.json(body, { headers: { "cache-control": "no-store" } });
}

function customService(record: ReturnType<typeof readSettings>) {
	return readModelServices(record, true).providers.find(provider => provider.id === "custom");
}

export function customProviderGet(request: Request): Response {
	const inspect = new URL(request.url).searchParams.get("authMode") === "apiKey";
	const record = readSettings();
	const cp = record?.customProvider;
	const auth = customAuthState(inspect || cp?.authMode === "apiKey");
	return response({
		baseUrl: cp?.baseUrl ?? "", authMode: cp?.authMode ?? "keyless",
		...customModelSettings(cp ? savedCustomServiceModels(cp, customService(record)?.models) : []),
		keyPresent: Boolean(auth.key), keySource: auth.source,
		keyReuseRequired: Boolean(auth.key) && !customKeyAuthorized(cp, auth),
	});
}

/** Auth pair FIRST, matching config nonce SECOND. Any interrupted/failed
 * cross-file publication is durably unusable, including with a real env key.
 * Best-effort rollback restores the entire old pair, never just its secret. */
function commit(cp: CustomProviderSettings | undefined, service?: ModelService, binding?: CustomAuthBinding, fileKey?: string): void {
	const latest = readSettings() ?? { version: 1 };
	const settings = readModelServices(latest, true);
	const providers = settings.providers.filter(provider => provider.id !== "custom");
	if (service) providers.push(service);
	const oldAuth = binding ? readCustomAuth() : undefined;
	let published = false;
	try {
		if (binding) { persistCustomAuth(binding, fileKey); published = true; }
		const { customProvider: _old, ...rest } = latest;
		writeSettings({
			...rest,
			...(cp ? { customProvider: customProviderConnection(cp) } : {}),
			modelServices: { providers: [...providers, ...(settings.invalid ?? [])], defaults: settings.defaults },
		});
	} catch (error) {
		if (published && oldAuth) {
			try { persistCustomAuth(oldAuth.binding, oldAuth.fileKey()); } catch { /* durable nonce mismatch fails closed after restart */ }
		}
		throw error;
	}
	syncCustomProvider();
}

export async function customProviderMutation(request: Request): Promise<Response> {
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return failure("JSON content-type is required.", 415);
	let body: unknown;
	try {
		// An empty DELETE is an existing client operation.
		body = request.method === "DELETE" ? JSON.parse((await request.text()) || "{}") : await request.json();
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error));
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return failure("Invalid JSON body");
	const action = request.method === "POST" ? "save" : request.method === "DELETE" ? "purge" : request.method === "PATCH" ? "overrides" : undefined;
	if (!action) return failure("Unsupported method", 405);
	try {
		const result = await applyCustomProviderMutation(action, body as Record<string, unknown>);
		return result.ok ? response(result) : failure(result.error, result.status);
	} catch (error) {
		return failure(`Unable to save custom configuration: ${error instanceof Error ? error.message : String(error)}`, 500);
	}
}

type MutationResult =
	| { ok: true; models?: CustomProviderSettings["models"]; overrides?: CustomProviderSettings["overrides"]; discoveryWarning?: string }
	| { ok: false; error: string; status: number };

const rejected = (error: string, status = 400): MutationResult => ({ ok: false, error, status });

function serviceWithModels(service: ModelService | undefined, cp: CustomProviderSettings, models: ServiceModel[]): ModelService {
	return {
		id: "custom", name: /:3425(\/|$)/.test(cp.baseUrl ?? "") ? "Magpie" : CUSTOM_PROVIDER.label,
		type: "openai", enabled: true, managed: false,
		...service,
		baseUrl: cp.baseUrl, authMode: cp.authMode ?? "keyless", models,
	};
}

export async function applyCustomProviderMutation(
	action: "save" | "purge" | "overrides",
	raw: Record<string, unknown>,
	{ allowDiscoveryFailure = false, service }: { allowDiscoveryFailure?: boolean; service?: ModelService } = {},
): Promise<MutationResult> {
	const record = readSettings();
	const cp = record?.customProvider;
	const auth = customAuthState(raw.authMode === "apiKey");
	if (!auth.readable) return rejected("Custom authorization storage is unavailable. No changes were saved.", 500);
	if (action === "purge") {
		commit(undefined, undefined, { version: 1, id: randomBytes(16).toString("hex"), authMode: "disabled" });
		return { ok: true };
	}
	if (action === "overrides") {
		const parsed = parseCustomModelOverridesBody(raw);
		if (!parsed.ok) return rejected(parsed.error);
		if (!cp?.baseUrl) return rejected("No custom endpoint configured");
		const previous = customService(record);
		const saved = savedCustomServiceModels(cp, previous?.models);
		const overrides = sanitizeCustomModelOverrides(parsed.settings, saved.map((m) => m.id));
		const rows = saved.map(({ context: _context, maxTokens: _maxTokens, reasoning: _reasoning, ...row }) => ({ ...row, ...overrides?.[row.id] }));
		commit(cp, serviceWithModels(previous, cp, rows));
		return { ok: true, overrides };
	}
	const base = normalizeBaseUrl(typeof raw.baseUrl === "string" ? raw.baseUrl : "");
	if (!base) return rejected("Base URL must be http(s), with no credentials, query or fragment.");
	if (raw.authMode !== "keyless" && raw.authMode !== "apiKey") return rejected("Choose Keyless or API key authentication.");
	const authMode = raw.authMode;
	if (raw.key !== undefined && typeof raw.key !== "string") return rejected("API key must be a string.");
	const supplied = typeof raw.key === "string" ? raw.key.trim() : undefined;
	if (authMode === "apiKey" && supplied === "") return rejected("Choose Keyless to clear authentication.");
	const envOwned = auth.source === "env";
	if (envOwned && supplied) return rejected("Environment owns the effective key. Change the environment or explicitly reuse that key.");
	// Explicit reuse authorizes the effective credential, not a shadowed file key.
	const hasNewEffectiveKey = Boolean(supplied) && !envOwned;
	const changedTarget = cp?.baseUrl !== base;
	if (authMode === "apiKey" && (changedTarget || !customKeyAuthorized(cp, auth)) && !hasNewEffectiveKey && raw.reuseKey !== true) {
		return rejected(CUSTOM_ADDRESS_CHANGED);
	}
	const effectiveKey = authMode === "apiKey" ? (envOwned ? auth.key : supplied || auth.key) : undefined;
	if (authMode === "apiKey" && !effectiveKey) return rejected("API key mode requires an effective key.");
	const manualModels = parseModelIds(raw.manualModels);
	if (manualModels.length > 10_000) return rejected("Model list exceeds 10000 entries");
	const found = await discoverModels(base, effectiveKey);
	if (!found.ok && (found.redirected || (!allowDiscoveryFailure && (found.fatal || found.status === 401 || found.status === 403)))) {
		return rejected(found.error, 502);
	}
	const latest = readSettings();
	const previousService = customService(latest);
	const sameTarget = latest?.customProvider?.baseUrl === base;
	const previous = sameTarget ? savedCustomServiceModels(latest?.customProvider, previousService?.models) : [];
	const discovered = found.ok ? found.models : previous.flatMap(row => row.discovered ? [{ id: row.id, ...row.discovered }] : []);
	const snapshots = new Map(discovered.map(({ id, ...metadata }) => [id, metadata]));
	const models = mergeManualModels(discovered, manualModels);
	if (models.length > 10_000) return rejected("Model list exceeds 10000 entries");
	const submitted = service?.models ?? [];
	const pins = new Map((service ? submitted : previous).map(pin => [pin.id, pin]));
	const manual = new Set(manualModels);
	const ids = new Set([...manualModels, ...models.map(model => model.id), ...submitted.map(model => model.id)]);
	const rows = [...ids].map((id): ServiceModel => ({
		id, enabled: true, ...pins.get(id), discovered: snapshots.get(id), manual: manual.has(id) ? true : undefined,
	}));
	const id = randomBytes(16).toString("hex");
	const fileKey = authMode === "keyless" ? undefined : supplied && !envOwned ? supplied : auth.fileKey;
	const fileKeyBaseUrl = authMode === "apiKey" ? envOwned ? auth.binding?.fileKeyBaseUrl : base : undefined;
	const binding: CustomAuthBinding = { version: 1, id, baseUrl: base, authMode, ...(fileKey && fileKeyBaseUrl ? { fileKeyBaseUrl } : {}) };
	const connection: CustomProviderSettings = { baseUrl: base, authMode, credentialBindingId: id };
	const updatedService = serviceWithModels(service ?? previousService, connection, rows);
	if (!service) {
		updatedService.enabled = true;
		delete updatedService.trashedAt;
	}
	commit(connection, updatedService, binding, fileKey);
	if (found.ok) setGatewayModels("custom", base, found.models);
	return { ok: true, models: customModelSettings(rows).models, ...(!found.ok ? { discoveryWarning: found.error } : {}) };
}
