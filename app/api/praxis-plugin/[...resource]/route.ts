import { pluginTransport } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ resource: string[] }> };

export async function GET(_request: Request, context: Context) {
	const { resource } = await context.params;
	const [id, operation, ...file] = resource;
	if (resource.length === 1 && id === "registry") return pluginTransport.list();
	if (id && operation === "bundle" && file.length) {
		const asset = await pluginTransport.asset(id, file);
		if (asset.ok) asset.headers.set("Content-Disposition", "inline");
		return asset;
	}
	return Response.json({ error: "插件资源不存在。" }, { status: 404 });
}

export async function POST(request: Request, context: Context) {
	const { resource } = await context.params;
	const [id, operation, output] = resource;
	if (resource.length === 1 && id === "registry") return pluginTransport.refresh(request);
	if (resource.length === 2 && id && operation === "call") return pluginTransport.call(id, request);
	if (resource.length === 3 && id && operation === "documents" && output === "markdown") return pluginTransport.convertDocument(id, request);
	return Response.json({ error: "插件动作不存在。" }, { status: 404 });
}

export async function PUT(request: Request, context: Context) {
	const { resource } = await context.params;
	if (resource.length === 1 && resource[0] && resource[0] !== "registry") return pluginTransport.setEnabled(resource[0], request);
	return Response.json({ error: "插件设置不存在。" }, { status: 404 });
}
