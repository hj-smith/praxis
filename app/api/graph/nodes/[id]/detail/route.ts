import { graphStudyDetail } from "@/src/server";
import { graphNodeDetail } from "@/src/server";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const detail = graphNodeDetail(id);
		return detail ? Response.json({ ...detail, ...await graphStudyDetail(detail.node) }) : Response.json({ error: "No such node", code: "not_found" }, { status: 404 });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}
