import { graphChainTable, graphHistoryFrame, graphHistoryView, graphOverview, graphSearch, graphView } from "@/src/server";

/**
 * The home graph view's data endpoint (W4; vision §1 "Home page") — thin
 * transport: the server entry (src/server/graph.ts) returns nodes, edges,
 * session provenance, and per-session understanding observations.
 */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	try {
		const params = new URL(request.url).searchParams;
		const locale = params.get("locale");
		const acceptLanguage = request.headers.get("accept-language");
		switch (params.get("view")) {
			case "overview": return Response.json(graphOverview(locale, acceptLanguage));
			case "history": return Response.json(graphHistoryView(locale, acceptLanguage));
			case "history-frame": {
				const rawAt = params.get("at");
				const at = Number(rawAt);
				return rawAt !== null && Number.isFinite(at) && Math.abs(at) <= 8.64e15
					? Response.json(graphHistoryFrame(at, locale, acceptLanguage))
					: Response.json({ error: "Invalid graph history timestamp" }, { status: 400 });
			}
			case "search": return Response.json({ ids: graphSearch(params.get("q") ?? "", locale, acceptLanguage) });
			case "chains": return Response.json(graphChainTable(locale, acceptLanguage));
		}
		return Response.json(graphView(locale, acceptLanguage));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const init = { status: 500, headers: { Vary: "Accept" } };
		// Legacy graph views parse every JSON body as a graph snapshot.
		return request.headers.get("accept")?.includes("application/json")
			? Response.json({ error: reason }, init)
			: new Response(reason, init);
	}
}
