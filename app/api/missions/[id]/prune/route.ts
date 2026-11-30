import { repruneMissionRecord } from "@/src/server";
import { missionErrorResponse } from "@/src/server/missions";

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const body = (await req.json().catch(() => ({}))) as {
		objective?: unknown;
		keywords?: unknown;
		sourceIds?: unknown;
		synthesizeGaps?: unknown;
	};

	try {
		const result = await repruneMissionRecord(id, {
			...(typeof body.objective === "string" ? { objective: body.objective } : {}),
			...(Array.isArray(body.keywords)
				? { keywords: body.keywords.filter((s): s is string => typeof s === "string") }
				: {}),
			...(Array.isArray(body.sourceIds)
				? { sourceIds: body.sourceIds.filter((s): s is string => typeof s === "string") }
				: {}),
			...(typeof body.synthesizeGaps === "boolean" ? { synthesizeGaps: body.synthesizeGaps } : {}),
		});

		if (!result) {
			return Response.json({ error: "Mission not found", code: "not_found" }, { status: 404 });
		}
		return Response.json(result);
	} catch (error) { return missionErrorResponse(error); }
}
