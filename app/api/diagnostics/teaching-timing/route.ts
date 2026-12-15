import { recentTeachingTimings } from "@/src/server/teaching-timing";

export const dynamic = "force-dynamic";
export function GET() {
	return Response.json({ turns: recentTeachingTimings() }, { headers: { "Cache-Control": "no-store" } });
}
