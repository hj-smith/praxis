import { piEngineForSpec, piModels, type PiEngine, type ResolvedModelSpec } from "../agent/models.ts";
import { isTextChatModel, lightweightTextRank, sameCanonicalModel } from "../core/model-discovery.ts";
import { readModelServices, serviceModelPolicy } from "../core/model-services.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { discoverableRuntimeModels, resolveEquivalentSpecs } from "./dynamic-models.ts";
import { providerKeyPresent } from "./keys.ts";
import { stores } from "./stores.ts";

export interface QuotaBackupResolution {
	mode: "configured" | "automatic";
	candidates: ResolvedModelSpec[];
	unavailableReason?: string;
}

/**
 * Resolve ordered backup model candidates when the primary model hits a quota error.
 * Priority:
 * 1. Explicit user-selected backup model (`models.backup` or `modelServices.defaults.backup`):
 *    try the configured model (and equivalent online channel spellings for the same model),
 *    and if unavailable report the concrete reason WITHOUT silently falling back into
 *    automatic mode and switching to an unselected provider/model.
 * 2. Automatic mode (only when no explicit backup model is configured):
 *    first try an online equivalent channel of the primary model, then configured
 *    auxiliary/cheap slots, then discovered online lightweight text models across enabled providers.
 * Zero hardcoded gateway model constants.
 */
export function resolveQuotaBackup(
	primary?: { provider: string; id: string },
	excludedProvider?: string,
): QuotaBackupResolution {
	const settings = stores.settingsStore.readSettings();
	const services = readModelServices(settings);
	const savedSlot = resolveSlot(settings?.models?.backup);
	const savedPurpose = services.defaults.backup;
	const configuredRaw = savedSlot ?? savedPurpose;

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

	const checkAvailability = (spec: ResolvedModelSpec, allowUnlisted = false): string | null => {
		if (!spec.provider || !spec.id) return "备用模型配置不完整";
		if (excludedProvider && spec.provider === excludedProvider) return `所属提供方 ${spec.provider} 已被排除`;
		if (isSameAsPrimary(spec.provider, spec.id)) return "与当前主模型相同";
		let available = providerAvailability.get(spec.provider);
		if (available === undefined) {
			available = providerKeyPresent(spec.provider);
			providerAvailability.set(spec.provider, available);
		}
		if (!available) return `提供方 ${spec.provider} 未配置凭据或不可用`;
		if (!serviceModelPolicy(services, spec.provider, spec.id).available) return "模型已在服务设置中禁用";
		if (!allowUnlisted && !registry.getModel(spec.provider, spec.id)) return "当前目录中未找到该模型";
		return null;
	};

	const push = (spec: ResolvedModelSpec, allowUnlisted = false): string | null => {
		const reason = checkAvailability(spec, allowUnlisted);
		if (reason) return reason;
		const key = `${spec.provider}:${spec.id}`;
		if (seen.has(key)) return null;
		seen.add(key);
		out.push(spec);
		return null;
	};

	// Explicit mode: respect the user's selected backup model; never silently slide into Automatic mode.
	if (configuredRaw) {
		const label = `${configuredRaw.provider}:${configuredRaw.id}`;
		if (excludedProvider && configuredRaw.provider === excludedProvider) {
			return {
				mode: "configured",
				candidates: [],
				unavailableReason: `已指定的备用模型 ${label} 所属通道当前不可用（已排除），未擅自切换其他模型`,
			};
		}
		const expanded = resolveEquivalentSpecs(
			{ ...configuredRaw, thinkingLevel: configuredRaw.thinkingLevel ?? "low" },
			pool,
			{ includePreferredWhenMissing: true },
		);
		const reasons: string[] = [];
		for (const item of expanded) {
			const reason = push(item, item.provider === configuredRaw.provider && item.id === configuredRaw.id);
			if (reason) reasons.push(`${item.provider}:${item.id}（${reason}）`);
		}
		if (out.length > 0) return { mode: "configured", candidates: out };
		return {
			mode: "configured",
			candidates: [],
			unavailableReason: `已指定的备用模型 ${label} 当前不可用${reasons.length ? `：${reasons[0]}` : ""}，未自动切换其他模型`,
		};
	}

	// Automatic mode (no explicit backup model configured):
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

	return {
		mode: "automatic",
		candidates: out,
		...(out.length === 0 ? { unavailableReason: "未找到可用的自动备用模型" } : {}),
	};
}

export function quotaBackupCandidates(
	primary?: { provider: string; id: string },
	excludedProvider?: string,
): ResolvedModelSpec[] {
	return resolveQuotaBackup(primary, excludedProvider).candidates;
}

export function quotaBackupSpec(
	primary?: { provider: string; id: string },
	excludedProvider?: string,
): ResolvedModelSpec | undefined {
	return resolveQuotaBackup(primary, excludedProvider).candidates[0];
}

export function quotaBackupEngineWithReason(
	primary: PiEngine,
	excludedProvider?: string,
): { engine?: PiEngine; unavailableReason?: string } {
	const resolved = resolveQuotaBackup(primary.model, excludedProvider);
	const spec = resolved.candidates[0];
	if (!spec) return { unavailableReason: resolved.unavailableReason };
	try {
		return {
			engine: piEngineForSpec(spec, false, undefined, () => stores.settingsStore.readSettings()?.models?.backup?.cacheRetention),
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		console.warn("[model backup]", reason);
		return { unavailableReason: `备用模型 ${spec.provider}:${spec.id} 初始化失败：${reason}` };
	}
}

export function quotaBackupEngine(primary: PiEngine, excludedProvider?: string): PiEngine | undefined {
	const result = quotaBackupEngineWithReason(primary, excludedProvider);
	if (result.engine) return result.engine;
	if (result.unavailableReason) {
		console.warn("[model backup]", result.unavailableReason);
	}
	return undefined;
}
