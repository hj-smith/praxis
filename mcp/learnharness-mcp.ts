import { languageTools } from "./language-tools.ts";
import { registerPlanTools } from "./plan-tools.ts";
/**
 * LearnHarness as a remote MCP server (Streamable HTTP, scoped Bearer tokens).
 *
 * An external agent (Grok Bot, reached through `tailscale funnel`) drives the
 * learning loop: list / start / continue sessions, send the learner's words and
 * get the tutor's complete reply, read the knowledge map and progress.
 * LearnHarness stays the tutor, the grader and the only data store: every tool
 * goes through the running app's own HTTP API, the same requests its UI makes.
 *
 * Run:  node node_modules/tsx/dist/cli.mjs mcp/learnharness-mcp.ts   (see mcp/README.md)
 * Env:  LH_MCP_PORT (3790)  LH_MCP_TOKEN_FILE (~/.learnharness-mcp/token)
 *       LH_URL (skip discovery)  LH_WAIT_MS (120000)  CHROME_PATH
 */
import { randomUUID } from "node:crypto";
import { registerCaptureTools } from "./capture-tools.ts";
import { registerLearningCardTools } from "./learning-card-tools.ts";
import { voiceRender } from "./voice-render.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ToolListNotifications } from "./tool-list-notifications.ts";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import puppeteer, { type Browser } from "puppeteer-core";
import { z } from "zod";
import { Auth, canCall, installToolPolicy, registryErrorResult, ReviewRegistryUnavailable, sendJson, type RequestContext } from "./auth";
import { startVoiceJobs } from "./voice-jobs.ts";
import { registerReviewTools } from "./review-tools.ts";
import { publicBaseUrl, VoiceError } from "./voice-capability.ts";
import { speechDependencies } from "./voice-speech.ts";
import { handleVoiceRequest } from "./voice-http.ts";
import { createT } from "@/lib/i18n/translate";
import { reviewSessionBody } from "@/components/review-session";
import type { ChatListItem, LhMessage, ReviewSnapshot } from "@/src/core";
import {
	activeProblem, answeredFeedback, answerFromReply, describeQuestion, isLearnerInput, lastLearnerInputEnd, pendingQuestion, renderBlocks,
	skipAnswer, textBlocks, type PhoneBlock, type ReplyParts,
} from "./session-text";

const PORT = Number(process.env.LH_MCP_PORT ?? 3790);
const WAIT_MS = Number(process.env.LH_WAIT_MS ?? 120_000);
const CHROME = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const t = createT("zh-CN");
const LANGUAGE_NAMES: Record<string, string> = { en: "英语", ja: "日语", ko: "韩语", fr: "法语", de: "德语", es: "西班牙语", "zh-CN": "中文" };

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface ChatRecord {
	id: string; title: string; kind?: string; language?: { target?: string; native?: string }; messages: LhMessage[];
	turnInFlight: boolean; turnError?: { message?: string } | string | null; createdAt?: string;
}

// ─── finding LearnHarness ────────────────────────────────────────────────────
//
// start-local.cmd serves on a fixed 127.0.0.1:3000. The desktop app picks a
// free port per launch and requires a per-launch header; it records both in
// its userData (desktop-server.json) for local clients like this one.

class LhDown extends Error { readonly code = "LH_OFFLINE"; }
interface Target { base: string; headers: Record<string, string>; via: string }
let cached: { target: Target; at: number } | undefined;

function desktopRuntimeFiles(): string[] {
	const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
	return ["Praxis", "Praxis-dev", "LearnHarness", "LearnHarness-dev"]
		.map((profile) => path.join(appData, profile, "desktop-server.json"));
}

async function candidates(): Promise<Target[]> {
	if (process.env.LH_URL) return [{ base: process.env.LH_URL.replace(/\/+$/, ""), headers: {}, via: "LH_URL" }];
	const found: Target[] = [{ base: "http://127.0.0.1:3000", headers: {}, via: "start-local.cmd" }];
	for (const file of desktopRuntimeFiles()) {
		try {
			const info = JSON.parse(await readFile(file, "utf8")) as { url?: string; secret?: string };
			if (info.url) found.push({ base: info.url.replace(/\/+$/, ""), headers: info.secret ? { "x-learnharness-desktop": info.secret } : {}, via: "桌面版" });
		} catch { /* not running as the desktop app */ }
	}
	return found;
}

async function reachable(target: Target): Promise<boolean> {
	try {
		const res = await fetch(`${target.base}/api/health`, { headers: target.headers, signal: AbortSignal.timeout(4000) });
		await res.body?.cancel();
		return res.ok;
	} catch {
		return false;
	}
}

async function learnHarness(): Promise<Target> {
	if (cached && Date.now() - cached.at < 30_000) return cached.target;
	const list = await candidates();
	for (const target of list) {
		if (await reachable(target)) {
			cached = { target, at: Date.now() };
			return target;
		}
	}
	cached = undefined;
	throw new LhDown(`LearnHarness 现在没有在运行（试过：${list.map((c) => `${c.via} ${c.base}`).join("；")}）。`
		+ "请在电脑上启动它：双击应用目录下的 start-local.cmd，或打开 LearnHarness 桌面版，然后再试一次。"
		+ " / LearnHarness is not running on the computer; ask the learner to start it, then retry.");
}

