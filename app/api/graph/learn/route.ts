import { graphSourceLesson, nodeLesson, recentGraphSources, storeFileErrorResponse } from "@/src/server";

export async function GET(request: Request) {
	const query = new URL(request.url).searchParams;
	try {
		if (query.has("source")) {
			const lesson = graphSourceLesson(query.get("source")!);
			return lesson ? Response.json(lesson) : Response.json({ error: "Source has no live propositions" }, { status: 404 });
		}
		if (query.has("node")) {
			const lesson = nodeLesson(query.get("node")!, query.get("mode") === "teach");
			return lesson ? Response.json(lesson) : Response.json({ error: "Proposition not found" }, { status: 404 });
		}
		return Response.json({ sources: recentGraphSources() });
	} catch (error) {
		return storeFileErrorResponse(error) ?? Response.json({ error: "Unable to read learning context" }, { status: 500 });
	}
}
