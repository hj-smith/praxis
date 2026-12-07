import { addLibrary, libraryResponse, removeLibrary, renameLibrary, settledLibraryResponse, type NamedLibraryRoot } from "@/src/server/library";
import { graphStore } from "@/src/store/graph";
import { sourceOrganizationStore } from "@/src/store/source-organization";

export const runtime = "nodejs";

function respond(handler: (request: Request) => Response | Promise<Response>) {
	return async (request: Request) => {
		try { return await handler(request); }
		catch (error) { return Response.json({ error: (error as Error).message }, { status: 500 }); }
	};
}

async function withStudySources(response: Response) {
	if (!response.ok) return response;
	const body = await response.json() as { roots: NamedLibraryRoot[] };
	const sources = new Map(graphStore.readSources().map(({ filePath, id }) => [filePath, id]));
	const roots = body.roots.map((root) => ({ ...root, files: root.files.map((file) => {
		const studySourceId = sources.get(file.filePath);
		return studySourceId ? { ...file, studySourceId } : file;
	}) }));
	return Response.json({ ...body, roots }, { status: response.status });
}

export const GET = respond(async (request) => {
	const params = new URL(request.url).searchParams;
	if (params.has("organization")) return Response.json({ unreadableCount: sourceOrganizationStore.read().unreadableCount ?? 0 });
	return withStudySources(params.has("afterScan") ? await settledLibraryResponse() : libraryResponse());
});
export const POST = respond(async (request) => withStudySources(await addLibrary(request)));
export const PATCH = respond(async (request) => withStudySources(await renameLibrary(request)));
export const DELETE = respond(async (request) => withStudySources(await removeLibrary(request)));
