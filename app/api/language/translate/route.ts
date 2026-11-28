import { translateSelection } from "@/src/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** POST {text, context?, title?, target?} → {translation, meaning, lang, cached} (ZX-07). */
export async function POST(request: Request) {
	const body = await request.json() as { text: string; context?: string; title?: string; target?: string };
	try {
		return Response.json(await translateSelection(body));
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "Translation failed" }, { status: 502 });
	}
}
