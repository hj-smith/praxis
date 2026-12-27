import { modelCatalog, refreshConnectionCatalog, refreshGatewayModels, refreshModelCatalog } from "@/src/server";
import type { ModelCatalogRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): pi-ai's configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
export async function GET(request?: Request) {
	try {
		const force = Boolean(request && new URL(request.url, "http://localhost").searchParams.get("refresh") === "1");
		const warm = !force ? modelCatalog() : null;
		if (warm && warm.models.length > 0) {
			// Return the warm catalog immediately so page mounts never stall on
			// upstream gateway/CLI discovery; refresh stale entries in background.
			void Promise.all([
				refreshConnectionCatalog(),
				refreshGatewayModels({ force: false, awaitRefresh: false, timeoutMs: 3_000 }),
			]).catch(() => {});
			return Response.json(warm, { headers });
		}
		await Promise.all([
			refreshConnectionCatalog(),
			refreshGatewayModels({ force, awaitRefresh: true, timeoutMs: 3_000 }),
		]);
		return Response.json(modelCatalog(), { headers });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500, headers });
	}
}

/** Only this explicit action may contact pi.dev. The API Proxy guards it. */
export async function POST() {
	let outcome;
	try { outcome = await refreshModelCatalog(); }
	catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502, headers }); }
	return Response.json({ outcome, catalog: modelCatalog() } satisfies ModelCatalogRefreshResponse, { headers });
}
