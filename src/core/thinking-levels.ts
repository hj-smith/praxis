import { getSupportedThinkingLevels as sdkLevels, clampThinkingLevel as sdkClamp, type Api, type Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

// The current agent SDK types stop at max. Keep its types at the boundary,
// but preserve Magpie's extra effort instead of silently changing it to max.
import { ULTRA } from "./thinking-level-value.ts";
export { ULTRA };
export function getSupportedThinkingLevels(model: Model<Api>): ThinkingLevel[] {
	const levels = sdkLevels(model);
	const mapping = model.thinkingLevelMap as Record<string, unknown> | undefined;
	return model.reasoning && mapping?.ultra === "ultra" ? [...levels, ULTRA] : levels;
}
export function clampThinkingLevel(model: Model<Api>, level: ThinkingLevel): ThinkingLevel {
	return level === ULTRA && getSupportedThinkingLevels(model).includes(ULTRA) ? ULTRA : sdkClamp(model, level);
}

/** SDK's OpenAI adapter clamps known levels before consulting the wire map.
 * Use its max slot solely for this request, mapping it to the literal ultra.
 * The catalog, saved setting and agent state continue to say ultra. */
export function sdkThinkingRequest(model: Model<Api>, level: ThinkingLevel) {
	return level === ULTRA
		? { model: { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, max: "ultra" } } as Model<Api>, level: "max" as ThinkingLevel }
		: { model, level };
}
