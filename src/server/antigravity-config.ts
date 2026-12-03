import { getAntigravityBinary } from "../agent/antigravity/installation.ts";
import { settingsStore } from "../store/settings.ts";

export function antigravityEnabled(): boolean {
	return settingsStore.readSettings()?.antigravity?.enabled === true;
}

export function antigravityAvailable(): boolean {
	return antigravityEnabled() && getAntigravityBinary() !== null;
}
