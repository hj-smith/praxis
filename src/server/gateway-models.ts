import type { CustomModel } from "../core/settings.ts";
import { customProviderUsable, normalizeBaseUrl } from "../core/settings.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { readModelServices, serviceKeyName } from "../core/model-services.ts";
import { readSettings } from "../store/settings.ts";
import { authStore } from "../store/auth.ts";
import { customAuthState } from "./custom-provider-auth.ts";
import { discoverModels } from "./custom-provider.ts";

/**
 * Live gateway catalogs: an OpenAI-compatible gateway's model list follows
 * what the gateway serves now (both via periodic background refresh and
 * on-demand refresh when opening model lists), instead of staying stuck on a
 * stale snapshot when subscriptions drop and recover.
 */

const FRESH_MS = 30_000;
const FAILED_RETRY_MS = 10_000;
const PERIODIC_REFRESH_MS = 60_000;
const GATEWAY_STATE_KEY = Symbol.for("lh.gateway-models-state");

interface Entry {
	baseUrl: string;
	models?: CustomModel[];
	modelIds?: Set<string>;
	at: number;
	lastOkAt?: number;
	lastFailedAt?: number;
	inflight?: Promise<void>;
}

interface GatewayState {
	entries: Map<string, Entry>;
	revision: number;
	timer?: ReturnType<typeof setInterval>;
}

function state(): GatewayState {
	const g = globalThis as typeof globalThis & { [GATEWAY_STATE_KEY]?: GatewayState };
	return (g[GATEWAY_STATE_KEY] ??= {
		entries: new Map(),
		revision: 0,
	});
}

interface Gateway { id: string; baseUrl: string; key?: string }

function configuredGateways(): Gateway[] {
	const settings = readSettings();
	const out: Gateway[] = [];
	const cp = settings?.customProvider;
	if (customProviderUsable(cp)) {
		out.push({
			id: CUSTOM_PROVIDER.id,
			baseUrl: cp.baseUrl,
			key: cp.authMode === "apiKey" ? customAuthState(true, cp).key : undefined,
		});
	}
	for (const service of readModelServices(settings).providers) {
		if (!service.managed || service.type !== "openai" || !service.enabled || !service.baseUrl) continue;
		out.push({
			id: service.id,
			baseUrl: service.baseUrl,
			key: service.authMode === "apiKey" ? authStore.authVars()[serviceKeyName(service.id)] : undefined,
		});
	}
	return out;
}

function gatewayEntry(id: string, baseUrl: string): Entry | undefined {
	const entry = state().entries.get(id);
	return entry?.baseUrl === normalizeBaseUrl(baseUrl) ? entry : undefined;
}

/** The current live list for this provider + address, or undefined if unread. */
export function liveGatewayModels(id: string, baseUrl: string): CustomModel[] | undefined {
	return gatewayEntry(id, baseUrl)?.models;
}

/** Look up any cached live model list matching a normalized base URL. */
export function liveGatewayModelsByBaseUrl(baseUrl: string): CustomModel[] | undefined {
	const normalized = normalizeBaseUrl(baseUrl);
	if (!normalized) return undefined;
	for (const entry of state().entries.values()) {
		if (entry.baseUrl === normalized && entry.models) return entry.models;
	}
	return undefined;
}

export function gatewayModelUnlisted(id: string, baseUrl: string, modelId: string): boolean {
	return gatewayEntry(id, baseUrl)?.modelIds?.has(modelId) === false;
}

/** Changes whenever a live list changes (part of the provider fingerprint). */
export function gatewayRevision(): number {
	return state().revision;
}

function modelsSignature(models: readonly CustomModel[] | undefined): string {
	if (!models) return "";
	return JSON.stringify(models.map((m) => [m.id, m.name ?? "", Boolean(m.image), Boolean(m.imageOutput), Boolean(m.reasoning), m.context ?? 0, m.maxTokens ?? 0, m.levels ?? []]));
}

/** Store a list read elsewhere (e.g. explicit fetch on the services page). */
export function setGatewayModels(id: string, baseUrl: string, models: CustomModel[]): void {
	const s = state();
	const normalized = normalizeBaseUrl(baseUrl);
	const prev = s.entries.get(id);
	const now = Date.now();
	s.entries.set(id, {
		baseUrl: normalized,
		models,
		modelIds: new Set(models.map((model) => model.id)),
		at: now,
		lastOkAt: now,
	});
	if (prev?.baseUrl !== normalized || modelsSignature(prev?.models) !== modelsSignature(models)) {
		s.revision++;
	}
}

