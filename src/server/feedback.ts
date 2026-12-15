import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { REPOSITORY, validRepository, LABEL, feedbackBody, feedbackTitle, type Feedback, type FeedbackResult, type FeedbackTokenSource } from "../core/feedback.ts";

import { browserOnlyMode, desktopAPIAuthorized, requestDeviceToken, subscriptionRequestOrigin } from "./desktop-access.ts";
import { verifyDeviceToken } from "./device-pairing.ts";
import { authStore } from "../store/auth.ts";

const runFile = promisify(execFile);
const BRANCH = "feedback-assets";

export async function feedbackToken(saved?: string): Promise<{ token?: string; source: FeedbackTokenSource; error?: string }> {
	if (saved?.trim()) return { token: saved.trim(), source: "saved" };
	if (process.env.GITHUB_TOKEN?.trim()) return { token: process.env.GITHUB_TOKEN.trim(), source: "env" };
	try {
		const { stdout } = await runFile(process.env.LH_FEEDBACK_GH_PATH || "gh", ["auth", "token", "--hostname", "github.com"], {
			windowsHide: true, timeout: 3000, maxBuffer: 4096,
		});
		if (stdout.trim()) return { token: stdout.trim(), source: "gh" };
		return { source: "none" };
	} catch (error) {
		const err = error as NodeJS.ErrnoException & { stderr?: string };
		if (err?.code === "ENOENT") return { source: "none" };
		const detail = err?.stderr?.trim() || (error instanceof Error ? error.message : String(error));
		return { source: "none", error: `GitHub CLI (gh) 读取令牌失败：${detail}` };
	}
}

async function githubErrorDetail(response: Response): Promise<string> {
	const raw = await response.text().catch(() => "");
	if (!raw.trim()) return "";
	try {
		const parsed = JSON.parse(raw) as { message?: string; errors?: Array<{ message?: string; field?: string; code?: string }> };
		const parts = [parsed.message];
		if (Array.isArray(parsed.errors)) {
			for (const item of parsed.errors) {
				const detail = item.message || [item.field, item.code].filter(Boolean).join(": ");
				if (detail) parts.push(detail);
			}
		}
		const joined = parts.filter(Boolean).join("；");
		if (joined) return joined;
	} catch { /* raw text below */ }
	return raw.trim();
}

class GitHubFeedbackError extends Error {
	uploadedImageUrl?: string;
	constructor(action: string, status: number, detail?: string, uploadedImageUrl?: string) {
		super(detail ? `GitHub ${action}失败（HTTP ${status}）：${detail}` : `GitHub ${action}失败（HTTP ${status}）。`);
		this.uploadedImageUrl = uploadedImageUrl;
	}
}

