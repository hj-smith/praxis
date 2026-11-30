/** PR #62's connect/manual-model/offline-pin workflow, with host request
 * and credential-binding boundaries. No secret reaches GET. */
import { randomBytes } from "node:crypto";
import { normalizeBaseUrl, parseModelIds, sanitizeCustomModelOverrides, type CustomProviderSettings } from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { readCustomAuth } from "../store/auth.ts";
import { customAuthState, customKeyAuthorized, persistCustomAuth } from "./custom-provider-auth.ts";
import { CUSTOM_ADDRESS_CHANGED, type CustomAuthBinding } from "../core/custom-provider-auth.ts";
import { desktopAPIAuthorized } from "./desktop-access.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { discoverModels, mergeManualModels, syncCustomProvider } from "./custom-provider.ts";
import { parseCustomModelOverridesBody } from "./settings-body.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";

const failure = (error: string, status = 400) => Response.json({ error }, { status });

function response(body: object) {
	return Response.json(body, { headers: { "cache-control": "no-store" } });
}

export function customProviderGet(request: Request): Response {
	const inspect = new URL(request.url).searchParams.get("authMode") === "apiKey";
	const cp = readSettings()?.customProvider;
	const auth = customAuthState(inspect || cp?.authMode === "apiKey");
	return response({
		baseUrl: cp?.baseUrl ?? "", authMode: cp?.authMode ?? "keyless",
		models: cp?.models ?? [], overrides: cp?.overrides ?? {}, manualModels: cp?.manualModels ?? [],
		keyPresent: Boolean(auth.key), keySource: auth.source,
		keyReuseRequired: Boolean(auth.key) && !customKeyAuthorized(cp, auth),
	});
}

export const CUSTOM_MUTATION_AUTH_ERROR = "Custom configuration requires a trusted same-origin request.";

export function customProviderMutationAuthorized(request: Request): boolean {
	const desktop = process.env.LH_DESKTOP_SERVER === "1" || Boolean(process.env.LH_DESKTOP_API_SECRET);
	if (desktop) return desktopAPIAuthorized(request.headers);
	const origin = request.headers.get("origin");
	if (!origin || origin === "null") return false;
	try {
		// Next's standalone Request URL can use its internal hostname. Match
		// the actual addressed Host through the app's existing origin seam;
		// never trust forwarded-origin headers.
		return origin === subscriptionRequestOrigin(request)
			&& (!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin");
	} catch { return false; }
}

/** Auth pair FIRST, matching config nonce SECOND. Any interrupted/failed
 * cross-file publication is durably unusable, including with a real env key.
 * Best-effort rollback restores the entire old pair, never just its secret. */
function commit(cp: CustomProviderSettings | undefined, binding?: CustomAuthBinding, fileKey?: string): void {
	const latest = readSettings() ?? { version: 1 };
	const oldAuth = binding ? readCustomAuth() : undefined;
	let published = false;
	try {
		if (binding) { persistCustomAuth(binding, fileKey); published = true; }
		const { customProvider: _old, ...rest } = latest;
		writeSettings(cp ? { ...rest, customProvider: cp } : rest);
	} catch (error) {
		if (published && oldAuth) {
			try { persistCustomAuth(oldAuth.binding, oldAuth.fileKey()); } catch { /* durable nonce mismatch fails closed after restart */ }
		}
		throw error;
	}
	syncCustomProvider();
}

export async function customProviderMutation(request: Request): Promise<Response> {
	if (!customProviderMutationAuthorized(request)) return failure(CUSTOM_MUTATION_AUTH_ERROR, 403);
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return failure("JSON content-type is required.", 415);
	try {
		// Next may represent an empty DELETE as a zero-byte stream.
		const body = await readBoundedJson(request, 64 * 1024, request.method === "DELETE");
		if (!body || typeof body !== "object" || Array.isArray(body)) return failure("Invalid JSON body");
		const action = request.method === "POST" ? "save" : request.method === "DELETE" ? "purge" : request.method === "PATCH" ? "overrides" : undefined;
		if (!action) return failure("Unsupported method", 405);
		const result = await applyCustomProviderMutation(action, body as Record<string, unknown>);
		return result.ok ? response(result) : failure(result.error, result.status);
	} catch (error) {
		return failure(error instanceof CustomBodyLimitError ? "Configuration body exceeds 64 KiB." : error instanceof SyntaxError ? "Invalid JSON body." : "Unable to save custom configuration. Reload configuration and retry.", error instanceof CustomBodyLimitError ? 413 : error instanceof SyntaxError ? 400 : 500);
	}
}

type MutationResult =
	| { ok: true; models?: CustomProviderSettings["models"]; overrides?: CustomProviderSettings["overrides"]; discoveryWarning?: string }
	| { ok: false; error: string; status: number };

const rejected = (error: string, status = 400): MutationResult => ({ ok: false, error, status });

export async function applyCustomProviderMutation(
	action: "save" | "purge" | "overrides",
	raw: Record<string, unknown>,
	{ allowDiscoveryFailure = false } = {},
): Promise<MutationResult> {
	const cp = readSettings()?.customProvider;
	const auth = customAuthState(raw.authMode === "apiKey");
	if (!auth.readable) return rejected("Custom authorization storage is unavailable. No changes were saved.", 500);
	if (action === "purge") {
		commit(undefined, { version: 1, id: randomBytes(16).toString("hex"), authMode: "disabled" });
		return { ok: true };
	}
	if (action === "overrides") {
		const parsed = parseCustomModelOverridesBody(raw);
		if (!parsed.ok) return rejected(parsed.error);
		if (!cp?.baseUrl) return rejected("No custom endpoint configured");
		const overrides = sanitizeCustomModelOverrides(parsed.settings, cp.models?.map((m) => m.id));
		commit({ ...cp, overrides });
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
	const latest = readSettings()?.customProvider;
	const sameTarget = latest?.baseUrl === base ? latest : undefined;
	const discovered = found.ok ? found.models : sameTarget?.models ?? [];
	const models = mergeManualModels(discovered, manualModels);
	if (models.length > 10_000) return rejected("Model list exceeds 10000 entries");
	const overrides = sanitizeCustomModelOverrides(sameTarget?.overrides, models.map((m) => m.id));
	const id = randomBytes(16).toString("hex");
	const fileKey = authMode === "keyless" ? undefined : supplied && !envOwned ? supplied : auth.fileKey;
	const fileKeyBaseUrl = authMode === "apiKey" ? envOwned ? auth.binding?.fileKeyBaseUrl : base : undefined;
	const binding: CustomAuthBinding = { version: 1, id, baseUrl: base, authMode, ...(fileKey && fileKeyBaseUrl ? { fileKeyBaseUrl } : {}) };
	commit({ baseUrl: base, authMode, credentialBindingId: id, models, overrides, ...(manualModels.length ? { manualModels } : {}) }, binding, fileKey);
	return { ok: true, models, ...(!found.ok ? { discoveryWarning: found.error } : {}) };
}
