import { readGlossary, writeGlossary, type GlossaryTerm } from "@/src/server";
import { storeFileErrorResponse } from "@/src/store/read-file";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The translation glossary (ZX-07): the whole list is replaced on PUT. */
export function GET() {
	try { return Response.json({ terms: readGlossary() }); }
	catch (error) { const response = storeFileErrorResponse(error); if (response) return response; throw error; }
}
export async function PUT(request: Request) {
	const { terms } = await request.json() as { terms: GlossaryTerm[] };
	return Response.json({ terms: writeGlossary(terms) });
}
