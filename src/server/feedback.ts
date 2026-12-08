import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { REPOSITORY, validRepository, LABEL, feedbackBody, type Feedback, type FeedbackResult } from "../core/feedback.ts";

import { BROWSER_PAIRING_COOKIE, browserOnlyMode, desktopAPIAuthorized, isPraxisRemote, requestPairedDevice, subscriptionRequestOrigin } from "./desktop-access.ts";
import { authStore } from "../store/auth.ts";

const runFile = promisify(execFile);
const BRANCH = "feedback-assets";

export async function feedbackToken(saved?: string): Promise<string | undefined> {
	if (process.env.GITHUB_TOKEN?.trim()) return process.env.GITHUB_TOKEN.trim();
	try {
		const { stdout } = await runFile(process.env.LH_FEEDBACK_GH_PATH || "gh", ["auth", "token", "--hostname", "github.com"], {
			windowsHide: true, timeout: 3000, maxBuffer: 4096,
		});
		if (stdout.trim()) return stdout.trim();
	} catch { /* GitHub CLI is optional. */ }
	return saved?.trim() || undefined;
}

class GitHubFeedbackError extends Error {
	constructor(action: string, status: number) { super(`GitHub ${action}失败（HTTP ${status}）。`); }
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
		if (existing.status !== 404) throw new GitHubFeedbackError(action, existing.status);
		const result = await create();
		if (result.ok || ([409, 422].includes(result.status) && (await github(path)).ok)) return;
		throw new GitHubFeedbackError(action, result.status);
	}
	await ensure(`/labels/${encodeURIComponent(LABEL)}`, () => github("/labels", "POST", { name: LABEL, color: "1d76db" }), "准备反馈标签");
	let imageUrl: string | undefined;
	if (feedback.screenshot) {
		const info = await github("");
		if (!info.ok) throw new GitHubFeedbackError("读取仓库", info.status);
		const repository = await info.json() as { default_branch: string; private: boolean; has_issues: boolean };
		if (!repository.has_issues) throw new GitHubFeedbackError("创建反馈（仓库未启用议题）", 410);
		await ensure(`/git/ref/heads/${BRANCH}`, async () => {
			const base = await github(`/git/ref/heads/${encodeURIComponent(repository.default_branch)}`);
			if (!base.ok) throw new GitHubFeedbackError("读取默认分支", base.status);
			const { object } = await base.json() as { object: { sha: string } };
			return github("/git/refs", "POST", { ref: `refs/heads/${BRANCH}`, sha: object.sha });
		}, "准备截图分支");
		const [metadata, content] = feedback.screenshot.split(",", 2) as [string, string];
		const path = `feedback/${randomUUID()}.${metadata.slice("data:image/".length, -";base64".length)}`;
		const upload = () => github(`/contents/${path}`, "PUT", { message: "添加用户反馈截图", content, branch: BRANCH });
		let response = await upload();
		for (let retry = 0; response.status === 409 && retry < 2; retry++) response = await upload();
		if (!response.ok) throw new GitHubFeedbackError("上传截图", response.status);
		const { commit } = await response.json() as { commit: { sha: string } };
		imageUrl = repository.private ? `https://github.com/${repo}/blob/${commit.sha}/${path}?raw=true` : `https://raw.githubusercontent.com/${repo}/${commit.sha}/${path}`;
	}
	const created = await github("/issues", "POST", { title: feedback.title, body: feedbackBody(feedback, imageUrl), labels: [LABEL] });
	if (!created.ok) throw new GitHubFeedbackError("新建反馈", created.status);
	const issue = await created.json() as { number: number; html_url: string };
	return { kind: "issue", number: issue.number, url: issue.html_url };
}

const TOKEN_KEY = "PRAXIS_FEEDBACK_TOKEN";
const REPO_KEY = "PRAXIS_FEEDBACK_REPOSITORY";

export function localFeedbackWindow(request: Request): boolean {
	if (isPraxisRemote(request.headers)) return false;
	if (!browserOnlyMode()) return desktopAPIAuthorized(request.headers);
	const origin = subscriptionRequestOrigin(request);
	const referer = request.headers.get("referer");
	// The public bridge rewrites Origin and strips Referer. Its traffic must
	// never inherit the computer user's GitHub login.
	return Boolean(origin && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname) && referer?.startsWith(`${origin}/`));
}

export function feedbackCredentials(request: Request) {
	const canConfigure = localFeedbackWindow(request);
	const allowed = canConfigure || Boolean(requestPairedDevice(request.headers, BROWSER_PAIRING_COOKIE));
	const vars = allowed ? authStore.authVars() : {};
	const repository = vars[REPO_KEY] || REPOSITORY;
	return { canConfigure, allowed, repository: validRepository(repository) ? repository : REPOSITORY, token: vars[TOKEN_KEY] };
}

export function saveFeedbackCredentials({ repository, token, clearToken }: { repository: string; token?: string; clearToken?: boolean }) {
	if (clearToken) authStore.deleteAuthVar(TOKEN_KEY);
	else if (token) authStore.setAuthVar(TOKEN_KEY, token);
	authStore.setAuthVar(REPO_KEY, repository);
}
