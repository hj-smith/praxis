export const REPOSITORY = "hj-smith/praxis";
export const LABEL = "用户反馈";
export const TITLE_LIMIT = 240;
export const IMAGE_LIMIT = 2_000_000;

export type Details = { version?: string; platform?: string; page?: string; model?: string; error?: string; lesson?: string };
export type Feedback = { title: string; description: string; details: Details; screenshot?: string };
export type FeedbackResult = { kind: "issue"; number: number; url: string } | { kind: "browser"; url: string; pasteBody: boolean };

export function validRepository(value: string): boolean {
	return /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(value) && !/\/(?:\.|\.\.)$/.test(value);
}

function literal(text?: string): string | undefined {
	if (!text) return;
	const fence = "`".repeat(Math.max(2, ...(text.match(/`+/g) ?? []).map(part => part.length)) + 1);
	return `${fence}text\n${text}\n${fence}`;
}

export function feedbackBody(feedback: Feedback, imageUrl?: string): string {
	const { error, version, platform, page, model, lesson } = feedback.details;
	const sections = [
		["问题描述", feedback.description.trim()], ["出错原文", literal(error)],
		["版本与平台", [version, platform].filter(Boolean).join(" · ")], ["页面", page], ["模型", model],
		["截图", imageUrl ? `![反馈截图](${imageUrl})` : feedback.screenshot ? "（附有截图）" : undefined],
	];
	if (lesson) sections.push(["课堂原文", literal(lesson)]);
	return sections.map(([heading, text]) => `## ${heading}\n\n${text || "—"}`).join("\n\n");
}

export function feedbackLink(repository: string, feedback: Feedback): Extract<FeedbackResult, {kind: "browser"}> {
	const params = new URLSearchParams({ title: feedback.title.trim(), body: feedbackBody({ ...feedback, screenshot: undefined }) });
	const pasteBody = params.toString().length > 7500;
	if (pasteBody) params.set("body", "请粘贴从 Praxis 复制的完整反馈正文。");
	return { kind: "browser", url: `https://github.com/${repository}/issues/new?${params}`, pasteBody };
}
