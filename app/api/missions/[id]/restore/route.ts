import { restoreMission } from "@/src/server";

export async function POST(
	_req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const mission = restoreMission(id);
	if (!mission) {
		return Response.json({ error: "Mission not found", code: "not_found" }, { status: 404 });
	}
	return Response.json({ mission });
}