async function lh(pathname: string, init: RequestInit = {}, allowError = false): Promise<Response> {
	const target = await learnHarness();
	let res: Response;
	try {
		res = await fetch(target.base + pathname, { ...init, headers: { ...target.headers, ...(init.headers as Record<string, string> | undefined) } });
	} catch (error) {
		cached = undefined;
		if (allowError) throw error;
		throw new LhDown("LearnHarness 刚刚断开了连接（可能被关掉了）。请在电脑上重新启动后再试。");
	}
	if (!res.ok && !allowError) {
		const body = await res.text().catch(() => "HTTP error response body unavailable");
		let message = body; let cause = "upstream_error";
		try { const parsed = JSON.parse(body) as { error?: unknown; data?: { error?: string; code?: string } }; const detail = parsed.error ?? parsed.data?.error; if (typeof detail === "string") message = detail; cause = parsed.data?.code ?? (res.status === 409 ? "busy" : "upstream_error"); } catch { /* plain text */ }
		throw Object.assign(new Error(`LearnHarness 拒绝了这个请求（${res.status}）：${message.slice(0, 300)}`), { status: res.status, cause });
	}
	return res;
}
const getJson = async <T>(pathname: string) => (await lh(pathname, { cache: "no-store" })).json() as Promise<T>;
const postJson = async <T>(pathname: string, body: unknown) => (await lh(pathname, {
	method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
})).json() as Promise<T>;

const getChat = (id: string) => getJson<ChatRecord>(`/api/chats/${encodeURIComponent(id)}`);
const sendInput = (chatId: string, input: unknown) => postJson<{ ok: true }>("/api/chat", { chatId, input });

