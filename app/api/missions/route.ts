import { isMissionDeliverableType } from "@/src/core";
import { createMissionRecord, listMissionsOverview } from "@/src/server";

export async function GET() {
	return Response.json(listMissionsOverview());
}

export async function POST(req: Request) {
	const body = (await req.json().catch(() => null)) as {
		title?: unknown;
		objective?: unknown;
		deliverableType?: unknown;
		sourceIds?: unknown;
		keywords?: unknown;
		draftMarkdown?: unknown;
		locale?: unknown;
		synthesizeGaps?: unknown;
	} | null;

	const rawObjective = typeof body?.objective === "string" ? body.objective.trim() : "";
	const rawTitle = typeof body?.title === "string" ? body.title.trim() : "";
	const objective = rawObjective || rawTitle;

	if (!objective) {
		return Response.json(
			{ error: "objective is required", code: "missing_objective" },
			{ status: 400 },
		);
	}

	if (body?.deliverableType !== undefined && !isMissionDeliverableType(body.deliverableType)) {
		return Response.json(
			{ error: "Invalid deliverableType", code: "invalid_deliverable_type" },
			{ status: 400 },
		);
	}

	const created = await createMissionRecord({
		...(rawTitle ? { title: rawTitle } : {}),
		objective,
		...(isMissionDeliverableType(body?.deliverableType) ? { deliverableType: body.deliverableType } : {}),
		...(Array.isArray(body?.sourceIds)
			? { sourceIds: body.sourceIds.filter((s): s is string => typeof s === "string") }
			: {}),
		...(Array.isArray(body?.keywords)
			? { keywords: body.keywords.filter((s): s is string => typeof s === "string") }
			: {}),
		...(typeof body?.draftMarkdown === "string" ? { draftMarkdown: body.draftMarkdown } : {}),
		...(body?.locale === "en" || body?.locale === "zh-CN" ? { locale: body.locale } : {}),
		...(typeof body?.synthesizeGaps === "boolean" ? { synthesizeGaps: body.synthesizeGaps } : {}),
	});

	return Response.json(created, { status: 201 });
}
