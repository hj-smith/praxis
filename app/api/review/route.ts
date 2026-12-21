import { openReview, preparedReview, reviewView } from "@/src/server";
import { z } from "zod";

/** GET /api/review — the spaced-review snapshot (due queue, session picks,
 *  per-proposition FSRS state), with current learner-profile parameters. */

export const dynamic = "force-dynamic";

const reviewStart = z.object({ groupKey: z.string().optional(), preparedId: z.string().optional(), locale: z.enum(["en", "zh-CN"]) });

export async function GET(request?: Request) {
	const localeParam = request ? new URL(request.url).searchParams.get("locale") : null;
	const acceptLanguage = request?.headers.get("Accept-Language") ?? null;
	const snapshot = reviewView(Date.now(), localeParam, acceptLanguage);
	const preparedLocale = localeParam === "en" || localeParam === "zh-CN"
		? localeParam
		: acceptLanguage === "en" || acceptLanguage === "zh-CN" ? acceptLanguage : undefined;
	return Response.json({ ...snapshot, prepared: preparedReview(snapshot, preparedLocale) });
}

export async function POST(request: Request) {
	const body = reviewStart.safeParse(await request.json().catch(() => null));
	if (!body.success) return Response.json({ error: "复习分组或语言无法识别" }, { status: 400 });
	const { groupKey, preparedId, locale } = body.data;
	const target = await openReview(groupKey, locale, preparedId);
	return target ? Response.json(target) : Response.json({ error: "这个分组暂无可复习的命题" }, { status: 404 });
}
