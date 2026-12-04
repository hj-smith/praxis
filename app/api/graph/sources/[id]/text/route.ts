import { graphSourcePage } from "@/src/server";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const page = Number.parseInt(new URL(request.url).searchParams.get("page") ?? "1", 10) || 1;
	const result = await graphSourcePage((await params).id, page);
	return result ? Response.json(result) : Response.json({ error: "Source text unavailable" }, { status: 404 });
}