export async function publishFeedback(repo: string, token: string, feedback: Feedback): Promise<FeedbackResult> {
	function github(path: string, method = "GET", body?: object) {
		return fetch(`https://api.github.com/repos/${repo}${path}`, {
			method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000),
			headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
			body: body && JSON.stringify(body),
		});
	}
	async function ensure(path: string, create: () => Promise<Response>, action: string) {
		const existing = await github(path);
		if (existing.ok) return;
		if (existing.status !== 404) throw new GitHubFeedbackError(action, existing.status, await githubErrorDetail(existing));
		const result = await create();
		if (result.ok || ([409, 422].includes(result.status) && (await github(path)).ok)) return;
		throw new GitHubFeedbackError(action, result.status, await githubErrorDetail(result));
	}
	let labelReady = false;
	let labelWarning: string | undefined;
	try {
		await ensure(`/labels/${encodeURIComponent(LABEL)}`, () => github("/labels", "POST", { name: LABEL, color: "1d76db" }), "准备反馈标签");
		labelReady = true;
	} catch (error) {
		labelWarning = `标签「${LABEL}」准备失败，已不带标签直接提交：${error instanceof Error ? error.message : String(error)}`;
	}
	let imageUrl: string | undefined = feedback.imageUrl;
	if (!imageUrl && feedback.screenshot) {
		const info = await github("");
		if (!info.ok) throw new GitHubFeedbackError("读取仓库", info.status, await githubErrorDetail(info));
		const repository = await info.json() as { default_branch: string; private: boolean; has_issues: boolean };
		if (!repository.has_issues) throw new GitHubFeedbackError("创建反馈（仓库未启用议题）", 410);
		await ensure(`/git/ref/heads/${BRANCH}`, async () => {
			const base = await github(`/git/ref/heads/${encodeURIComponent(repository.default_branch)}`);
			if (!base.ok) throw new GitHubFeedbackError("读取默认分支", base.status, await githubErrorDetail(base));
			const { object } = await base.json() as { object: { sha: string } };
			return github("/git/refs", "POST", { ref: `refs/heads/${BRANCH}`, sha: object.sha });
		}, "准备截图分支");
		const [metadata, content] = feedback.screenshot.split(",", 2) as [string, string];
		const subtype = metadata.slice("data:image/".length, -";base64".length).toLowerCase();
		const ext = subtype === "jpeg" ? "jpg" : subtype === "svg+xml" ? "svg" : subtype.replace(/[^a-z0-9]/g, "") || "png";
		const path = `feedback/${randomUUID()}.${ext}`;
		const upload = () => github(`/contents/${path}`, "PUT", { message: "添加用户反馈截图", content, branch: BRANCH });
		let response = await upload();
		for (let retry = 0; response.status === 409 && retry < 2; retry++) response = await upload();
		if (!response.ok) throw new GitHubFeedbackError("上传截图", response.status, await githubErrorDetail(response));
		const { commit } = await response.json() as { commit: { sha: string } };
		imageUrl = repository.private ? `https://github.com/${repo}/blob/${commit.sha}/${path}?raw=true` : `https://raw.githubusercontent.com/${repo}/${commit.sha}/${path}`;
	}
	const created = await github("/issues", "POST", {
		title: feedbackTitle(feedback),
		body: feedbackBody(feedback, imageUrl),
		...(labelReady ? { labels: [LABEL] } : {}),
	});
	if (!created.ok) throw new GitHubFeedbackError("新建反馈", created.status, await githubErrorDetail(created), imageUrl);
	const issue = await created.json() as { number: number; html_url: string };
	return { kind: "issue", number: issue.number, url: issue.html_url, ...(labelWarning ? { warning: labelWarning } : {}) };
}

const TOKEN_KEY = "PRAXIS_FEEDBACK_TOKEN";
const REPO_KEY = "PRAXIS_FEEDBACK_REPOSITORY";

export function localFeedbackWindow(request: Request): boolean {
	if (!browserOnlyMode()) return desktopAPIAuthorized(request.headers);
	const origin = subscriptionRequestOrigin(request);
	const referer = request.headers.get("referer");
	// The public bridge rewrites Origin and strips Referer. Its traffic must
	// never inherit the computer user's GitHub login.
	return Boolean(origin && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname) && referer?.startsWith(`${origin}/`));
}

export function feedbackCredentials(request: Request) {
	const canConfigure = localFeedbackWindow(request);
	const device = requestDeviceToken(request.headers);
	const allowed = canConfigure || Boolean(device && verifyDeviceToken(device));
	const vars = allowed ? authStore.authVars() : {};
	const rawRepository = vars[REPO_KEY]?.trim();
	const repository = rawRepository || REPOSITORY;
	const repositoryError = rawRepository && !validRepository(rawRepository)
		? `已保存的反馈仓库「${rawRepository}」格式无效，请修改为「所有者/仓库名」。`
		: undefined;
	return { canConfigure, allowed, repository, repositoryError, token: vars[TOKEN_KEY] };
}

export function saveFeedbackCredentials({ repository, token, clearToken }: { repository?: string; token?: string; clearToken?: boolean }) {
	if (clearToken) {
		authStore.deleteAuthVar(TOKEN_KEY);
		return;
	}
	if (token) authStore.setAuthVar(TOKEN_KEY, token);
	if (repository !== undefined) authStore.setAuthVar(REPO_KEY, repository);
}
