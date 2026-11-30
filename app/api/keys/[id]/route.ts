/** Write or remove an ordinary credential. `id` is its auth.json/env name. */
import { deleteKey, isWritableAuthKey, saveKey } from "@/src/server";

import { storeFileErrorResponse } from "@/src/store/read-file";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

async function putKey(req: Request, { params }: Params) {
	const { id } = await params;
	if (!isWritableAuthKey(id)) {
		return Response.json({ error: `unknown key "${id}"` }, { status: 404 });
	}
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "body must be JSON" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { value?: unknown }).value !== "string") {
		return Response.json({ error: "body must be {value: string}" }, { status: 400 });
	}
	const result = saveKey(id, (body as { value: string }).value);
	if (!result.ok) return Response.json({ error: result.error }, { status: 400 });
	return Response.json({ status: result.status });
}

async function deleteKeyRoute(_req: Request, { params }: Params) {
	const { id } = await params;
	if (!isWritableAuthKey(id)) {
		return Response.json({ error: `unknown key "${id}"` }, { status: 404 });
	}
	return Response.json({ status: deleteKey(id) });
}

export async function PUT(req: Request, ctx: Params) {
	try {
		return await putKey(req, ctx);
	} catch (error) {
		const response = storeFileErrorResponse(error);
		if (response) return response;
		throw error;
	}
}

export async function DELETE(req: Request, ctx: Params) {
	try {
		return await deleteKeyRoute(req, ctx);
	} catch (error) {
		const response = storeFileErrorResponse(error);
		if (response) return response;
		throw error;
	}
}
