import { graphSourcePage } from "@/src/server";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const query = new URL(request.url).searchParams;
	const page = Number.parseInt(query.get("page") ?? "1", 10) || 1;
	const result = await graphSourcePage((await params).id, page, query.get("view") === "paragraphs");
	return result ? Response.json(result) : Response.json({ error: "Source text unavailable" }, { status: 404 });
}
