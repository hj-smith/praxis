import type { CustomModel } from "../core/settings.ts";
import { customProviderUsable, normalizeBaseUrl } from "../core/settings.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { readModelServices } from "../core/model-services.ts";
import { readSettings } from "../store/settings.ts";
import { authStore } from "../store/auth.ts";
import { customAuthState } from "./custom-provider-auth.ts";
import { discoverModels } from "./custom-provider.ts";
import { serviceKeyName } from "./model-service-runtime.ts";

/**
 * Live gateway catalogs (owner, 2026-11-18): an OpenAI-compatible gateway's
 * model list follows what the gateway serves now, instead of a hand-saved
 * snapshot. Hand-added IDs stay selectable when the gateway omits them.
 * Without a successful read the saved snapshot still works and there is
 * no known omission to report.
 */

const FRESH_MS = 5 * 60_000;

interface Entry { baseUrl: string; models?: CustomModel[]; modelIds?: Set<string>; at: number; inflight?: Promise<void> }
const entries = new Map<string, Entry>();
let revision = 0;

interface Gateway { id: string; baseUrl: string; key?: string }

function gateways(): Gateway[] {
	const settings = readSettings();
	const out: Gateway[] = [];
	const cp = settings?.customProvider;
	if (customProviderUsable(cp)) {
		out.push({ id: CUSTOM_PROVIDER.id, baseUrl: cp.baseUrl, key: cp.authMode === "apiKey" ? customAuthState(true, cp).key : undefined });
	}
	for (const service of readModelServices(settings).providers) {
		if (!service.managed || service.type !== "openai" || !service.enabled || !service.baseUrl) continue;
		out.push({ id: service.id, baseUrl: service.baseUrl, key: service.authMode === "apiKey" ? authStore.authVars()[serviceKeyName(service.id)] : undefined });
	}
	return out;
}

function gatewayEntry(id: string, baseUrl: string): Entry | undefined {
	const entry = entries.get(id);
	return entry?.baseUrl === normalizeBaseUrl(baseUrl) ? entry : undefined;
}

/** The current list for this address, or undefined when it has not been read. */
export function liveGatewayModels(id: string, baseUrl: string): CustomModel[] | undefined {
	return gatewayEntry(id, baseUrl)?.models;
}

export function gatewayModelUnlisted(id: string, baseUrl: string, modelId: string): boolean {
	return gatewayEntry(id, baseUrl)?.modelIds?.has(modelId) === false;
}

/** Changes whenever a live list changes (part of the provider fingerprint). */
export function gatewayRevision(): number {
	return revision;
}

/** Store a list read elsewhere (the services page's explicit fetch). */
export function setGatewayModels(id: string, baseUrl: string, models: CustomModel[]): void {
	entries.set(id, { baseUrl: normalizeBaseUrl(baseUrl), models, modelIds: new Set(models.map(model => model.id)), at: Date.now() });
	revision++;
}

function read(gateway: Gateway, entry: Entry | undefined): Promise<void> {
	const next: Entry = { ...entry, baseUrl: gateway.baseUrl, at: Date.now() };
	next.inflight = discoverModels(gateway.baseUrl, gateway.key).then((result) => {
		if (result.ok) {
			next.models = result.models;
			next.modelIds = new Set(result.models.map(model => model.id));
			revision++;
		}
	}).finally(() => { next.inflight = undefined; });
	entries.set(gateway.id, next);
	return next.inflight;
}

/** Refresh lists older than a few minutes. A gateway read for the first time
 *  is awaited; a known one refreshes in the background. */
export async function refreshGatewayModels(): Promise<void> {
	const waits: Promise<void>[] = [];
	for (const gateway of gateways()) {
		const entry = gatewayEntry(gateway.id, gateway.baseUrl);
		if (entry?.inflight) { if (!entry.models) waits.push(entry.inflight); continue; }
		if (entry && Date.now() - entry.at < FRESH_MS) continue;
		const pending = read({ ...gateway, baseUrl: normalizeBaseUrl(gateway.baseUrl) }, entry);
		if (!entry?.models) waits.push(pending);
	}
	await Promise.all(waits);
}
