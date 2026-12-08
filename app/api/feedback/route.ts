import { z } from "zod";
import { IMAGE_LIMIT, TITLE_LIMIT, feedbackLink, validRepository } from "@/src/core";
import { feedbackCredentials, feedbackToken, localFeedbackWindow, publishFeedback, saveFeedbackCredentials } from "@/src/server";

export const dynamic = "force-dynamic";

const settingsInput = z.object({ repository: z.string().trim().refine(validRepository), token: z.string().trim().max(512).optional(), clearToken: z.boolean().optional() });
const feedbackInput = z.object({
	title: z.string().trim().min(1).max(TITLE_LIMIT).regex(/^[^\r\n]+$/), description: z.string().trim().min(1).max(16_000),
	details: z.object({
		version: z.string().max(128).optional(), platform: z.string().max(128).optional(), page: z.string().max(512).optional(),
		model: z.string().max(512).optional(), error: z.string().max(12_000).optional(), lesson: z.string().max(32_000).optional(),
	}),
	screenshot: z.string().max(Math.ceil(IMAGE_LIMIT / 3) * 4 + 32).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
});
function reply(body: object, status = 200) {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
	const { repository, token, canConfigure, allowed } = feedbackCredentials(request);
	return reply({ repository, canConfigure, hasSavedToken: Boolean(token), direct: allowed && Boolean(await feedbackToken(token)) });
}

export async function PATCH(request: Request) {
	if (!localFeedbackWindow(request)) return reply({ error: "请从电脑本机修改反馈设置。" }, 403);
	const input = settingsInput.safeParse(await request.json().catch(() => null));
	if (!input.success) return reply({ error: "仓库请填写「所有者/仓库名」。" }, 400);
	saveFeedbackCredentials(input.data);
	return GET(request);
}

export async function POST(request: Request) {
	const input = feedbackInput.safeParse(await request.json().catch(() => null));
	if (!input.success) return reply({ error: "请填写标题和说明。截图须为 PNG、JPEG 或 WebP，且不超过 2 MB。" }, 400);
	const feedback = input.data;
	try {
		const { repository, token: saved, allowed } = feedbackCredentials(request);
		const token = allowed ? await feedbackToken(saved) : undefined;
		if (!token) return reply(feedbackLink(repository, feedback));
		return reply(await publishFeedback(repository, token, feedback), 201);
	} catch (error) {
		return reply({ error: error instanceof Error && error.message.startsWith("GitHub ") ? error.message : "反馈服务暂时无法连接 GitHub，请稍后重试。" }, 502);
	}
}
