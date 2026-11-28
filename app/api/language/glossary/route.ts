import { readGlossary, writeGlossary, type GlossaryTerm } from "@/src/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The translation glossary (ZX-07): the whole list is replaced on PUT. */
export function GET() { return Response.json({ terms: readGlossary() }); }
export async function PUT(request: Request) {
	const { terms } = await request.json() as { terms: GlossaryTerm[] };
	return Response.json({ terms: writeGlossary(terms) });
}
