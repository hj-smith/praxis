import type { CustomModel } from "../core/settings.ts";
import { customProviderUsable } from "../core/settings.ts";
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
 * snapshot. Saved per-model settings stay as overlays; saved models the
 * gateway no longer lists are offline. Without a successful read the saved
 * snapshot keeps working unchanged.
 */

const FRESH_MS = 5 * 60_000;

interface Entry { baseUrl: string; models?: CustomModel[]; at: number; inflight?: Promise<void> }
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

/** The gateway's current list, or undefined when it has not been read. */
export function liveGatewayModels(id: string): CustomModel[] | undefined {
	return entries.get(id)?.models;
}

/** Changes whenever a live list changes (part of the provider fingerprint). */
export function gatewayRevision(): number {
	return revision;
}

/** Store a list read elsewhere (the services page's explicit fetch). */
export function setGatewayModels(id: string, baseUrl: string, models: CustomModel[]): void {
	entries.set(id, { baseUrl, models, at: Date.now() });
	revision++;
}

function read(gateway: Gateway, entry: Entry | undefined): Promise<void> {
	const next: Entry = { baseUrl: gateway.baseUrl, models: entry?.baseUrl === gateway.baseUrl ? entry.models : undefined, at: Date.now() };
	next.inflight = discoverModels(gateway.baseUrl, gateway.key).then((result) => {
		if (result.ok) { next.models = result.models; revision++; }
	}).finally(() => { next.inflight = undefined; });
	entries.set(gateway.id, next);
	return next.inflight;
}

/** Refresh lists older than a few minutes. A gateway read for the first time
 *  is awaited; a known one refreshes in the background. */
export async function refreshGatewayModels(): Promise<void> {
	const waits: Promise<void>[] = [];
	for (const gateway of gateways()) {
		const entry = entries.get(gateway.id);
		if (entry?.inflight) { if (!entry.models) waits.push(entry.inflight); continue; }
		if (entry && entry.baseUrl === gateway.baseUrl && Date.now() - entry.at < FRESH_MS) continue;
		const pending = read(gateway, entry);
		if (!entry?.models || entry.baseUrl !== gateway.baseUrl) waits.push(pending);
	}
	await Promise.all(waits);
}