async function recentChats(): Promise<ChatListItem[]> {
	const { chats } = await getJson<{ chats: ChatListItem[] }>("/api/chats");
	return [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Wait for the running turn to settle, up to WAIT_MS. */
async function settle(chatId: string): Promise<{ record: ChatRecord; done: boolean }> {
	const deadline = Date.now() + WAIT_MS;
	await new Promise((r) => setTimeout(r, 800));
	for (;;) {
		const record = await getChat(chatId);
		if (!record.turnInFlight) return { record, done: true };
		if (Date.now() > deadline) return { record, done: false };
		await new Promise((r) => setTimeout(r, 1500));
	}
}

// ─── pictures (formulas, diagrams, illustrations) ───────────────────────────

let browser: Promise<Browser> | undefined;
function chrome(): Promise<Browser> {
	browser ??= puppeteer.launch({ executablePath: CHROME, headless: true });
	return browser;
}

async function svgToPng(svg: string): Promise<Buffer> {
	const page = await (await chrome()).newPage();
	try {
		await page.setViewport({ width: 900, height: 700, deviceScaleFactor: 2 });
		await page.setContent(`<!doctype html><html><body style="margin:0;padding:12px;background:#fff;display:inline-block">
			<style>svg{max-width:860px;height:auto}svg:not([width]){width:820px}</style>${svg}</body></html>`);
		return Buffer.from(await (await page.$("svg"))!.screenshot({ type: "png" }));
	} finally {
		await page.close();
	}
}

async function imageContent(url: string): Promise<Content | null> {
	if (url.startsWith("data:")) {
		const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
		if (!m) return null;
		return m[1] === "image/svg+xml"
			? { type: "image", data: (await svgToPng(Buffer.from(m[2]!, "base64").toString("utf8"))).toString("base64"), mimeType: "image/png" }
			: { type: "image", data: m[2]!, mimeType: m[1]! };
	}
	const res = url.startsWith("/") ? await lh(url).catch(() => null) : await fetch(url).catch(() => null);
	if (!res?.ok) return null;
	const mimeType = (res.headers.get("content-type") ?? "image/png").split(";")[0]!.trim();
	const bytes = Buffer.from(await res.arrayBuffer());
	if (mimeType === "image/svg+xml") return { type: "image", data: (await svgToPng(bytes.toString("utf8"))).toString("base64"), mimeType: "image/png" };
	return { type: "image", data: bytes.toString("base64"), mimeType };
}

async function toContent(blocks: PhoneBlock[]): Promise<Content[]> {
	const out: Content[] = [];
	let text: string[] = [];
	const flush = () => { if (text.join("").trim()) out.push({ type: "text", text: text.join("\n\n") }); text = []; };
	for (const block of blocks) {
		if (block.kind === "text") { text.push(block.text); continue; }
		if (block.kind === "speech") {
			text.push((block.listen ? "【听力材料】（电脑上是先听后看；这里只能给原文）\n" : "")
				+ block.lines.map((line) => `• ${line.text}${line.reading ? `　${line.reading}` : ""}${line.gloss ? `　（${line.gloss}）` : ""}`).join("\n"));
			continue;
		}
		const picture = block.kind === "svg"
			? await svgToPng(block.svg).then((png) => ({ type: "image" as const, data: png.toString("base64"), mimeType: "image/png" })).catch(() => null)
			: await imageContent(block.url).catch(() => null);
		if (!picture) { text.push(`（一张图没能取到${block.caption ? `：${block.caption}` : ""}，回电脑上可以看到）`); continue; }
		if (block.caption) text.push(`[图] ${block.caption}`);
		flush();
		out.push(picture);
	}
	flush();
	return out;
}

// ─── the session view ────────────────────────────────────────────────────────

const chemUrl = (smiles: string, label?: string) => `/api/chem?smiles=${encodeURIComponent(smiles)}${label ? `&label=${encodeURIComponent(label)}` : ""}`;
const kindLabel = (kind?: string, language?: unknown) => language ? "语言" : kind === "practice" ? "练习" : "讲课";
const sessionTitle = (title: string) => /^(间隔复习|Spaced review)/.test(title) ? "间隔复习" : title.replace(/^Practice:\s*/i, "");

/** The tutor's output since `from`, plus what the learner should do next. */
async function view(record: ChatRecord, from: number, done: boolean, before: string[] = [], render: "text" | "voice" = "text", pictures = true, through?: number): Promise<ToolPayload> {
	const messages = record.messages;
	const blocks = renderBlocks(through === undefined ? messages : messages.slice(0, through), from, chemUrl, (snapshotId) => `/api/chats/${record.id}/images/${snapshotId}`);
	const footer: string[] = [];
	if (!done) {
		footer.push("【状态】导师还在写，这不是完整回复。过十几秒调用 get_session（同一个 session_id）拿后续。");
	} else if (record.turnError) {
		const message = typeof record.turnError === "string" ? record.turnError : record.turnError.message ?? "";
		footer.push(`【状态】这一轮出错了${message ? `：${message}` : ""}。可以把学习者的话再发一次。`);
	} else {
		const question = pendingQuestion(messages);
		const problem = activeProblem(messages);
		if (question) footer.push(`【等学习者作答】\n${describeQuestion(question)}`);
		else if (problem) footer.push("【等学习者作答】这是一道练习题：把学习者的思路和答案用 send_message 交上来；卡住了可以说“给点提示”，放弃就 skip。");
		else if (record.kind === "practice") footer.push("【状态】这道题结束了。学习者想继续就 send_message(next=true)。");
		else footer.push("【状态】导师说完了，等学习者回应：把学习者的话用 send_message 交上来。");
	}
	const header = [`〔${kindLabel(record.kind, record.language)}：${sessionTitle(record.title)}　session_id=${record.id}〕`, ...before].join("\n\n");
	if (blocks.length === 0 && done) blocks.push({ kind: "text", text: "（这一轮导师没有新的文字内容）" });
	const allBlocks = [...textBlocks(header, chemUrl), ...blocks, ...textBlocks(footer.join("\n\n"), chemUrl)];
	const fullText = allBlocks.map(block => block.kind === "text" ? block.text : block.kind === "speech" ? block.lines.map(line => line.text).join(" ") : block.kind === "svg" ? "[diagram]" : `[image] ${block.caption ?? ""}`).join("\n\n");
	const spoken = voiceRender([...before, ...blocks.map(block => block.kind === "text" ? block.text : block.kind === "speech" ? block.lines.map(line => line.text).join(" ") : "[diagram]"), ...footer].join("\n\n"));
	const content: Content[] = render === "voice" ? [{ type: "text", text: spoken }] : pictures ? await toContent(allBlocks) : [{ type: "text", text: fullText }];
	const turn = sessionTurns.get(record.id);
	return { spoken, content, data: { session_id: record.id, turn_id: turn?.id ?? null,
		status: record.turnError || turn?.status === "error" ? "error" : !done ? "running" : "done", full_text: fullText, blocks: allBlocks } };
}

function statusOf(chat: ChatListItem): string {
	if (chat.pendingQuestion || chat.pendingProblem) return "等学习者作答";
	return "";
}

function chatLine(chat: ChatListItem, index: number): string {
	const when = new Date(chat.updatedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
	const status = statusOf(chat);
	return `${index + 1}. ${sessionTitle(chat.title)} — ${kindLabel(chat.kind, chat.language)} · ${when}${status ? ` · ${status}` : ""}　session_id=${chat.id}`;
}

interface ToolPayload { spoken?: string; content: Content[]; data: Record<string, unknown>; isError?: boolean; httpStatus?: number }
interface SessionTurn { id: string; status: "pending" | "running" | "error"; error?: string; errorStatus?: number; errorCause?: string; baseline: number; submission?: Promise<void> }
const sessionTurns = new Map<string, SessionTurn>();
function beginTurn(id: string, input: unknown, baseline = 0): SessionTurn {
	// Retain only recent relay metadata; the app remains the durable session store.
	if (sessionTurns.size >= 1000) sessionTurns.delete(sessionTurns.keys().next().value!);
	const turn: SessionTurn = { id: randomUUID(), status: "pending", baseline };
	sessionTurns.set(id, turn);
	turn.submission = sendInput(id, input).then(() => { turn.status = "running"; }, (error: Error & { status?: number; cause?: string }) => { turn.status = "error"; turn.error = error.message; turn.errorStatus = error.status; turn.errorCause = error.cause; });
	return turn;
}
function accepted(id: string, turn: SessionTurn): ToolPayload {
	return { content: [{ type: "text", text: "已接收，请用 get_session(wait=false) 查询导师回复。" }], data: { session_id: id, turn_id: turn.id, status: turn.status } };
}
async function startSession(body: { title: string; kind?: "practice"; graphContext?: unknown; language?: unknown }, onCreated?: (id: string) => Promise<void>, wait = true, render: "text" | "voice" = "text", identified?: (id: string) => void): Promise<ToolPayload> {
	const { id } = await postJson<{ id: string }>("/api/chats", body);
	identified?.(id);
	try { await onCreated?.(id); }
	catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new ReviewRegistryUnavailable(`Review chat was created but could not be recorded; the first teacher input was not sent. session_id=${id}: ${message}`, { cause: error });
	}
	const turn = beginTurn(id, { type: "text", text: body.title });
	if (!wait) return accepted(id, turn);
	await turn.submission;
	if (turn.status === "error") throw Object.assign(new Error(turn.error), { status: turn.errorStatus, cause: turn.errorCause });
	const { record, done } = await settle(id);
	return view(record, 0, done, [], render);
}

// ─── tools ───────────────────────────────────────────────────────────────────

const INSTRUCTIONS = [
 "Offline: each evening (while the computer is on) call export_offline_pack and cache it. If LearnHarness is unreachable, quiz only from that cached pack ? today's plan date, one question at a time, learner answers first, grade yourself against expected/rubric, never reveal them before the answer; no new questions, lessons or capture offline; stop using a pack after valid_until. Queue each answer with its own event_id and occurred_at, and call sync_events as soon as LearnHarness is reachable, before anything else.",
 "LearnHarness is the only source of truth for what the learner knows and what is due. Before talking about mastery or what to review, call learner_snapshot or get_review_queue; never keep or guess this yourself.",
 "Daily flow: get_daily_plan → work open items in order (review: get_review_queue + record_review, one question at a time, learner answers first; teach: get_learning_card or say it will be taught on the computer) → update_plan_item when done/skipped. Evening: get_daily_wrapup. Sunday: get_weekly_review. Offer run_nightly_plan only when asked to replan.",
 "Language practice: call get_language_drill, one question at a time, learner answers first; put pending audio later. Shadow review_hint is a suggested grade. Evening: get_comprehensible_story, share audio/text then ask two questions one at a time without answer points.",
 "New knowledge questions from the phone: at most 3 sentences, then capture. Structural misunderstanding: stop that topic and flag_for_teaching.",
	"LearnHarness is the learner's personal tutor app running on their computer. Its tutor teaches, asks questions, grades and schedules spaced review; you are the relay between the learner and that tutor.",
	"Typical flow: learning_overview (or list_sessions) → start_session or get_session to continue → send_message with the learner's words, repeatedly. Phone clients should use wait=false and poll get_session(wait=false). Read session_id, turn_id and pending/running/done/error status from structuredContent.data.",
	"Rules: show the tutor's content to the learner in full for text rendering. For render=voice, read structuredContent.spoken aloud; full content remains in structuredContent.data. Pass the learner's own words to send_message unchanged; never answer for them, never grade, hint or correct them yourself — the LearnHarness tutor does that. If they say they don't know, use dont_know=true; to skip a question, skip=true.",
	"When a result ends with 【等学习者作答】 it shows exactly how to answer (an option number, a value with unit, etc.). If a result says the tutor is still writing, call get_session for the rest.",
	"Content is mostly Chinese; reply to the learner in their language.",
	"For spoken questions: call prepare_audio_upload and give record_url. The same link accepts multiple recordings for that question, with a separate transcription for each upload. Say 收到后通常约 20 秒出结果，录音越长出结果越久. Chat voice notes are not audio files. Poll get_spoken_result every 5 seconds for up to 90 seconds, then read spoken_summary and data.next aloud. If still processing, report that and resume polling later. Always offer both the recording link and direct speech or typing via send_message; both are equally valid. Agents with actual audio can use submit_spoken_answer.",
].join("\n");

const run = <A>(fn: (args: A) => Promise<Content[] | ToolPayload>) => async (args: A) => {
	try {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let output: Content[] | ToolPayload;
		try {
			const fast = args && typeof args === "object" && "wait" in args && args.wait === false && "render" in args;
			output = fast ? await Promise.race([fn(args), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("Session request timed out; retry start_session with the same event_id, or poll get_session."), { status: 504, cause: "timeout" })), 2750); })]) : await fn(args);
		} finally { clearTimeout(timer); }
		const content = Array.isArray(output) ? output : output.content;
		const text = content.filter(item => item.type === "text").map(item => item.text).join("\n\n");
		return { content, ...(!Array.isArray(output) && output.isError ? { isError: true, _meta: { status: output.httpStatus ?? 500 } } : {}), structuredContent: { spoken: !Array.isArray(output) && output.spoken ? output.spoken : voiceRender(text), data: Array.isArray(output) ? { full_text: text } : output.data } };
	} catch (error) {
		if (error instanceof ReviewRegistryUnavailable) return registryErrorResult(error);
		const details = error as { status?: number; cause?: string } | null;
		const status = error instanceof VoiceError ? error.httpStatus : details?.status ?? 500;
		const message = error instanceof Error ? error.message : String(error);
		return { content: [{ type: "text" as const, text: message }], structuredContent: { spoken: voiceRender(message), data: { status: status === 409 ? "busy" : "error", http_status: status, cause: error instanceof VoiceError ? error.code : details?.cause ?? "request_failed" } }, _meta: { status }, isError: true };
	}
};

