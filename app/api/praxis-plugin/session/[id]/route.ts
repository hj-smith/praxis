import { mobilePluginSession } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const session = await mobilePluginSession(id);
	return session ? Response.json(session, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
}
