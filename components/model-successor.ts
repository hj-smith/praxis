import type { ModelCatalogEntry } from "@/src/core";

/** A likely replacement for a model the catalog no longer offers: the same
 *  model under a renamed route (antigravity/x → agy-cli/x), else the newest
 *  version of the same family on the same route (gpt-6.1-sol → gpt-6.2-sol). */
export function modelSuccessor(
	gone: { provider: string; id: string },
	catalog: readonly ModelCatalogEntry[],
): ModelCatalogEntry | undefined {
	const sameProvider = catalog.filter((m) => m.provider === gone.provider);
	const slash = gone.id.lastIndexOf("/");
	const route = slash >= 0 ? gone.id.slice(0, slash + 1) : "";
	const name = gone.id.slice(slash + 1);
	const renamed = sameProvider.find((m) => m.id !== gone.id && m.id.slice(m.id.lastIndexOf("/") + 1) === name);
	if (renamed) return renamed;
	const family = (id: string) => id.replace(/\d+(\.\d+)*/g, "#");
	const version = (id: string) => (id.match(/\d+(\.\d+)*/g) ?? []).join(".").split(".").map(Number);
	const newer = (a: number[], b: number[]) => {
		for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
		return false;
	};
	return sameProvider
		.filter((m) => m.id.startsWith(route) && family(m.id) === family(gone.id))
		.reduce<ModelCatalogEntry | undefined>((best, m) => (!best || newer(version(m.id), version(best.id)) ? m : best), undefined);
}
