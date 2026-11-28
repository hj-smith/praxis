import { translateParagraphs } from "@/src/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** POST {paragraphs, title?, target?} → {paragraphs, cached}: the bilingual reader's batches (ZX-07). */
export async function POST(request: Request) {
	try {
		return Response.json(await translateParagraphs(await request.json() as { paragraphs: string[]; title?: string; target?: string }));
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "Translation failed" }, { status: 502 });
	}
}
