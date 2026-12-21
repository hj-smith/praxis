import {
	effectiveGraphLanguage,
	graphTranslationStatus,
	scheduleGraphTranslation,
	translatePendingGraphNodes,
} from "@/src/server";
import type { ResolvedGraphLanguage } from "@/src/core";

export const dynamic = "force-dynamic";

function resolveTarget(request: Request, explicit?: unknown): ResolvedGraphLanguage {
	if (explicit === "zh-CN" || explicit === "en" || explicit === "source") return explicit;
	const params = new URL(request.url).searchParams;
	const locale = params.get("locale");
	return effectiveGraphLanguage(locale, request.headers.get("accept-language"));
}

export async function GET(request: Request) {
	try {
		const targetLang = resolveTarget(request);
		return Response.json(graphTranslationStatus(targetLang), {
			headers: { "Cache-Control": "no-store" },
		});
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 500 },
		);
	}
}

export async function POST(request: Request) {
	try {
		const body = await request.json().catch(() => ({})) as {
			locale?: unknown;
			targetLang?: unknown;
			wait?: unknown;
			force?: unknown;
		};
		const targetLang = resolveTarget(request, body?.targetLang ?? body?.locale);
		if (targetLang === "source") {
			return Response.json({
				triggered: false,
				...graphTranslationStatus(targetLang),
			});
		}
		if (body?.wait === true) {
			const result = await translatePendingGraphNodes(targetLang, { force: true });
			return Response.json({
				triggered: result.attempted > 0,
				result,
				...graphTranslationStatus(targetLang),
			});
		}
		const triggered = scheduleGraphTranslation(targetLang, { force: body?.force !== false });
		return Response.json({
			triggered,
			...graphTranslationStatus(targetLang),
		});
	} catch (error) {
		return Response.json(
			{ error: error instanceof Error ? error.message : String(error) },
			{ status: 500 },
		);
	}
}
