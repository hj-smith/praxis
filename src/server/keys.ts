/** auth.json takes precedence over the launch environment. Reflect it into
 * process.env for consumers (including pi-ai) that read the environment directly. */
import {
	AUTH_KEYS,
	AUTH_PROVIDER_KEYS,
	AUTH_PROVIDER_ENV_VARS,
	CUSTOM_PROVIDER,
	type AuthKeyStatus,
	isKnownAuthKey,
	isProviderEnvVar,
	maskKey,
} from "../core/auth-keys.ts";
import { authStore, readAuthVars } from "../store/auth.ts";
import { StoreFileError } from "../store/read-file.ts";
import { isSubscriptionProvider, subscriptionConnected } from "../agent/subscription-connections.ts";
import { customProviderAvailable, installCustomProviderSource } from "./custom-provider.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import { antigravityAvailable } from "./antigravity-config.ts";
import { claudeCodeAvailable } from "./claude-code-config.ts";
import { CLAUDE_CODE_PROVIDER } from "../agent/claude-code/constants.ts";
import { CUSTOM_AUTH_BINDING } from "../core/custom-provider-auth.ts";
import { authEnvRecord } from "../core/auth-env.ts";

export const IMAGE_API_KEY_ENV = "LH_IMAGE_API_KEY";
const providerEnvVars = new Set([...AUTH_PROVIDER_ENV_VARS, CUSTOM_PROVIDER.envVar]);
const managedEnvVars = [...AUTH_KEYS.map((key) => key.id), IMAGE_API_KEY_ENV, ...providerEnvVars];

type AuthBoot = ReturnType<typeof authEnvRecord> & { realEnvValues?: Map<string, string> };
function boot() {
	const record: AuthBoot = authEnvRecord();
	record.realEnvValues ??= new Map();
	return { ...record, realEnvValues: record.realEnvValues };
}

/** Existing ordinary file entries are editable even without catalog metadata. */
export function isWritableAuthKey(id: string): boolean {
	return id !== CUSTOM_AUTH_BINDING && id !== CUSTOM_PROVIDER.envVar &&
		(id === IMAGE_API_KEY_ENV || isKnownAuthKey(id) || isProviderEnvVar(id) || Object.hasOwn(readAuthVars(), id));
}

export function providerKeyList() {
	return [...AUTH_PROVIDER_KEYS].sort((a, b) => a.id.localeCompare(b.id));
}

/** The fresh-user simulation only uses file keys, even for direct env readers. */
export function envKeysIgnored(): boolean {
	return process.env.LH_IGNORE_ENV_KEYS === "1";
}

function reflectKey(record: ReturnType<typeof boot>, id: string, value: string): void {
	if (!envKeysIgnored() && !record.fillGap.has(id)) {
		const original = process.env[id];
		if (original !== undefined) {
			record.realEnv.add(id);
			if (!record.realEnvValues.has(id)) record.realEnvValues.set(id, original);
		}
	}
	// The shared CLI filter treats a reflected name as app-only. Retain
	// the launch value separately for status and for restoring process.env.
	if (record.realEnvValues.has(id)) {
		if (record.realEnvValues.get(id) === value) record.realEnv.add(id);
		else record.realEnv.delete(id);
	}
	process.env[id] = value;
	record.fillGap.add(id);
}

function restoreEnv(record: ReturnType<typeof boot>, id: string): void {
	const original = envKeysIgnored() ? undefined : record.realEnvValues.get(id);
	if (original === undefined) delete process.env[id];
	else {
		process.env[id] = original;
		record.realEnv.add(id);
	}
	record.fillGap.delete(id);
}

export function initAuthEnv(): void {
	const record = boot();
	const fileVars = authStore.authVars();
	delete fileVars[CUSTOM_AUTH_BINDING];
	const managed = new Set([...managedEnvVars, ...Object.keys(fileVars), ...record.fillGap]);
	const ignoreEnv = envKeysIgnored();
	for (const name of managed) {
		if (ignoreEnv) delete process.env[name];
		else if (process.env[name] !== undefined && !record.fillGap.has(name)) {
			record.realEnv.add(name);
			if (!record.realEnvValues.has(name)) record.realEnvValues.set(name, process.env[name]!);
		}
		const stored = Object.hasOwn(fileVars, name) ? fileVars[name] : undefined;
		if (name === CUSTOM_PROVIDER.envVar) {
			// The custom endpoint authorizes the key and its destination together.
			if (stored !== undefined && process.env[name] === undefined) reflectKey(record, name, stored);
		} else if (stored !== undefined) {
			reflectKey(record, name, stored);
		} else if (record.fillGap.has(name)) {
			restoreEnv(record, name);
		}
	}
}

