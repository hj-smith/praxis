import { readGlossary, writeGlossary, type GlossaryTerm } from "@/src/server";
import { storeFileErrorResponse } from "@/src/store/read-file";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The translation glossary is shared by the web editor, the reader, and Praxis on phones. */
export function GET() {
	try { return Response.json({ terms: readGlossary() }); }
	catch (error) { const response = storeFileErrorResponse(error); if (response) return response; throw error; }
}
export async function PUT(request: Request) {
	const { terms } = await request.json() as { terms: GlossaryTerm[] };
	return Response.json({ terms: writeGlossary(terms) });
}

type GlossaryChange = { append: GlossaryTerm[] } |
	{ index: number; before: GlossaryTerm; after: GlossaryTerm | null };

function sameTerm(a: GlossaryTerm | undefined, b: GlossaryTerm) {
	return a?.source === b.source && a?.target === b.target && a?.note === b.note && a?.trashedAt === b.trashedAt;
}

export async function PATCH(request: Request) {
	const change = await request.json() as GlossaryChange;
	try {
		const terms = readGlossary();
		if ("append" in change) return Response.json({ terms: writeGlossary([...terms, ...change.append]) });
		const index = change.index;
		if (!sameTerm(terms[index], change.before)) {
			return Response.json({ error: "术语表已在其他设备上更新。请刷新后再编辑这条术语。" }, { status: 409 });
		}
		if (change.after === null) terms.splice(index, 1);
		else terms[index] = change.after;
		return Response.json({ terms: writeGlossary(terms) });
	} catch (error) {
		const response = storeFileErrorResponse(error);
		if (response) return response;
		throw error;
	}
}
