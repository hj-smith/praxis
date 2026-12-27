"use client";

import { useCallback, useEffect, useState } from "react";
import type { ModelCatalogRefreshResponse, ModelCatalogResponse } from "@/src/core";
import { onSettingsSaved } from "@/components/settings-signal";

export async function readPickerJson<T>(response: Response): Promise<T> {
	if (response.ok) return response.json() as Promise<T>;
	const contentType = response.headers.get("content-type") ?? "";
	const reason = contentType.includes("application/json")
		? (await response.json() as { error?: string }).error
		: contentType.startsWith("text/plain") ? await response.text() : undefined;
	throw new Error(reason || `${response.status} ${response.statusText}`.trim());
}

// Shared stale-while-revalidate catalog. Metadata refreshes retain the last
// good snapshot; connection changes clear selectable models immediately.
let catalogCache: ModelCatalogResponse | undefined;
let catalogError: string | null = null;
let catalogInflight: Promise<void> | undefined;
let catalogGeneration = 0;
let catalogFetchedAt = 0;
let stopCatalogSignals: (() => void) | undefined;
let stopVisibilitySync: (() => void) | undefined;
const CATALOG_STALE_MS = 30_000;
const catalogReaders = new Set<() => void>();
const publishCatalog = () => { for (const reader of catalogReaders) reader(); };

const CATALOG_STORAGE_KEY = "lh:model-catalog:v1";

function readCachedCatalog(): ModelCatalogResponse | undefined {
	if (catalogCache) return catalogCache;
	if (typeof window === "undefined") return undefined;
	try {
		const raw = window.sessionStorage.getItem(CATALOG_STORAGE_KEY);
		if (!raw) return undefined;
		const parsed = JSON.parse(raw) as ModelCatalogResponse;
		if (parsed && Array.isArray(parsed.models)) {
			catalogCache = parsed;
			return parsed;
		}
	} catch { /* ignore storage errors */ }
	return undefined;
}

function writeCachedCatalog(catalog: ModelCatalogResponse): void {
	if (typeof window === "undefined") return;
	try { window.sessionStorage.setItem(CATALOG_STORAGE_KEY, JSON.stringify(catalog)); } catch { /* ignore */ }
}

function fetchCatalog(revalidate = false): void {
	if (revalidate) { catalogGeneration++; catalogInflight = undefined; }
	if (catalogInflight) return;
	const generation = catalogGeneration;
	catalogError = null;
	publishCatalog();
	catalogInflight = fetch("/api/models", { cache: "no-store" })
		.then(readPickerJson<ModelCatalogResponse>)
		.then((c) => {
			if (generation === catalogGeneration) {
				catalogCache = c;
				catalogError = null;
				catalogFetchedAt = Date.now();
				writeCachedCatalog(c);
				publishCatalog();
			}
		})
		.catch((error: Error) => {
			if (generation === catalogGeneration) { catalogError = error.message; publishCatalog(); }
		})
		.finally(() => { if (generation === catalogGeneration) catalogInflight = undefined; });
}

/** Explicit settings action, separate from ordinary reads/rereads. */
export async function refreshRemoteModelCatalog() {
	const generation = catalogGeneration;
	const response = await fetch("/api/models", { method: "POST" });
	if (!response.ok) throw new Error("Model catalog refresh failed");
	const { outcome, catalog } = await response.json() as ModelCatalogRefreshResponse;
	if (generation === catalogGeneration) {
		catalogGeneration++;
		catalogInflight = undefined;
		catalogCache = catalog;
		catalogError = null;
		catalogFetchedAt = Date.now();
		writeCachedCatalog(catalog);
		publishCatalog();
	} else {
		// A settings/connection change superseded this response. Re-read the
		// local catalog instead of reviving a stale selection or connection.
		fetchCatalog(true);
	}
	return outcome;
}

export function useModelCatalog(): { catalog: ModelCatalogResponse | undefined; error: string | null; refresh: () => void } {
	const [snapshot, setSnapshot] = useState(() => ({ catalog: catalogCache, error: catalogError }));
	useEffect(() => {
		const cached = readCachedCatalog();
		if (cached && snapshot.catalog !== cached) {
			setSnapshot({ catalog: cached, error: catalogError });
		}
		const first = catalogReaders.size === 0;
		const read = () => setSnapshot({ catalog: catalogCache, error: catalogError });
		catalogReaders.add(read);
		if (first) {
			stopCatalogSignals = onSettingsSaved((section) => {
				if (section === "keys" || section === "claudeCode" || section === "antigravity") {
					catalogGeneration++; catalogInflight = undefined; catalogCache = undefined;
					fetchCatalog();
				} else if (section === "models") fetchCatalog(true);
			});
			if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
				const onVisible = () => {
					if (document.visibilityState === "visible" && Date.now() - catalogFetchedAt >= CATALOG_STALE_MS) {
						fetchCatalog(true);
					}
				};
				document.addEventListener("visibilitychange", onVisible);
				stopVisibilitySync = () => document.removeEventListener("visibilitychange", onVisible);
			}
			fetchCatalog(true);
		} else if (!catalogInflight && catalogFetchedAt > 0 && Date.now() - catalogFetchedAt >= CATALOG_STALE_MS) {
			fetchCatalog(true);
		} else fetchCatalog();
		read();
		return () => {
			catalogReaders.delete(read);
			if (!catalogReaders.size) {
				stopCatalogSignals?.();
				stopCatalogSignals = undefined;
				stopVisibilitySync?.();
				stopVisibilitySync = undefined;
			}
		};
	}, []);
	const refresh = useCallback(() => fetchCatalog(true), []);
	return { ...snapshot, refresh };
}
