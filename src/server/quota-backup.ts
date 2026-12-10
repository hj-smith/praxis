import { piEngineForSpec, piModels, type PiEngine, type ResolvedModelSpec } from "../agent/models.ts";
import { isTextChatModel, lightweightTextRank, sameCanonicalModel } from "../core/model-discovery.ts";
import { readModelServices, serviceModelPolicy } from "../core/model-services.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { discoverableRuntimeModels, resolveEquivalentSpecs } from "./dynamic-models.ts";
import { providerKeyPresent } from "./keys.ts";
import { stores } from "./stores.ts";

/**
 * Resolve ordered backup model candidates when the primary model hits a quota error.
 * Priority:
 * 1. User-selected backup model (`models.backup` or `modelServices.defaults.backup`),
 *    automatically substituting an equivalent online channel spelling (e.g. `channel-a/x` ↔ `channel-b/x`)
 *    if the saved spelling is offline/missing.
 * 2. In automatic mode: first try an online equivalent channel of the primary model
 *    (different channel spelling = separate subscription/route), then configured auxiliary/cheap
 *    slots, then discovered online lightweight text models across enabled providers.
 * Zero hardcoded gateway model constants.
 */
export function quotaBackupCandidates(
	primary?: { provider: string; id: string },
	excludedProvider?: string,
): ResolvedModelSpec[] {
	const settings = stores.settingsStore.readSettings();
	const services = readModelServices(settings);
	const savedSlot = resolveSlot(settings?.models?.backup);
	const savedPurpose = services.defaults.backup;
	const configuredRaw = savedSlot ?? savedPurpose;
	const configured = configuredRaw?.provider === excludedProvider ? undefined : configuredRaw;

	const pool = discoverableRuntimeModels({
		includeCli: false,
		excludedProvider,
		settings,
	}).filter((m) => isTextChatModel(m));
	const registry = piModels();

	const out: ResolvedModelSpec[] = [];
	const seen = new Set<string>();
	const providerAvailability = new Map<string, boolean>();
	const isSameAsPrimary = (provider: string, id: string) =>
		Boolean(primary && provider === primary.provider && id === primary.id);

	const push = (spec: ResolvedModelSpec, allowUnlisted = false) => {
		if (!spec.provider || !spec.id) return;
		if (excludedProvider && spec.provider === excludedProvider) return;
		if (isSameAsPrimary(spec.provider, spec.id)) return;
		let available = providerAvailability.get(spec.provider);
		if (available === undefined) {
			available = providerKeyPresent(spec.provider);
			providerAvailability.set(spec.provider, available);
		}
		if (!available || !serviceModelPolicy(services, spec.provider, spec.id).available) return;
		if (!allowUnlisted && !registry.getModel(spec.provider, spec.id)) return;
		const key = `${spec.provider}:${spec.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(spec);
	};

	if (configured) {
		const expanded = resolveEquivalentSpecs(
			{ ...configured, thinkingLevel: configured.thinkingLevel ?? "low" },
			pool,
			{ includePreferredWhenMissing: true },
		);
		for (const item of expanded) {
			push(item, item.provider === configured.provider && item.id === configured.id);
		}
		if (out.length > 0) return out;
	}

	// Automatic mode:
	// (a) Equivalent channel spelling of the primary model (e.g. channel-a/x -> channel-b/x)
	if (primary) {
		const equivalents = pool
			.filter(
				(m) =>
					!m.offline &&
					!isSameAsPrimary(m.provider, m.id) &&
					sameCanonicalModel(m.id, primary.id),
			)
			.sort((a, b) => a.id.localeCompare(b.id));
		for (const eq of equivalents) {
			push({ provider: eq.provider, id: eq.id, thinkingLevel: "low" });
		}
	}

	// (b) Auxiliary / cheap non-CLI slot if configured and distinct from primary
	for (const hint of [services.defaults.auxiliary, resolveSlot(settings?.models?.cheap)]) {
		if (!hint) continue;
		const expanded = resolveEquivalentSpecs(
			{ ...hint, thinkingLevel: hint.thinkingLevel ?? "low" },
			pool,
		);
		for (const item of expanded) push(item);
	}

	// (c) Auto-discovered available lightweight text models from enabled providers/gateways
	const ranked = [...pool].sort(
		(a, b) => lightweightTextRank(a) - lightweightTextRank(b) || a.id.localeCompare(b.id),
	);
	for (const candidate of ranked) {
		push({ provider: candidate.provider, id: candidate.id, thinkingLevel: "low" });
	}

	return out;
}

export function quotaBackupSpec(
	primary?: { provider: string; id: string },
	excludedProvider?: string,
): ResolvedModelSpec | undefined {
	return quotaBackupCandidates(primary, excludedProvider)[0];
}

export function quotaBackupEngine(primary: PiEngine, excludedProvider?: string): PiEngine | undefined {
	const spec = quotaBackupSpec(primary.model, excludedProvider);
	if (!spec) return;
	try {
		return piEngineForSpec(spec, false, undefined, () => stores.settingsStore.readSettings()?.models?.backup?.cacheRetention);
	} catch (error) {
		console.warn("[model backup]", error instanceof Error ? error.message : String(error));
		return undefined;
	}
}
