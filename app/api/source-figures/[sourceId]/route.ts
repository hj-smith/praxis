import { readSourceFigures } from "@/src/server/source-figures";

export async function GET(_request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
	const { sourceId } = await params;
	return Response.json(readSourceFigures(sourceId));
}
