import { piEngineForSpec, piModels, type PiEngine, type ResolvedModelSpec } from "../agent/models.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { providerKeyPresent } from "./keys.ts";
import { currentServicePolicy } from "./model-service-runtime.ts";
import { stores } from "./stores.ts";

const automaticModels = ["grok/grok-4.7@500k", "grok/grok-4.7-build-fast@500k", "workbuddy/hy4flash-free"];

export function quotaBackupSpec(primary?: { provider: string; id: string }, excludedProvider?: string): ResolvedModelSpec | undefined {
	const saved = resolveSlot(stores.settingsStore.readSettings()?.models?.backup);
	const configured = saved?.provider === excludedProvider ? undefined : saved;
	const candidates: ResolvedModelSpec[] = configured ? [configured] : automaticModels.map((id) => ({ provider: "custom", id, thinkingLevel: "low" }));
	return candidates.find(({ provider, id }) => provider !== excludedProvider && (provider !== primary?.provider || id !== primary.id) &&
		providerKeyPresent(provider) && currentServicePolicy(provider, id).available &&
		(configured || piModels().getModel(provider, id)));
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