function buildServer(context: RequestContext, requestHost?: string): McpServer {
	const server = new McpServer({ name: "learnharness", version: "1.0.0" }, { instructions: INSTRUCTIONS });
	installToolPolicy(server, context, auth);
	const request = (pathname: string, init?: RequestInit) => lh(pathname, init, true);
	registerReviewTools(server, request);
	registerCaptureTools(server, { request: (pathname, init) => lh(pathname, init, true), owner: () => context.identity!.key });
	registerLearningCardTools(server, { request, scope: () => context.identity?.scope ?? "read" });
	registerPlanTools(server, { request });
 language.register(server, publicBaseUrl(requestHost));

	const jsonContent = (value: unknown): Content[] => [{ type: "text", text: JSON.stringify(value) }];
	server.registerTool("prepare_audio_upload", {
		title: "Prepare a mobile spoken answer",
		description: "Review scope. Create a reusable recording link for one question. The page supports resumable chunks and each completed upload queues its own analysis and transcription. Give record_url to the learner and explain that results usually take about 20 seconds after upload and longer recordings take longer. Poll get_spoken_result every 5 s up to 90 s, then speak spoken_summary. Never put Bearer credentials in a URL.",
		inputSchema: { session_id: z.string(), prompt_text: z.string().optional(), expected_text: z.string().optional(), lang: z.string().max(32).default("en") },
	}, run(async args => jsonContent(await voiceJobs.prepare(args, publicBaseUrl(requestHost)))));
	server.registerTool("submit_spoken_answer", {
		title: "Submit an agent-supplied spoken answer",
		description: "Review scope. Supply exactly one of audio_ref (an existing voice job ID) or audio_base64 (base64 without a data URL prefix). Each audio_base64 submission queues a separate recording. Phone page uploads queue automatically. client_transcript is reference only; service recognition supplies the graded transcript. wait defaults false; true waits up to 90 s. Prefer the reusable recording link when chat voice notes have no audio file.",
		inputSchema: { session_id: z.string(), audio_ref: z.string().optional(), audio_base64: z.string().optional(), expected_text: z.string().optional(), stated_confidence: z.number().min(0).max(100).optional(), client_transcript: z.string().optional(), wait: z.boolean().default(false) },
	}, run(async args => jsonContent(await voiceJobs.submit(args, publicBaseUrl(requestHost)))));
	server.registerTool("get_spoken_result", {
		title: "Get spoken answer status and result",
		description: "Review scope. Poll a voice job every 5 s for up to 90 s. Status: waiting_for_audio, queued, running, done, error, expired. When done, speak spoken_summary (teacher score first, one tip); acoustic scores are uncalibrated hints. eta_s is an estimate, not a deadline.",
		inputSchema: { job_id: z.string() }, annotations: { readOnlyHint: true },
	}, run(async ({ job_id }) => {
        const status = voiceJobs.status(job_id);
        const job = voiceJobs.get(job_id);
        if (job.status !== "done" || job.practice) return jsonContent(status);
        const record = await getChat(job.session_id);
        const next = await view(record, job.from ?? 0, !record.turnInFlight);
        const summary = `${job.result!.spoken_summary} 老师接着说：${next.spoken ?? next.content.filter(b => b.type === "text").map(b => b.text).join("\n")}`;
        return { content: [{ type: "text" as const, text: JSON.stringify({ ...status, spoken_summary: summary, next: next.data }) }], spoken: summary, data: { ...status, next: next.data } };
    }));

	server.registerTool("learning_overview", {
		title: "Today's learning overview",
		description: "Start here. Shows what is due for spaced review today, the review groups you can start, and the most recent sessions (and which one is waiting for the learner's answer). Use when the learner asks what to study, or before choosing a session.",
		inputSchema: {},
		annotations: { readOnlyHint: true },
	}, run(async () => {
		const [review, chats] = await Promise.all([getJson<ReviewSnapshot>("/api/review"), recentChats()]);
		const lines = [`今天：到期复习 ${review.dueReviews.length} 个，新知识点 ${review.dueNew.length} 个；今天已复习 ${review.stats.reviewedToday} 个。`];
		if (review.groups.length > 0) {
			lines.push("", "可以开始的复习分组（start_session mode=review, review_group=编号）：",
				...review.groups.map((g, i) => `${i + 1}. ${g.language ? `语言（${g.language.target}）` : "知识"}：${g.due} 个到期`));
		}
		lines.push("", "最近的会话：", ...(chats.length ? chats.slice(0, 6).map(chatLine) : ["（还没有）"]));
		return [{ type: "text", text: lines.join("\n") }];
	}));

	server.registerTool("list_sessions", {
		title: "List learning sessions",
		description: "List recent LearnHarness sessions (lessons, practice, language, spaced review), newest first, with their session_id and whether one is waiting for the learner's answer. Use to let the learner pick a session to continue with get_session.",
		inputSchema: {
			limit: z.number().int().positive().optional().describe("How many to list (default 10)."),
			offset: z.number().int().nonnegative().default(0).describe("Number of matching sessions to skip."),
			kind: z.enum(["all", "lesson", "practice", "language"]).optional().describe("Filter by kind (default all)."),
			search: z.string().optional().describe("Only sessions whose title contains this text."),
		},
		annotations: { readOnlyHint: true },
	}, run(async ({ limit = 10, offset, kind, search }) => {
		let chats = await recentChats();
		if (kind && kind !== "all") {
			chats = chats.filter((c) => kind === "language" ? Boolean(c.language) : kind === "practice" ? c.kind === "practice" && !c.language : c.kind !== "practice" && !c.language);
		}
		if (search?.trim()) chats = chats.filter((c) => c.title.toLowerCase().includes(search.trim().toLowerCase()));
		const page = chats.slice(offset, offset + limit);
		const nextOffset = offset + page.length < chats.length ? offset + page.length : null;
		return { content: [{ type: "text", text: (page.length ? page.map((chat, index) => chatLine(chat, offset + index)).join("\n") : "没有符合条件的会话。")
			+ (nextOffset === null ? "" : `\n下一页 offset=${nextOffset}`) }], data: { total: chats.length, next_offset: nextOffset } };
	}));

	server.registerTool("start_session", {
		title: "Start a new learning session",
		description: "Phone clients can send an event_id and reuse it with the same lesson content after an unconfirmed response. Without it every request starts a new session. Start a new session and return the tutor's complete first reply (it may take up to a couple of minutes). Phone clients should use wait=false and poll get_session(wait=false); render=voice returns a short spoken summary. "
			+ "mode=lesson: the tutor first checks what the learner knows, then teaches `topic` step by step. "
			+ "mode=practice: practice problems on `topic`. "
			+ "mode=language: learn a foreign language (target_language, e.g. en/ja/ko/fr/de/es); `topic` is the situation or goal to practise. "
			+ "mode=review: spaced review of what is due (no topic; pick review_group from learning_overview).",
		inputSchema: {
			wait: z.boolean().default(true).describe("Phone clients: use false for an immediate status and poll get_session. True preserves the long wait."),
			render: z.enum(["text", "voice"]).default("text"),
			event_id: z.string().min(1).max(256).optional().describe("Client request id: retries with the same lesson content recover the original session (7 days)."),
			mode: z.enum(["lesson", "practice", "language", "review"]),
			topic: z.string().optional().describe("Lesson/practice topic, or the language situation, in the learner's own words. Required for lesson and practice."),
			target_language: z.string().optional().describe("mode=language: language code to learn (default en)."),
			native_language: z.string().optional().describe("mode=language: the learner's language for explanations (default zh-CN)."),
			review_group: z.number().int().min(1).optional().describe("mode=review: which group from learning_overview (default 1)."),
		},
	}, run(async args => {
		const { mode, topic, target_language, native_language, review_group, wait, render } = args;
		const work = async (identified?: (id: string) => void): Promise<Content[] | ToolPayload> => {
		if (mode === "review") {
			const review = await getJson<ReviewSnapshot>("/api/review");
			const chosen = review.groups[(review_group ?? 1) - 1];
			if (!chosen) return [{ type: "text", text: "现在没有到期的复习。可以开一节新课（mode=lesson）或做练习（mode=practice）。" }];
			return startSession(reviewSessionBody(chosen, t, "zh-CN"), context.identity?.scope === "review" ? (id) => auth.reviewSessions.add(id) : undefined, wait, render, identified);
		}
		if (mode === "language") {
			const target = (target_language ?? "en").trim();
			return startSession({ title: topic?.trim() || `我想学${LANGUAGE_NAMES[target] ?? target}`, language: { target, native: native_language?.trim() || "zh-CN" } }, (id) => auth.reviewSessions.add(id), wait, render, identified);
		}
		if (!topic?.trim()) return [{ type: "text", text: `Ask the learner what topic they want for this ${mode} first, then call start_session again with topic.` }];
		return startSession({ title: topic.trim(), ...(mode === "practice" ? { kind: "practice" as const } : {}) }, undefined, wait, render, identified);
		};
		return auth.startRequests.execute(context.identity!.key, args, work, async id => {
			if (context.identity?.scope === "review" && !await auth.reviewSessions.has(id)) throw new ReviewRegistryUnavailable("Created review is not registered; retry after registry recovery.");
			const turn = sessionTurns.get(id);
			if (turn?.status === "pending") return accepted(id, turn);
			const record = await getChat(id);
			return view(record, 0, !record.turnInFlight, [], render, wait);
		});
	}));

	server.registerTool("send_message", {
		title: "Send the learner's message or answer",
		description: "Send what the learner said to a session and return the tutor's complete reply (it may take up to a couple of minutes). Phone clients should use wait=false and poll get_session(wait=false); render=voice returns a short spoken summary. "
			+ "If the tutor is waiting for an answer, `message` is graded exactly like on the desktop: follow the 【等学习者作答】 instructions of the last result "
			+ "(e.g. an option number \"2\", several \"1,3\", a value with unit \"3.5 MPa\", an order \"3,1,2\", pairs \"1-B, 2-A\", blanks \"a；b\", or free text). "
			+ "Otherwise `message` is a normal chat message to the tutor (a question, an explanation, \"give me a hint\"). "
			+ "Use dont_know / skip / next instead of a message when the learner says so. For spoken questions use prepare_audio_upload and get_spoken_result; direct speech or typing via send_message is equally valid.",
		inputSchema: {
			wait: z.boolean().default(true).describe("Phone clients: use false for an immediate status and poll get_session. True preserves the long wait."),
			render: z.enum(["text", "voice"]).default("text"),
			session_id: z.string().describe("The session_id from a previous result or list_sessions."),
			message: z.string().optional().describe("The learner's words, unchanged."),
			thinking: z.string().optional().describe("The learner's reasoning, if they gave it separately from the answer."),
			confidence: z.number().min(0).max(100).optional().describe("Only if the learner stated how sure they are, as 0–100 (\"70% sure\" = 70)."),
			dont_know: z.boolean().optional().describe("The learner says they don't know."),
			skip: z.boolean().optional().describe("The learner wants to skip the current question or practice problem."),
			next: z.boolean().optional().describe("Practice: the problem is finished and the learner wants the next one."),
			image_base64: z.string().optional().describe("Sketch questions only: the learner's drawing as base64 (no data: prefix)."),
			image_mime_type: z.enum(["image/png", "image/jpeg"]).optional().describe("MIME type of image_base64 (default image/jpeg)."),
		},
	}, run(async (args) => {
		const chatId = args.session_id;
		const record = await getChat(chatId);
		if (sessionTurns.get(chatId)?.status === "pending" || record.turnInFlight) throw Object.assign(new Error("Teacher is busy; this message was not submitted. Resend after the current turn finishes."), { status: 409, cause: "busy" });
		const before: string[] = [];
		let input: unknown;
		const question = pendingQuestion(record.messages);
		const problem = question ? null : activeProblem(record.messages);
		if (question) {
			if (args.skip) {
				input = { type: "dismiss", toolCallId: question.toolCallId, answer: skipAnswer(question) };
				before.push("已跳过这道题。");
			} else {
				const parts: ReplyParts = { text: args.message, thinking: args.thinking, confidence: args.confidence, dontKnow: args.dont_know };
				if (args.image_base64) parts.photo = { mimeType: args.image_mime_type ?? "image/jpeg", data: args.image_base64.replace(/^data:[^,]+,/, "") };
				const built = answerFromReply(question, parts);
				if ("error" in built) return [{ type: "text", text: `没有提交：${built.error}\n\n${describeQuestion(question)}` }];
				input = { type: "answer", toolCallId: question.toolCallId, answer: built.answer };
				before.push(answeredFeedback(question, built.answer));
			}
		} else if (problem) {
			if (args.skip) input = { type: "dismiss-problem", problemCallId: problem.toolCallId };
			else if (args.message?.trim()) input = { type: "thinking", problemCallId: problem.toolCallId, text: args.message };
			else return [{ type: "text", text: "这是一道练习题，请把学习者的思路和答案写在 message 里。" }];
		} else if (args.next) {
			input = { type: "next" };
		} else if (args.message?.trim()) {
			input = { type: "text", text: args.message };
		} else {
			return [{ type: "text", text: "没有可发送的内容：请把学习者的话放在 message 里。" }];
		}
		const from = record.messages.length;
		const turn = beginTurn(chatId, input, record.messages.length);
		if (!args.wait) return accepted(chatId, turn);
		await turn.submission;
		if (turn.status === "error") throw Object.assign(new Error(turn.error), { status: turn.errorStatus, cause: turn.errorCause });
		const { record: after, done } = await settle(chatId);
		return view(after, from, done, before, args.render);
	}));

	server.registerTool("get_session", {
		title: "Open or continue a session",
		description: "Show a session's current state: the tutor's latest reply and the question waiting for the learner, if any. Use to continue an earlier session, or after a result said the tutor was still writing (wait=true waits for the reply to finish; phone clients should use wait=false). history=N also includes the last N learner turns before that.",
		inputSchema: {
			wait: z.boolean().default(true).describe("Phone clients: use false for an immediate status and poll get_session. True preserves the long wait."),
			render: z.enum(["text", "voice"]).default("text"),
			session_id: z.string().describe("The session_id to open."),
			history: z.number().int().nonnegative().default(0).describe("Also show this many earlier learner/tutor exchanges (default 0)."),
			history_offset: z.number().int().nonnegative().default(0).describe("Number of earlier exchanges to skip, newest first."),
		},
		annotations: { readOnlyHint: true },
	}, run(async ({ session_id, history, history_offset, wait, render }) => {
		const turn = sessionTurns.get(session_id);
		if (!wait && turn?.status === "pending") return accepted(session_id, turn);
		if (wait && turn?.status === "pending") await turn.submission;
		const { record, done } = wait ? await settle(session_id) : await getChat(session_id).then(record => ({ record, done: !record.turnInFlight }));
		if (turn?.status === "error" && record.messages.length > turn.baseline) sessionTurns.delete(session_id);
		else if (turn?.status === "error") return { content: [{ type: "text", text: turn.error! }], isError: true, httpStatus: turn.errorStatus, data: { session_id, status: turn.errorStatus === 409 ? "busy" : "error", http_status: turn.errorStatus ?? 500, cause: turn.errorCause } };
		const latest = lastLearnerInputEnd(record.messages);
		const earlier: number[] = [];
		for (let i = latest - 2; i >= 0; i--) if (isLearnerInput(record.messages[i]!)) earlier.push(i);
		const page = earlier.slice(history_offset, history_offset + history);
		const through = history_offset && history ? earlier[history_offset - 1] ?? 0 : undefined;
		const result = await view(record, page.at(-1) ?? (through ?? latest), done, [], render, wait, through);
		const nextOffset = history && history_offset + page.length < earlier.length ? history_offset + page.length : null;
		result.data = { ...result.data, history_total: earlier.length, next_history_offset: nextOffset };
		if (nextOffset !== null) result.content.push({ type: "text", text: `更早一页 history_offset=${nextOffset}` });
		return result;
	}));

	server.registerTool("knowledge_map", {
		title: "Knowledge map",
		description: "The learner's knowledge map: the propositions (facts and principles) they have learned, grouped by topic, with each one's review state (new / learning / review), next due date and lapses, plus the reasoning chains between them. Use search to look up one subject.",
		inputSchema: {
			search: z.string().optional().describe("Only propositions whose name or statement contains this text."),
			limit: z.number().int().positive().optional().describe("Maximum propositions to list (default 40)."),
			offset: z.number().int().nonnegative().default(0).describe("Number of matching propositions to skip."),
		},
		annotations: { readOnlyHint: true },
	}, run(async ({ search, limit = 40, offset }) => {
		interface Prop { id: string; name: string; statement: string }
		interface Graph { propositions: Prop[]; chains: { premises: string[]; conclusion: string }[]; clusters: { id: string; label: string; members: string[] }[]; epistemic: Record<string, { status?: string }> }
		interface Scheduled { id: string; state: string; due: string; reps: number; lapses: number }
		const [graph, review] = await Promise.all([getJson<Graph>("/api/graph"), getJson<ReviewSnapshot & { scheduled: Scheduled[] }>("/api/review")]);
		const schedule = new Map((review.scheduled ?? []).map((s) => [s.id, s]));
		const query = search?.trim().toLowerCase();
		const props = graph.propositions.filter((p) => !query || `${p.name} ${p.statement}`.toLowerCase().includes(query));
		const topicOf = new Map<string, string>();
		for (const cluster of graph.clusters ?? []) for (const member of cluster.members) if (!topicOf.has(member)) topicOf.set(member, sessionTitle(cluster.label));
		const byTopic = new Map<string, Prop[]>();
		for (const p of props.slice(offset, offset + limit)) {
			const topic = topicOf.get(p.id) ?? "其他";
			byTopic.set(topic, [...(byTopic.get(topic) ?? []), p]);
		}
		const day = (iso: string) => new Date(iso).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
		const stateName: Record<string, string> = { new: "新", learning: "学习中", review: "复习中", relearning: "重学中" };
		const lines = [`知识图谱：${graph.propositions.length} 条命题、${graph.chains.length} 条推理链${query ? `；匹配“${search}”的 ${props.length} 条` : ""}。`];
		for (const [topic, list] of byTopic) {
			lines.push("", `【${topic}】`);
			for (const p of list) {
				const s = schedule.get(p.id);
				const status = s ? `${stateName[s.state] ?? s.state}，${day(s.due)} 到期，复习 ${s.reps} 次${s.lapses ? `，忘记 ${s.lapses} 次` : ""}` : "未排复习";
				lines.push(`• ${p.name}：${p.statement}（${status}）`);
			}
		}
		const nextOffset = offset + limit < props.length ? offset + limit : null;
		if (nextOffset !== null) lines.push("", `下一页 offset=${nextOffset}`);
		return { content: [{ type: "text", text: lines.join("\n") }], data: { total: props.length, next_offset: nextOffset } };
	}));

	server.registerTool("learning_progress", {
		title: "Learning progress",
		description: "How the learner is doing: review statistics (due, reviewed today, totals, on-time rate), weekly correctness, common errors and confusions, confidence calibration, goals and languages being learned.",
		inputSchema: {},
		annotations: { readOnlyHint: true },
	}, run(async () => {
		interface Rate { attempts: number; independentCorrect: number; rate: number | null }
		interface Profile { automatic?: {
			weeklyCorrectness?: (Rate & { from: string; to: string })[];
			commonErrors?: unknown[]; confusionPairs?: unknown[];
			calibration?: { attempts?: number; meanConfidence?: number; accuracy?: number; overconfidentErrors?: number; underconfidentCorrect?: number };
			goals?: (Rate & { title: string; propositions: number; reviewed: number })[];
			languages?: (Rate & { target: string; propositions: number; reviewed: number })[];
		} }
		const [review, profile] = await Promise.all([getJson<ReviewSnapshot>("/api/review"), getJson<Profile>("/api/profile")]);
		const s = review.stats;
		const auto = profile.automatic ?? {};
		const pct = (r: Rate) => r.rate === null ? "—" : `${Math.round(r.rate * 100)}%（${r.independentCorrect}/${r.attempts}）`;
		const lines = [
			`复习：今天到期 ${review.dueReviews.length} 个、新知识点 ${review.dueNew.length} 个；今天已复习 ${s.reviewedToday} 个、新学 ${s.newStartedToday} 个；累计复习 ${s.totalReviews} 次；按时完成 ${s.onTimeReviews}/${s.scheduledReviews}；已排进复习的知识点 ${s.scheduled} 个。`,
		];
		const weeks = (auto.weeklyCorrectness ?? []).filter((w) => w.attempts > 0);
		if (weeks.length) lines.push("", "每周独立答对率：", ...weeks.map((w) => `• ${new Date(w.from).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })} 起一周：${pct(w)}`));
		const c = auto.calibration;
		if (c?.attempts) lines.push("", `自信度校准：${c.attempts} 次作答，平均自评把握 ${Math.round(c.meanConfidence ?? 0)}%，实际答对 ${Math.round((c.accuracy ?? 0) * 100)}%；过度自信答错 ${c.overconfidentErrors ?? 0} 次，没把握却答对 ${c.underconfidentCorrect ?? 0} 次。`);
		if (auto.goals?.length) lines.push("", "各主题：", ...auto.goals.map((g) => `• ${sessionTitle(g.title)}：${g.propositions} 条命题、已复习 ${g.reviewed} 条，独立答对率 ${pct(g)}`));
		if (auto.languages?.length) lines.push("", "在学的语言：", ...auto.languages.map((l) => `• ${LANGUAGE_NAMES[l.target] ?? l.target}：已练 ${l.attempts} 次，独立答对率 ${pct(l)}`));
		if (auto.commonErrors?.length) lines.push("", `常见错误：${JSON.stringify(auto.commonErrors)}`);
		if (auto.confusionPairs?.length) lines.push("", `容易混淆：${JSON.stringify(auto.confusionPairs)}`);
		return [{ type: "text", text: lines.join("\n") }];
	}));

	return server;
}

