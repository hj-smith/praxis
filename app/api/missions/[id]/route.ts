import { analyzeDeliverableGrounding, exportGroundedDeliverableMarkdown, isMissionDeliverableType, type MissionFrontierItem } from "@/src/core";
import { deleteMission, getMissionDetail, patchMissionRecord, purgeMission } from "@/src/server";
import { missionErrorResponse } from "@/src/server/missions";

export async function GET(
	_req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	try {
		const detail = getMissionDetail(id);
		if (!detail) {
			return Response.json({ error: "Mission not found", code: "not_found" }, { status: 404 });
		}
		return Response.json(detail);
	} catch (error) { return missionErrorResponse(error); }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = await req.json().catch(() => null) as { draftMarkdown?: unknown; locale?: string } | null;
	if (typeof body?.draftMarkdown !== "string") return Response.json({ error: "需要提供成果文稿" }, { status: 400 });
	try {
		const detail = getMissionDetail(id);
		if (!detail) return Response.json({ error: "找不到工作室任务" }, { status: 404 });
		if (detail.epistemicError) return Response.json({ error: detail.epistemicError }, { status: 503 });
		const { frontier } = detail.mission;
		const { draftMarkdown } = body;
		const locale = body.locale === "en" ? "en" : "zh-CN";
		return Response.json({
			grounding: analyzeDeliverableGrounding(draftMarkdown, frontier, detail.availableNodes, detail.epistemicStates),
			markdown: exportGroundedDeliverableMarkdown(draftMarkdown, frontier, { locale, graphNodes: detail.availableNodes, epistemicStates: detail.epistemicStates }),
		});
	} catch (error) { return missionErrorResponse(error); }
}

export async function PATCH(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const body = (await req.json().catch(() => null)) as {
		title?: unknown;
		objective?: unknown;
		deliverableType?: unknown;
		sourceIds?: unknown;
		frontier?: unknown;
		draftMarkdown?: unknown;
	} | null;

	if (!body || typeof body !== "object") {
		return Response.json({ error: "Invalid JSON body", code: "bad_request" }, { status: 400 });
	}

	if (body.deliverableType !== undefined && !isMissionDeliverableType(body.deliverableType)) {
		return Response.json(
			{ error: "Invalid deliverableType", code: "invalid_deliverable_type" },
			{ status: 400 },
		);
	}

	try {
		const updated = patchMissionRecord(id, {
			...(typeof body.title === "string" ? { title: body.title } : {}),
			...(typeof body.objective === "string" ? { objective: body.objective } : {}),
			...(isMissionDeliverableType(body.deliverableType) ? { deliverableType: body.deliverableType } : {}),
			...(Array.isArray(body.sourceIds)
				? { sourceIds: body.sourceIds.filter((s): s is string => typeof s === "string") }
				: {}),
			...(Array.isArray(body.frontier) ? { frontier: body.frontier as MissionFrontierItem[] } : {}),
			...(typeof body.draftMarkdown === "string" ? { draftMarkdown: body.draftMarkdown } : {}),
		});

		if (!updated) {
			return Response.json({ error: "Mission not found", code: "not_found" }, { status: 404 });
		}
		return Response.json(updated);
	} catch (error) { return missionErrorResponse(error); }
}

export async function DELETE(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const purge = new URL(req.url).searchParams.get("purge") === "1";
	const removed = purge ? purgeMission(id) : deleteMission(id);
	if (!removed) {
		return Response.json({ error: "Mission not found", code: "not_found" }, { status: 404 });
	}
	return Response.json({ ok: true, id });
}
