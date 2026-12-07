import { graphSourceStudy } from "@/src/server/source-study";
import { storeFileErrorResponse } from "@/src/server";

export async function GET(_request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
	try {
		const { sourceId } = await params;
		const study = await graphSourceStudy(sourceId);
		return study ? Response.json(study) : Response.json({ error: "找不到这份资料。" }, { status: 404 });
	} catch (error) {
		return storeFileErrorResponse(error) ?? Response.json({ error: "资料学习进度读取失败。" }, { status: 500 });
	}
}
