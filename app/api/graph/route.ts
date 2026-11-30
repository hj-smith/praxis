import { graphView } from "@/src/server";

/**
 * The home graph view's data endpoint (W4; vision §1 "Home page") — thin
 * transport: the server entry (src/server/graph.ts) returns nodes, edges,
 * session provenance, and per-session understanding observations.
 */

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	try {
		return Response.json(graphView());
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const init = { status: 500, headers: { Vary: "Accept" } };
		// Legacy graph views parse every JSON body as a graph snapshot.
		return request.headers.get("accept")?.includes("application/json")
			? Response.json({ error: reason }, init)
			: new Response(reason, init);
	}
}
