/** PR #62's connect/manual-model/offline-pin workflow, with host request
 * and credential-binding boundaries. No secret reaches GET. */
import { randomBytes } from "node:crypto";
import { normalizeBaseUrl, parseModelIds, sanitizeCustomModelOverrides, type CustomProviderSettings } from "../core/settings.ts";
import { customModelSettings, customProviderConnection, readModelServices, savedCustomServiceModels, type ModelService, type ServiceModel } from "../core/model-services.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { readCustomAuth } from "../store/auth.ts";
import { customAuthState, customKeyAuthorized, persistCustomAuth } from "./custom-provider-auth.ts";
import { authEnvRecord } from "../core/auth-env.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { StoreFileError, storeFileErrorResponse } from "../store/read-file.ts";
import { type CustomAuthBinding } from "../core/custom-provider-auth.ts";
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
	try {
		const auth = customAuthState(inspect || cp?.authMode === "apiKey");
		return response({
			baseUrl: cp?.baseUrl ?? "", authMode: cp?.authMode ?? "keyless",
			...customModelSettings(cp ? savedCustomServiceModels(cp, customService(record)?.models) : []),
			keyPresent: Boolean(auth.key), keySource: auth.source,
			keyReuseRequired: Boolean(auth.key) && !customKeyAuthorized(cp, auth),
		});
	} catch (error) {
		return storeFileErrorResponse(error) ?? failure(error instanceof Error ? error.message : String(error), 500);
	}
}

/** Auth pair FIRST, matching config nonce SECOND. Any interrupted/failed
 * cross-file publication is durably unusable, including with a real env key.
 * Best-effort rollback restores the entire old pair, never just its secret. */
function commit(cp: CustomProviderSettings | undefined, service?: ModelService, binding?: CustomAuthBinding, fileKey?: string): void {
	const latest = readSettings() ?? { version: 1 };
	const settings = readModelServices(latest, true);
	const providers = settings.providers.filter(provider => provider.id !== "custom");
	if (service) providers.push(service);
	let oldAuth: ReturnType<typeof readCustomAuth> | undefined;
	if (binding) {
		try { oldAuth = readCustomAuth(); }
		catch (error) { if (!(error instanceof StoreFileError) || !fileKey) throw error; }
	}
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
		id: "custom", name: CUSTOM_PROVIDER.label,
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
	if (!base && typeof raw.baseUrl === "string" && raw.baseUrl.trim()) return rejected("Base URL must be http(s), with no credentials or fragment.");
	if (raw.authMode !== "keyless" && raw.authMode !== "apiKey") return rejected("Choose Keyless or API key authentication.");
	const authMode = raw.authMode;
	if (raw.key !== undefined && typeof raw.key !== "string") return rejected("API key must be a string.");
	const supplied = typeof raw.key === "string" ? raw.key.trim() : undefined;
	let auth: ReturnType<typeof customAuthState>;
	try { auth = customAuthState(authMode === "apiKey"); }
	catch (error) {
		if (!(error instanceof StoreFileError) || !supplied) throw error;
		auth = { readable: false, source: "none" };
	}
	const trustedDestination = Boolean(base && cp?.baseUrl && customKeyAuthorized(cp, auth)
		&& new URL(cp.baseUrl).origin === new URL(base).origin);
	// A draft can always be saved. Cross-origin key reuse needs the existing
	// reuse choice, or an explicitly supplied key for this destination.
	const reuse = raw.reuseKey === true || trustedDestination;
	const inheritedEnv = process.env.LH_IGNORE_ENV_KEYS !== "1" && authEnvRecord().realEnv.has(CUSTOM_PROVIDER.envVar)
		? process.env[CUSTOM_PROVIDER.envVar]
		: undefined;
	const reuseEnv = Boolean(!trustedDestination && raw.reuseKey === true && inheritedEnv);
	const effectiveKey = authMode === "apiKey" ? supplied || (reuse ? (reuseEnv ? inheritedEnv : auth.key) : undefined) : undefined;
	const manualModels = parseModelIds(raw.manualModels);
	const found = base ? await discoverModels(base, effectiveKey) : undefined;
	if (found && !found.ok && !allowDiscoveryFailure && (found.fatal || found.status === 401 || found.status === 403)) {
		return rejected(found.error, 502);
	}
	const latest = readSettings();
	const previousService = customService(latest);
	const sameTarget = latest?.customProvider?.baseUrl === base;
	const previous = sameTarget ? savedCustomServiceModels(latest?.customProvider, previousService?.models) : [];
	const discovered = found?.ok ? found.models : previous.flatMap(row => row.discovered ? [{ id: row.id, ...row.discovered }] : []);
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
	const fileKey = authMode === "apiKey" ? supplied || auth.fileKey : undefined;
	const fileKeyBaseUrl = supplied || (reuse && !reuseEnv && auth.source === "file") ? base : auth.binding?.fileKeyBaseUrl;
	const authorizedBase = authMode === "keyless" || effectiveKey ? base : "";
	const binding: CustomAuthBinding = {
		version: 1, id,
		...(authorizedBase ? { baseUrl: authorizedBase, authMode } : { authMode: "disabled" as const }),
		...(fileKey && fileKeyBaseUrl ? { fileKeyBaseUrl } : {}),
	};
	const connection: CustomProviderSettings = { baseUrl: base, authMode, credentialBindingId: id };
	const updatedService = serviceWithModels(service ?? previousService, connection, rows);
	if (!service) {
		updatedService.enabled = true;
		delete updatedService.trashedAt;
	}
	commit(connection, updatedService, binding, fileKey);
	if (found?.ok) setGatewayModels("custom", base, found.models);
	return { ok: true, models: customModelSettings(rows).models, ...(found && !found.ok ? { discoveryWarning: found.error } : {}) };
}