/** The pure masked status projection. */
export function resolveKeyStatuses(
	fileVars: Record<string, string>,
	env: Record<string, string | undefined>,
	realEnv: ReadonlySet<string>,
	providerVars: ReadonlySet<string> = new Set(),
): AuthKeyStatus[] {
	const ids = new Set([...AUTH_KEYS.map((key) => key.id), ...Object.keys(fileVars)]);
	for (const id of providerVars) {
		if (env[id] !== undefined) ids.add(id);
	}
	ids.delete(CUSTOM_AUTH_BINDING);
	return [...ids].map(id => keyStatus(id, fileVars, env, realEnv));
}

function keyStatus(
	id: string,
	fileVars: Record<string, string>,
	env: Record<string, string | undefined>,
	realEnv: ReadonlySet<string>,
): AuthKeyStatus {
	const envValue = env[id];
	const fileValue = Object.hasOwn(fileVars, id) ? fileVars[id] : undefined;
	const custom = id === CUSTOM_PROVIDER.envVar;
	const customUsesEnv = custom && fileValue === undefined && realEnv.has(id) && envValue !== undefined;
	const live = customUsesEnv ? envValue : fileValue ?? envValue;
	const source = customUsesEnv ? "env" : fileValue !== undefined ? "file" : envValue !== undefined ? "env" : "none";
	return {
		id,
		info: AUTH_KEYS.find((key) => key.id === id) ?? null,
		present: live !== undefined,
		masked: live === undefined ? null : custom ? "••••" : `${maskKey(live)} (${live.trim().length} chars)`,
		source,
		overridesEnv: source === "file" && envValue !== undefined,
		shadowedByEnv: customUsesEnv && fileValue !== undefined && envValue !== fileValue,
	};
}

/** Surface file read errors to callers of both key inventories. */
export function keyStatuses(reportReadErrors = false): AuthKeyStatus[] {
	const ignored = envKeysIgnored();
	const record = boot();
	const fileVars = reportReadErrors ? readAuthVars() : authStore.authVars();
	const env = Object.fromEntries([...new Set([...managedEnvVars, ...Object.keys(fileVars)])]
		.map(id => [id, fallbackEnv(id, record, ignored)]));
	return resolveKeyStatuses(fileVars, env, ignored ? new Set() : record.realEnv, providerEnvVars);
}

function fallbackEnv(id: string, record: ReturnType<typeof boot>, ignored = envKeysIgnored()): string | undefined {
	if (ignored) return undefined;
	if (id === CUSTOM_PROVIDER.envVar) return record.realEnv.has(id) ? process.env[id] : undefined;
	if (record.fillGap.has(id)) return record.realEnvValues.get(id);
	return process.env[id];
}

export function keyValue(id: string): string | undefined {
	if (id === CUSTOM_AUTH_BINDING) return undefined;
	const vars = authStore.authVars();
	const file = Object.hasOwn(vars, id) ? vars[id] : undefined;
	const env = fallbackEnv(id, boot());
	return file ?? env;
}

export function providerKeyPresent(provider: string): boolean {
	if (provider === CUSTOM_PROVIDER.id) return customProviderAvailable();
	if (provider === CLAUDE_CODE_PROVIDER) return claudeCodeAvailable();
	if (provider === ANTIGRAVITY_PROVIDER) return antigravityAvailable();
	if (isSubscriptionProvider(provider)) return subscriptionConnected(provider);
	const info = AUTH_PROVIDER_KEYS.find((p) => p.id === provider);
	return info ? keyValue(info.envVar) !== undefined : true;
}

export function saveKey(id: string, value: string): { ok: true; status: AuthKeyStatus } | { ok: false; error: string } {
	if (id === CUSTOM_PROVIDER.envVar || id === CUSTOM_AUTH_BINDING) return { ok: false, error: "Use the custom endpoint editor" };
	const trimmed = value.trim();
	authStore.setAuthVar(id, trimmed);
	const record = boot();
	reflectKey(record, id, trimmed);
	const env = { [id]: fallbackEnv(id, record) };
	return { ok: true, status: keyStatus(id, { [id]: trimmed }, env, record.realEnv) };
}

export function deleteKey(id: string): AuthKeyStatus {
	if (id === CUSTOM_PROVIDER.envVar || id === CUSTOM_AUTH_BINDING) throw new Error("Use the custom endpoint editor");
	authStore.deleteAuthVar(id);
	const record = boot();
	if (record.fillGap.has(id) || envKeysIgnored()) restoreEnv(record, id);
	return keyStatus(id, {}, { [id]: fallbackEnv(id, record) }, record.realEnv);
}

try { initAuthEnv(); }
catch (error) {
	if (!(error instanceof StoreFileError)) throw error;
	console.warn("[auth]", error.message);
}
installCustomProviderSource(undefined, keyValue);
