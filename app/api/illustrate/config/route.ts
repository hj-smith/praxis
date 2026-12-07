import { getIllustrateConfig } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(await getIllustrateConfig(), { headers: { "Cache-Control": "no-store" } });
}
