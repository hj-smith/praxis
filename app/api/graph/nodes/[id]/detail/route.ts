import { graphNodeDetail, graphStudyDetail } from "@/src/server";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const locale = new URL(req.url).searchParams.get("locale");
		const acceptLanguage = req.headers.get("accept-language");
		const detail = graphNodeDetail(id, locale, acceptLanguage);
		return detail
			? Response.json({ ...detail, ...await graphStudyDetail(detail.node, locale, acceptLanguage) })
			: Response.json({ error: "No such node", code: "not_found" }, { status: 404 });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}
