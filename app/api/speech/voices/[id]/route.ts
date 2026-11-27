// Speech is not exported by the server barrel; the routes import the proxy directly.
// eslint-disable-next-line import/no-restricted-paths
import { proxySpeech } from "@/src/server/speech";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await params;
	if (!/^my-[a-f0-9]{6,32}$/.test(id)) return Response.json({ error: "Unknown voice" }, { status: 404 });
	return proxySpeech(request, `voices/${id}`);
}
