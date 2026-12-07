import { readSourceFigure } from "@/src/server/source-figures";

export async function GET(_request: Request, { params }: { params: Promise<{ sourceId: string; figureId: string }> }) {
	const { sourceId, figureId } = await params;
	const item = await readSourceFigure(sourceId, figureId);
	if (!item) return new Response(null, { status: 404 });
	return new Response(new Uint8Array(item.bytes), {
		headers: {
			"Content-Type": item.mime,
			"Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
