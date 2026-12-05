import { renderMobileDiagram } from "@/src/server";

export async function POST(request: Request) {
	const body = await request.json().catch(() => null) as { source?: unknown; dark?: boolean } | null;
	if (typeof body?.source !== "string" || !body.source.trim() || body.source.length > 50_000) {
		return Response.json({ error: "Missing or oversized Mermaid diagram" }, { status: 400 });
	}
	try {
		return Response.json(await renderMobileDiagram(body.source, body.dark === true), {
			headers: { "Cache-Control": "private, no-store" },
		});
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 422 });
	}
}
