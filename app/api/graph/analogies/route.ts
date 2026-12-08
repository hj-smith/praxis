import { z } from "zod";
import {
	addAnalogyBridge,
	deleteAnalogyBridge,
	discoverCrossContinentAnalogies,
	graphOverview,
	graphRegionLocale,
	listTrashedAnalogies,
	nameGraphRegionsNow,
	restoreAnalogyBridge,
} from "@/src/server";

export const dynamic = "force-dynamic";

const addBridgeSchema = z.object({
	action: z.literal("add"),
	from: z.string().min(1),
	to: z.string().min(1),
	title: z.string().default(""),
	mapping: z.string().default(""),
	evidence: z.string().default(""),
	source: z.enum(["model", "audit", "reorganize", "user"]).optional(),
});

const postSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("discover"),
		locale: z.enum(["zh", "zh-CN", "en"]).optional(),
		save: z.boolean().optional(),
	}),
	z.object({
		action: z.literal("rename-regions"),
		locale: z.enum(["zh", "zh-CN", "en"]).optional(),
		force: z.boolean().optional(),
	}),
	addBridgeSchema,
	z.object({ action: z.literal("restore"), id: z.string() }),
]);

export async function GET(request: Request) {
	const params = new URL(request.url).searchParams;
	if (params.get("view") === "trash") return Response.json({ trash: listTrashedAnalogies() });
	const overview = graphOverview(graphRegionLocale(params.get("locale"), request.headers.get("accept-language")));
	return Response.json({
		analogies: overview.analogies ?? [],
		regions: overview.regions ?? null,
	});
}

export async function POST(request: Request) {
	try {
		const raw: unknown = await request.json();
		const parsed = postSchema.safeParse(raw);
		if (!parsed.success) {
			return Response.json({ error: "请求参数不完整或格式不对" }, { status: 400 });
		}
		const body = parsed.data;
		if (body.action === "restore") {
			const bridge = restoreAnalogyBridge(body.id);
			return bridge ? Response.json({ bridge }) : Response.json({ error: "回收站中没有这条类比桥" }, { status: 404 });
		}
		if (body.action === "rename-regions") {
			const regions = await nameGraphRegionsNow(
				AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
				graphRegionLocale(body.locale, request.headers.get("accept-language")) === "zh-CN",
				undefined,
				{ force: body.force === true },
			);
			return Response.json({ regions });
		}
		if (body.action === "discover") {
			const locale = graphRegionLocale(body.locale, request.headers.get("accept-language"));
			const result = await discoverCrossContinentAnalogies(
				AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
				{ zh: locale === "zh-CN", save: body.save ?? true },
			);
			const overview = graphOverview(locale);
			return Response.json({
				discovered: result.bridges,
				saved: result.saved,
				analogies: overview.analogies ?? [],
			});
		}
		const bridge = addAnalogyBridge(body);
		return Response.json({ bridge });
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 500 },
		);
	}
}

export async function DELETE(request: Request) {
	const id = new URL(request.url).searchParams.get("id")?.trim();
	if (!id) return Response.json({ error: "缺少类比桥 id" }, { status: 400 });
	const deleted = deleteAnalogyBridge(id);
	return Response.json({ deleted });
}
