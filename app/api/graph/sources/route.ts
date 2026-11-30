import { deleteSources, readOrganizationAction, readSourceDeletionDirectory, sourceDirectory, SourceDeletionError, SourceOrganizationInputError } from "@/src/server";
import { emit } from "@/src/core";
import { storeFileErrorResponse } from "@/src/store/read-file";

export const dynamic = "force-dynamic";

export async function GET() {
	try { return Response.json(readSourceDeletionDirectory()); }
	catch (error) { return organizationError(error); }
}

export async function DELETE(request: Request) {
	try { return Response.json(deleteSources(await readOrganizationAction(request))); }
	catch (error) {
		if (error instanceof SourceDeletionError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
		return organizationError(error);
	} finally {
		emit("sources-changed", {}); emit("chats-changed", {}); emit("activity-changed", {});
	}
}

export async function POST(request: Request) {
	try { return Response.json(sourceDirectory.change(await readOrganizationAction(request))); }
	catch (error) { return organizationError(error); }
}

function organizationError(error: unknown): Response {
	return storeFileErrorResponse(error) ?? Response.json({ error: error instanceof Error ? error.message : String(error) }, {
		status: error instanceof SourceOrganizationInputError ? 400 : 500,
	});
}
