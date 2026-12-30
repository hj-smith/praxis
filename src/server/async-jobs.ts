import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { apiRequestRefusal, desktopAPIAuthorized, requestDeviceToken } from "./desktop-access.ts";

export type AsyncJobMethod = "POST" | "PUT" | "PATCH" | "DELETE";
export type AsyncJobStatus = "running" | "done" | "failed" | "cancelled";

export interface AsyncJobRecord {
	id: string;
	method: AsyncJobMethod;
	path: string;
	status: AsyncJobStatus;
	createdAt: string;
	updatedAt: string;
	finishedAt?: string;
	httpStatus?: number;
	contentType?: string;
	body?: unknown;
	error?: string;
	ownerKey: string;
}

export interface AsyncJobExecutionInput {
	method: AsyncJobMethod;
	path: string;
	headers: Record<string, string>;
	payload?: Buffer;
	port: number;
	signal: AbortSignal;
}

export interface AsyncJobExecutionResult {
	httpStatus: number;
	contentType: string;
	body: unknown;
	error?: string;
}

export type AsyncJobExecutor = (input: AsyncJobExecutionInput) => Promise<AsyncJobExecutionResult>;

const ALLOWED_METHODS = new Set<AsyncJobMethod>(["POST", "PUT", "PATCH", "DELETE"]);
const JOB_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const COMPLETED_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_PAYLOAD_BYTES = 50 * 1024 * 1024;

export function parsePortFromArgv(argv: readonly string[] = process.argv): number | undefined {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if ((arg === "-p" || arg === "--port") && argv[i + 1]) {
			const parsed = Number(argv[i + 1]);
			if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
		}
		const eq = /^--port=(\d+)$/.exec(arg);
		if (eq) {
			const parsed = Number(eq[1]);
			if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
		}
	}
	return undefined;
}

export function resolveSelfPort(
	request: Request,
	env: Record<string, string | undefined> = process.env,
	argv: readonly string[] = process.argv,
): number {
	const fromArgv = parsePortFromArgv(argv);
	if (fromArgv) return fromArgv;
	const fromEnv = Number(env.PORT);
	if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv <= 65535) return fromEnv;
	try {
		const fromUrl = Number(new URL(request.url).port);
		if (Number.isInteger(fromUrl) && fromUrl > 0 && fromUrl <= 65535) return fromUrl;
	} catch { /* fall through */ }
	return 3000;
}

