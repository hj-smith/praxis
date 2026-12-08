import { connectLocalGateway, probeLocalGateway } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	try {
		return Response.json(await probeLocalGateway(), { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
		return Response.json({ error: cause ? `${reason}: ${cause}` : reason }, { status: 502, headers: { "Cache-Control": "no-store" } });
	}
}

export async function POST() {
	try {
		return Response.json(await connectLocalGateway(), { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}
}
