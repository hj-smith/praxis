import { practiceBridgeResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = await request.json().catch(() => ({})) as { locale?: string };
	const locale = body.locale === "zh-CN" ? "zh-CN" : "en";
	return practiceBridgeResponse(id, undefined, locale);
}