export function resolveAsyncJobOwner(
	headers: Headers,
	env: Record<string, string | undefined> = process.env,
): string {
	const token = requestDeviceToken(headers);
	if (token) {
		return `device:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
	}
	if (desktopAPIAuthorized(headers, env)) {
		return env.LH_DESKTOP_API_SECRET ? "desktop" : "browser";
	}
	return "anonymous";
}

export function validateAsyncTarget(rawPath: unknown, rawMethod: unknown): {
	ok: true;
	path: string;
	method: AsyncJobMethod;
} | {
	ok: false;
	error: string;
} {
	const method = (typeof rawMethod === "string" ? rawMethod.trim().toUpperCase() : "POST") as AsyncJobMethod;
	if (!ALLOWED_METHODS.has(method)) {
		return { ok: false, error: `不支持的异步请求方法：${String(rawMethod)}` };
	}
	if (typeof rawPath !== "string") {
		return { ok: false, error: "缺少目标接口路径 path。" };
	}
	const trimmed = rawPath.trim();
	if (!trimmed.startsWith("/api/") || trimmed.startsWith("//") || trimmed.includes("\\") || trimmed.includes("://")) {
		return { ok: false, error: "异步任务仅允许调用本站 /api/ 接口。" };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed, "http://127.0.0.1");
	} catch {
		return { ok: false, error: "目标接口路径格式无效。" };
	}
	if (parsed.origin !== "http://127.0.0.1" || !parsed.pathname.startsWith("/api/")) {
		return { ok: false, error: "异步任务目标路径不合法。" };
	}
	const cleanPath = parsed.pathname.replace(/\/$/, "");
	if (cleanPath === "/api/async-jobs" || cleanPath.startsWith("/api/async-jobs/")) {
		return { ok: false, error: "不允许递归提交异步任务。" };
	}
	if (cleanPath === "/api/device-pair/exchange") {
		return { ok: false, error: "配对交换不支持异步包装。" };
	}
	return { ok: true, path: `${parsed.pathname}${parsed.search}`, method };
}

function extractErrorDetail(body: unknown, httpStatus: number): string | undefined {
	if (httpStatus < 400) return undefined;
	if (body && typeof body === "object") {
		const rec = body as { error?: unknown; message?: unknown };
		if (typeof rec.error === "string" && rec.error.trim()) return rec.error.trim();
		if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
	}
	if (typeof body === "string" && body.trim()) return body.trim().slice(0, 400);
	return `HTTP ${httpStatus}`;
}

function parseResponsePayload(raw: Buffer, contentType: string): unknown {
	if (raw.length === 0) return {};
	const text = raw.toString("utf8");
	const trimmed = text.trim();
	if (contentType.toLowerCase().includes("application/json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}
	return text;
}

export function executeLoopbackRequest(input: AsyncJobExecutionInput): Promise<AsyncJobExecutionResult> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string> = {
			...input.headers,
			host: `127.0.0.1:${input.port}`,
			origin: `http://127.0.0.1:${input.port}`,
			referer: `http://127.0.0.1:${input.port}/`,
			"sec-fetch-site": "same-origin",
		};
		if (input.payload !== undefined) {
			headers["content-length"] = String(input.payload.byteLength);
		}
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port: input.port,
				path: input.path,
				method: input.method,
				headers,
				signal: input.signal,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					const raw = Buffer.concat(chunks);
					const httpStatus = res.statusCode ?? 500;
					const contentType = String(res.headers["content-type"] ?? "application/json");
					const body = parseResponsePayload(raw, contentType);
					resolve({
						httpStatus,
						contentType,
						body,
						error: extractErrorDetail(body, httpStatus),
					});
				});
				res.on("error", reject);
			},
		);
		// Disable socket idle timeout: long AI / model-load operations run locally without hitting the 120s public proxy cap.
		req.setTimeout(0);
		req.on("error", reject);
		if (input.payload !== undefined && input.payload.byteLength > 0) {
			req.write(input.payload);
		}
		req.end();
	});
}

function forwardableHeaders(source: Headers, contentType?: string): Record<string, string> {
	const out: Record<string, string> = { accept: source.get("accept") || "application/json" };
	for (const key of ["authorization", "x-praxis-device-token", "x-learnharness-desktop", "cookie", "accept-language"]) {
		const val = source.get(key);
		if (val) out[key] = val;
	}
	if (contentType) out["content-type"] = contentType;
	return out;
}

export interface AsyncJobManager {
	submit(request: Request): Promise<Response>;
	read(request: Request, jobId: string): Response;
	cancel(request: Request, jobId: string): Response;
	/** Exposed for tests to await active background tasks deterministically. */
	waitFor(jobId: string): Promise<void>;
}

