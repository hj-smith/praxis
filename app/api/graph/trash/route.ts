import { graphTrash } from "@/src/server";

export function GET() {
	return Response.json(graphTrash());
}
