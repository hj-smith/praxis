import { pluginTransport } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ resource: string[] }> };

export async function GET(_request: Request, context: Context) {
	const { resource } = await context.params;
	const [id, operation, ...file] = resource;
	if (resource.length === 1 && id === "registry") return pluginTransport.list();
	if (id && operation === "assets" && file.length) return pluginTransport.asset(id, file);
	return Response.json({ error: "插件资源不存在。" }, { status: 404 });
}

export async function POST(request: Request, context: Context) {
	const { resource } = await context.params;
	const [id, operation] = resource;
	if (resource.length === 2 && id && operation === "call") return pluginTransport.call(id, request);
	return Response.json({ error: "插件动作不存在。" }, { status: 404 });
}
