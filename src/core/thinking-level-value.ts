import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

// Magpie advertises ultra; the current SDK's type union ends at max.
// Keep the literal on disk and in the UI; thinking-levels.ts adapts only
// the final SDK request, without changing the selected value.
export const ULTRA = "ultra" as ThinkingLevel;
