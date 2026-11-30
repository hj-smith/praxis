import { libraryPreviewResponse } from "@/src/server";

export const runtime = "nodejs";
export async function GET(request: Request): Promise<Response> {
	try { return await libraryPreviewResponse(request); }
	catch (error) { return Response.json({ ok: false, error: (error as Error).message }, { status: 500 }); }
}