// ─── HTTP + Bearer ───────────────────────────────────────────────────────────

async function readBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
	catch (error) { throw Object.assign(error as SyntaxError, { status: 400, rpcCode: -32700 }); }
}

const auth = new Auth();
const voiceJobs = startVoiceJobs(process.env.LH_VOICE_DATA_DIR ?? path.join(os.homedir(), ".learnharness-mcp", "voice"), speechDependencies({
	getChat: async id => (await lh(`/api/chats/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) })).json(),
	request: (pathname, init = {}) => lh(pathname, { ...init, signal: init.signal ?? AbortSignal.timeout(10_000) }),
}), undefined, { practiceDir: path.join(process.env.LH_DATA_DIR ?? path.resolve("data"), "language", "voice") });
const language = languageTools(lh, process.env.LH_VOICE_DATA_DIR ?? path.join(os.homedir(), ".learnharness-mcp", "voice"), process.env.LH_DATA_DIR ?? path.resolve("data"), voiceJobs);
const toolListNotifications = new ToolListNotifications();
const http = createServer(async (req, res) => {
	let location = "request URL";
	try {
		const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
		location = "authorizeHttp";
		const context = await auth.authorizeHttp(req, res, pathname, token => voiceJobs.verifyCapability(token) || language.verify(token));
		if (!context) return;
		location = "voice route";
		if (await language.handle(req, res, pathname)) return;
		if (await handleVoiceRequest(req, res, pathname, voiceJobs, scope => !!context.identity && canCall(context.identity.scope, "prepare_audio_upload") && scope === "review")) return;
		if (pathname !== "/mcp") return sendJson(res, 404, { error: "not found; the MCP endpoint is /mcp" });
		res.setHeader("Cache-Control", "no-store");
		if (req.method === "GET" && req.headers.accept?.includes("text/event-stream") && context.identity) {
			location = "tools/list subscription";
			const discovery = buildServer(context, req.headers.host);
			const names = [...context.registered!].filter(name => canCall(context.identity!.scope, name));
			await discovery.close();
			toolListNotifications.subscribe(context.identity.key, names, res);
			return;
		}
		if (req.method !== "POST") {
			return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { Allow: "POST, GET" });
		}
		location = "readBody";
		const body = await readBody(req);
		location = "MCP dispatch";
		const server = buildServer(context, req.headers.host);
		if (context.identity) toolListNotifications.observe(context.identity.key, [...context.registered!].filter(name => canCall(context.identity!.scope, name)));
		res.on("close", () => { void server.close(); });
		location = "authorizeTool";
		if (!await auth.authorizeTool(body, context, res, context.registered!)) return;
		location = "MCP transport";
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => { void transport.close(); });
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
	} catch (error) {
		console.error(`MCP ${location}`, error instanceof Error ? error.constructor.name : typeof error);
		if (res.headersSent || res.destroyed) return;
		const details = error as { status?: number; rpcCode?: number } | null;
		const status = error instanceof VoiceError ? error.httpStatus : details?.status ?? (location === "request URL" ? 400 : 500);
		const message = error instanceof Error ? error.message : String(error);
		if (location === "authorizeTool" && error instanceof ReviewRegistryUnavailable) sendJson(res, status, { error: message });
		else sendJson(res, status, { jsonrpc: "2.0", error: { code: details?.rpcCode ?? -32000, message }, id: null });
	}
});
http.requestTimeout = 0; // tool calls wait for the tutor (up to LH_WAIT_MS)
http.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EADDRINUSE") {
		console.log(`port ${PORT} is already in use (another LearnHarness MCP is running); exiting`);
		process.exit(75);
	}
	throw error;
});
http.listen(PORT, "127.0.0.1", () => {
	console.log(`LearnHarness MCP on http://127.0.0.1:${PORT}/mcp`);
	try { console.log(`Voice recording origin: ${publicBaseUrl(`127.0.0.1:${PORT}`)}`); }
	catch { console.error("Voice links require a valid LH_PUBLIC_BASE_URL; other MCP tools remain available."); }
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
	toolListNotifications.close();
	http.close(); void voiceJobs.close().finally(() => process.exit(0));
});
