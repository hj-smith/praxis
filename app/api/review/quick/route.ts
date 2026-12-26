import { getQuickReviewQueue, quickReviewResponse, reviewView } from "@/src/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request) {
	try {
		const params = new URL(request.url).searchParams;
		const locale = params.get("locale") ?? undefined;
		const groupKey = params.get("groupKey") ?? undefined;
		const now = Date.now();
		const queue = getQuickReviewQueue({ budgetMinutes: Number(params.get("budget")), groupKey, locale }, now);
		const snapshot = reviewView(now, locale);
		const filterGroup = <T extends { language?: { target: string } }>(items: readonly T[]) =>
			groupKey?.startsWith("lang:")
				? items.filter((item) => `lang:${item.language?.target ?? ""}` === groupKey)
				: groupKey === "knowledge"
					? items.filter((item) => item.language === undefined)
					: items;
		const dueReviewsCount = filterGroup(snapshot.dueReviews).length;
		const dueNewCount = filterGroup(snapshot.dueNew).length;
		const roundCount = queue.cards.length;
		const dueTotal = dueReviewsCount + dueNewCount;
		return Response.json(
			{
				...queue,
				dueTotal,
				deferredCount: Math.max(0, dueTotal - roundCount),
				roundCount,
				dueReviewsCount,
				dueNewCount,
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return Response.json({ error: message }, { status: message.startsWith("invalid_") ? 400 : 500 });
	}
}

export function POST(request: Request) {
	return quickReviewResponse(request, "POST");
}
