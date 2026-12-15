import { z } from "zod";
import { feedbackLink, validRepository } from "@/src/core";
import { feedbackCredentials, feedbackToken, localFeedbackWindow, publishFeedback, saveFeedbackCredentials } from "@/src/server";

export const dynamic = "force-dynamic";

const clearTokenInput = z.object({ clearToken: z.literal(true) });
const settingsInput = z.object({
	repository: z.string({ message: "仓库名称必须是字符串。" }).trim().refine(validRepository, "仓库请填写「所有者/仓库名」。"),
	token: z.string({ message: "令牌必须是字符串。" }).trim().optional(),
	clearToken: z.literal(false).optional(),
});
const feedbackInput = z.object({
	title: z.string({ message: "标题必须是字符串。" }).optional().default(""),
	description: z.string({ message: "问题说明必须是字符串。" }).optional().default(""),
	details: z.object({
		version: z.string().optional(),
		platform: z.string().optional(),
		page: z.string().optional(),
		model: z.string().optional(),
		error: z.string().optional(),
		lesson: z.string().optional(),
	}).optional().default({}),
	screenshot: z.string().regex(/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i, "截图格式无效，须为 base64 编码的图片。").optional(),
	imageUrl: z.string().url("已上传截图链接无效。").optional(),
});

function reply(body: object, status = 200) {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function readJsonBody(request: Request): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
	try {
		return { ok: true, data: await request.json() };
	} catch (error) {
		return { ok: false, error: `请求体 JSON 解析失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

function formatZodIssues(error: z.ZodError): string {
	return error.issues.map(issue => {
		const path = issue.path.length ? `${issue.path.join(".")}: ` : "";
		return `${path}${issue.message}`;
	}).join("；");
}

export async function GET(request: Request) {
	const { repository, repositoryError, token, canConfigure, allowed } = feedbackCredentials(request);
	const resolved = allowed ? await feedbackToken(token) : { source: "none" as const };
	return reply({
		repository,
		...(repositoryError ? { repositoryError } : {}),
		canConfigure,
		hasSavedToken: Boolean(token?.trim()),
		tokenSource: resolved.source,
		...(resolved.error ? { tokenError: resolved.error } : {}),
		direct: allowed && Boolean(resolved.token),
	});
}

export async function PATCH(request: Request) {
	if (!localFeedbackWindow(request)) return reply({ error: "请从电脑本机修改反馈设置。" }, 403);
	const parsed = await readJsonBody(request);
	if (!parsed.ok) return reply({ error: parsed.error }, 400);
	const clearOnly = clearTokenInput.safeParse(parsed.data);
	if (clearOnly.success) {
		saveFeedbackCredentials({ clearToken: true });
		return GET(request);
	}
	const input = settingsInput.safeParse(parsed.data);
	if (!input.success) return reply({ error: formatZodIssues(input.error) }, 400);
	saveFeedbackCredentials(input.data);
	return GET(request);
}

export async function POST(request: Request) {
	const parsed = await readJsonBody(request);
	if (!parsed.ok) return reply({ error: parsed.error }, 400);
	const input = feedbackInput.safeParse(parsed.data);
	if (!input.success) return reply({ error: formatZodIssues(input.error) }, 400);
	const feedback = input.data;
	const hasContent = Boolean(
		feedback.title.trim()
		|| feedback.description.trim()
		|| feedback.screenshot
		|| feedback.imageUrl
		|| feedback.details.error?.trim()
		|| feedback.details.lesson?.trim(),
	);
	if (!hasContent) {
		return reply({ error: "请至少填写标题、问题说明，或附上截图、出错原文、课堂原文中的一项。" }, 400);
	}
	try {
		const { repository, repositoryError, token: saved, allowed } = feedbackCredentials(request);
		if (repositoryError) return reply({ error: repositoryError }, 400);
		const resolved = allowed ? await feedbackToken(saved) : { source: "none" as const };
		if (!resolved.token) return reply(feedbackLink(repository, feedback));
		return reply(await publishFeedback(repository, resolved.token, feedback), 201);
	} catch (error) {
		const uploadedImageUrl = error && typeof error === "object" && "uploadedImageUrl" in error
			? (error as { uploadedImageUrl?: string }).uploadedImageUrl
			: undefined;
		const message = error instanceof Error ? error.message : String(error);
		return reply({ error: message, ...(uploadedImageUrl ? { uploadedImageUrl } : {}) }, 502);
	}
}
