import { sourceTrash } from "@/src/server/source-deletion";

export const dynamic = "force-dynamic";

export function GET() {
	return Response.json({ entries: sourceTrash() });
}