export function createAsyncJobManager(options?: {
	dir?: () => string;
	executor?: AsyncJobExecutor;
	env?: Record<string, string | undefined>;
	argv?: readonly string[];
	ttlMs?: number;
}): AsyncJobManager {
	const dirOf = options?.dir ?? (() => path.join(PATHS.data, "async-jobs"));
	const executor = options?.executor ?? executeLoopbackRequest;
	const env = options?.env ?? process.env;
	const argv = options?.argv ?? process.argv;
	const ttlMs = options?.ttlMs ?? COMPLETED_TTL_MS;

	const active = new Map<string, { controller: AbortController; promise: Promise<void> }>();

	function filePath(jobId: string): string {
		return path.join(dirOf(), `${jobId}.json`);
	}

	function saveRecord(record: AsyncJobRecord): void {
		const dir = dirOf();
		fs.mkdirSync(dir, { recursive: true });
		writeFileAtomicSync(filePath(record.id), JSON.stringify(record));
	}

	function loadRecord(jobId: string): AsyncJobRecord | undefined {
		if (!JOB_ID_RE.test(jobId)) return undefined;
		const fp = filePath(jobId);
		if (!fs.existsSync(fp)) return undefined;
		try {
			return JSON.parse(fs.readFileSync(fp, "utf8")) as AsyncJobRecord;
		} catch {
			return undefined;
		}
	}

	function pruneExpired(): void {
		const dir = dirOf();
		if (!fs.existsSync(dir)) return;
		const now = Date.now();
		try {
			for (const name of fs.readdirSync(dir)) {
				if (!name.endsWith(".json")) continue;
				const fp = path.join(dir, name);
				try {
					const rec = JSON.parse(fs.readFileSync(fp, "utf8")) as AsyncJobRecord;
					if (rec.status !== "running" && rec.finishedAt && now - Date.parse(rec.finishedAt) > ttlMs) {
						fs.unlinkSync(fp);
					}
				} catch {
					// Ignore transient read race or corrupt entry
				}
			}
		} catch { /* ignore cleanup failure */ }
	}

	function jsonResponse(body: object, status = 200): Response {
		return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
	}

	function publicView(record: AsyncJobRecord) {
		const elapsedMs = Math.max(0, (record.finishedAt ? Date.parse(record.finishedAt) : Date.now()) - Date.parse(record.createdAt));
		return {
			jobId: record.id,
			status: record.status,
			method: record.method,
			path: record.path,
			createdAt: record.createdAt,
			updatedAt: record.updatedAt,
			...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
			elapsedMs,
			...(record.httpStatus !== undefined ? { httpStatus: record.httpStatus } : {}),
			...(record.body !== undefined ? { body: record.body } : {}),
			...(record.error ? { error: record.error } : {}),
		};
	}

	async function submit(request: Request): Promise<Response> {
		pruneExpired();
		const contentType = request.headers.get("content-type") ?? "";
		const reqUrl = new URL(request.url);
		let rawPath: unknown;
		let rawMethod: unknown;
		let payload: Buffer | undefined;
		let forwardContentType: string | undefined;

		if (contentType.toLowerCase().includes("application/json")) {
			let parsed: unknown;
			try {
				parsed = await request.json();
			} catch {
				return jsonResponse({ error: "请求体 JSON 格式错误。" }, 400);
			}
			if (!parsed || typeof parsed !== "object") {
				return jsonResponse({ error: "异步任务请求体必须是 JSON 对象。" }, 400);
			}
			const obj = parsed as { path?: unknown; method?: unknown; body?: unknown };
			rawPath = obj.path;
			rawMethod = obj.method ?? "POST";
			if (obj.body !== undefined) {
				payload = Buffer.from(JSON.stringify(obj.body), "utf8");
				forwardContentType = "application/json";
			}
		} else {
			rawPath = reqUrl.searchParams.get("path");
			rawMethod = reqUrl.searchParams.get("method") ?? "POST";
			const rawBytes = Buffer.from(await request.arrayBuffer());
			if (rawBytes.byteLength > MAX_PAYLOAD_BYTES) {
				return jsonResponse({ error: "上传内容超过 50 MB 上限。" }, 413);
			}
			if (rawBytes.byteLength > 0) {
				payload = rawBytes;
				forwardContentType = contentType || "application/octet-stream";
			}
		}

		const target = validateAsyncTarget(rawPath, rawMethod);
		if (!target.ok) return jsonResponse({ error: target.error }, 400);

		// Enforce the exact same access gate on the target path/method before accepting the job.
		const targetCheckUrl = new URL(target.path, request.url);
		const targetCheckReq = new Request(targetCheckUrl, { method: target.method, headers: request.headers });
		const refusal = apiRequestRefusal(targetCheckReq, env);
		if (refusal) {
			return jsonResponse({ error: refusal }, 403);
		}

		const now = new Date().toISOString();
		const jobId = `job_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
		const ownerKey = resolveAsyncJobOwner(request.headers, env);
		const record: AsyncJobRecord = {
			id: jobId,
			method: target.method,
			path: target.path,
			status: "running",
			createdAt: now,
			updatedAt: now,
			ownerKey,
		};
		saveRecord(record);

		const controller = new AbortController();
		const port = resolveSelfPort(request, env, argv);
		const headers = forwardableHeaders(request.headers, forwardContentType);

		const promise = (async () => {
			try {
				const result = await executor({
					method: target.method,
					path: target.path,
					headers,
					payload,
					port,
					signal: controller.signal,
				});
				const current = loadRecord(jobId) ?? record;
				if (current.status === "cancelled") return;
				const finishedAt = new Date().toISOString();
				saveRecord({
					...current,
					status: result.httpStatus >= 400 ? "failed" : "done",
					updatedAt: finishedAt,
					finishedAt,
					httpStatus: result.httpStatus,
					contentType: result.contentType,
					body: result.body,
					...(result.error ? { error: result.error } : {}),
				});
			} catch (err) {
				const current = loadRecord(jobId) ?? record;
				if (current.status === "cancelled" || controller.signal.aborted) {
					const finishedAt = new Date().toISOString();
					saveRecord({
						...current,
						status: "cancelled",
						updatedAt: finishedAt,
						finishedAt,
						error: "任务已取消",
					});
					return;
				}
				const finishedAt = new Date().toISOString();
				saveRecord({
					...current,
					status: "failed",
					updatedAt: finishedAt,
					finishedAt,
					httpStatus: 502,
					error: err instanceof Error ? err.message : String(err),
				});
			} finally {
				active.delete(jobId);
			}
		})();

		active.set(jobId, { controller, promise });
		return jsonResponse({
			jobId,
			status: "running",
			pollUrl: `/api/async-jobs/${jobId}`,
		}, 202);
	}

	function read(request: Request, jobId: string): Response {
		const record = loadRecord(jobId);
		if (!record) return jsonResponse({ error: "未找到该异步任务或已过期。" }, 404);
		const ownerKey = resolveAsyncJobOwner(request.headers, env);
		if (record.ownerKey !== ownerKey) return jsonResponse({ error: "未找到该异步任务或已过期。" }, 404);

		// If the process restarted while the job was running, mark it failed cleanly instead of hanging forever.
		if (record.status === "running" && !active.has(jobId)) {
			const finishedAt = new Date().toISOString();
			const recovered: AsyncJobRecord = {
				...record,
				status: "failed",
				updatedAt: finishedAt,
				finishedAt,
				httpStatus: 503,
				error: "电脑服务刚刚重启，本次任务已中断，请重试。",
			};
			saveRecord(recovered);
			return jsonResponse(publicView(recovered), 200);
		}
		return jsonResponse(publicView(record), 200);
	}

	function cancel(request: Request, jobId: string): Response {
		const record = loadRecord(jobId);
		if (!record) return jsonResponse({ error: "未找到该异步任务或已过期。" }, 404);
		const ownerKey = resolveAsyncJobOwner(request.headers, env);
		if (record.ownerKey !== ownerKey) return jsonResponse({ error: "未找到该异步任务或已过期。" }, 404);

		const running = active.get(jobId);
		const finishedAt = new Date().toISOString();
		if (record.status === "running") {
			saveRecord({
				...record,
				status: "cancelled",
				updatedAt: finishedAt,
				finishedAt,
				error: "任务已取消",
			});
		}
		running?.controller.abort();
		return jsonResponse({ jobId, status: "cancelled" }, 200);
	}

	async function waitFor(jobId: string): Promise<void> {
		await active.get(jobId)?.promise;
	}

	return { submit, read, cancel, waitFor };
}

const defaultManager = createAsyncJobManager();

export function submitAsyncJob(request: Request): Promise<Response> {
	return defaultManager.submit(request);
}

export function readAsyncJob(request: Request, jobId: string): Response {
	return defaultManager.read(request, jobId);
}

export function cancelAsyncJob(request: Request, jobId: string): Response {
	return defaultManager.cancel(request, jobId);
}
