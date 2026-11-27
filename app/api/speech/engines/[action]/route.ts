// Speech is not exported by the server barrel; the routes import the proxy directly.
// eslint-disable-next-line import/no-restricted-paths
import { proxySpeech } from "@/src/server/speech";

/** Load or unload VoxCPM2 on the GPU: POST /api/speech/engines/load | unload. */
export async function POST(request: Request, { params }: { params: Promise<{ action: string }> }): Promise<Response> {
	const { action } = await params;
	if (action !== "load" && action !== "unload") return Response.json({ error: "Unknown action" }, { status: 404 });
	return proxySpeech(request, `engines/voxcpm2/${action}`);
}