function readGateway(gateway: Gateway, entry: Entry | undefined): Promise<void> {
	const s = state();
	const now = Date.now();
	const next: Entry = {
		...entry,
		baseUrl: gateway.baseUrl,
		at: now,
	};
	next.inflight = discoverModels(gateway.baseUrl, gateway.key)
		.then((result) => {
			const doneAt = Date.now();
			if (result.ok) {
				const changed = modelsSignature(next.models) !== modelsSignature(result.models);
				next.models = result.models;
				next.modelIds = new Set(result.models.map((model) => model.id));
				next.at = doneAt;
				next.lastOkAt = doneAt;
				next.lastFailedAt = undefined;
				if (changed || !entry?.models) s.revision++;
			} else {
				next.lastFailedAt = doneAt;
				next.at = doneAt;
			}
		})
		.catch(() => {
			const doneAt = Date.now();
			next.lastFailedAt = doneAt;
			next.at = doneAt;
		})
		.finally(() => {
			next.inflight = undefined;
		});
	s.entries.set(gateway.id, next);
	return next.inflight;
}

function needsRefresh(entry: Entry | undefined, force: boolean, maxAgeMs: number): boolean {
	if (force || !entry) return true;
	const now = Date.now();
	if (entry.lastFailedAt && (!entry.lastOkAt || entry.lastFailedAt > entry.lastOkAt)) {
		return now - entry.lastFailedAt >= FAILED_RETRY_MS;
	}
	return now - (entry.lastOkAt ?? entry.at) >= maxAgeMs;
}

/** Start periodic background gateway discovery (non-test runtime only). */
export function ensureGatewayRefreshTimer(): void {
	if (process.env.NODE_ENV === "test") return;
	const s = state();
	if (s.timer) return;
	s.timer = setInterval(() => {
		try {
			void refreshGatewayModels({ awaitRefresh: false });
		} catch {
			/* ignore background refresh errors */
		}
	}, PERIODIC_REFRESH_MS);
	s.timer.unref?.();
}

export interface RefreshGatewayOptions {
	/** Ignore freshness window and re-fetch every configured gateway now. */
	force?: boolean;
	/** Wait for stale gateways to finish refreshing (bounded by timeoutMs). */
	awaitRefresh?: boolean;
	/** Custom freshness window in ms (defaults to FRESH_MS = 30s). */
	maxAgeMs?: number;
	/** Upper bound to wait when refreshing already-known gateways. */
	timeoutMs?: number;
}

/**
 * Refresh gateway model lists on demand or periodically.
 * - First-time reads are always awaited.
 * - When `awaitRefresh` is true (default for UI catalog / services reads),
 *   stale gateways are also awaited up to `timeoutMs` so newly recovered
 *   subscriptions appear immediately instead of lingering on old cache.
 */
export async function refreshGatewayModels(options?: RefreshGatewayOptions): Promise<void> {
	ensureGatewayRefreshTimer();
	const force = options?.force ?? false;
	const awaitRefresh = options?.awaitRefresh ?? true;
	const maxAgeMs = options?.maxAgeMs ?? FRESH_MS;
	const timeoutMs = options?.timeoutMs ?? 3_000;
	const firstReads: Promise<void>[] = [];
	const staleReads: Promise<void>[] = [];

	for (const gateway of configuredGateways()) {
		const normalized = normalizeBaseUrl(gateway.baseUrl);
		const entry = gatewayEntry(gateway.id, normalized);
		if (entry?.inflight) {
			if (!entry.models) firstReads.push(entry.inflight);
			else if (awaitRefresh) staleReads.push(entry.inflight);
			continue;
		}
		if (!needsRefresh(entry, force, maxAgeMs)) continue;
		const pending = readGateway({ ...gateway, baseUrl: normalized }, entry);
		if (!entry?.models) firstReads.push(pending);
		else if (awaitRefresh) staleReads.push(pending);
	}

	await Promise.all(firstReads);
	if (staleReads.length > 0) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.all(staleReads),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

/** Test helper to clear cached gateway state between isolated scenarios. */
export function resetGatewayModelsForTests(): void {
	const s = state();
	if (s.timer) {
		clearInterval(s.timer);
		s.timer = undefined;
	}
	s.entries.clear();
	s.revision++;
}
