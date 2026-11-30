import { addLibrary, libraryResponse, removeLibrary, renameLibrary, settledLibraryResponse } from "@/src/server/library";
import { sourceOrganizationStore } from "@/src/store/source-organization";

export const runtime = "nodejs";

function respond(handler: (request: Request) => Response | Promise<Response>) {
	return async (request: Request) => {
		try { return await handler(request); }
		catch (error) { return Response.json({ error: (error as Error).message }, { status: 500 }); }
	};
}

export const GET = respond((request) => {
	const params = new URL(request.url).searchParams;
	if (params.has("organization")) return Response.json({ unreadableCount: sourceOrganizationStore.read().unreadableCount ?? 0 });
	return params.has("afterScan") ? settledLibraryResponse() : libraryResponse();
});
export const POST = respond(addLibrary);
export const PATCH = respond(renameLibrary);
export const DELETE = respond(removeLibrary);
