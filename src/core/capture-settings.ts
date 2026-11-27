/** Invalid optional capture overrides must not prevent API startup. */
export function positiveCaptureSetting(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
	const raw = env[key];
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!raw.trim() || !Number.isSafeInteger(value) || value <= 0) {
		console.warn(`Invalid ${key}; using default ${fallback}`);
		return fallback;
	}
	return value;
}
