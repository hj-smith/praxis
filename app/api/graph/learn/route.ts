import { graphLightAction, graphLightInput, graphSourceLesson, nodeLesson, recentGraphSources, storeFileErrorResponse } from "@/src/server";

export async function GET(request: Request) {
	const query = new URL(request.url).searchParams;
	const locale = query.get("locale");
	const acceptLanguage = request.headers.get("accept-language");
	try {
		if (query.has("source")) {
			const lesson = graphSourceLesson(query.get("source")!, locale, acceptLanguage);
			return lesson ? Response.json(lesson) : Response.json({ error: "Source has no live propositions" }, { status: 404 });
		}
		if (query.has("node")) {
			const lesson = nodeLesson(query.get("node")!, query.get("mode") === "teach", locale, acceptLanguage);
			return lesson ? Response.json(lesson) : Response.json({ error: "Proposition not found" }, { status: 404 });
		}
		return Response.json({ sources: recentGraphSources() });
	} catch (error) {
		return storeFileErrorResponse(error) ?? Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}

export async function POST(request: Request) {
	const input = graphLightInput.safeParse(await request.json().catch(() => null));
	if (!input.success) return Response.json({ error: "Invalid learning action" }, { status: 400 });
	const locale = new URL(request.url).searchParams.get("locale");
	const acceptLanguage = request.headers.get("accept-language");
	try {
		const result = await graphLightAction(input.data, request.signal, undefined, undefined, locale, acceptLanguage);
		return result ? Response.json(result) : Response.json({ error: "Node or question not found" }, { status: 404 });
	} catch (error) {
		const storeError = storeFileErrorResponse(error);
		if (storeError) return storeError;
		console.error("[graph] light learning failed:", error instanceof Error ? error.message : error);
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 });
	}
}
