import { PLAN_TOOL_SCOPES } from "./plan-tools.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { appendFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { hashToken, privateDirectory, readOptional, restrictFile, tokenPaths, TokenStore, writePrivateJson, type Identity, type Scope } from "./token-store";

import { StartRequests } from "./start-requests.ts";
import { CAPTURE_TOOL_SCOPES } from "./capture-tools.ts";
import { LEARNING_CARD_TOOL_SCOPES } from "./learning-card-tools.ts";

import { BEARER_AUDIO_UPLOAD_ROUTE, VOICE_TOOL_SCOPES } from "./voice-capability";
import { REVIEW_TOOL_SCOPES } from "./review-tools.ts";

export const TOOL_SCOPES: Readonly<Record<string, Scope>> = Object.freeze({
	learning_overview: "read", list_sessions: "read", get_session: "read", knowledge_map: "read", learning_progress: "read",
	start_session: "review", send_message: "review",
	...VOICE_TOOL_SCOPES,
	...LEARNING_CARD_TOOL_SCOPES,
	...PLAN_TOOL_SCOPES,
	...REVIEW_TOOL_SCOPES, ...CAPTURE_TOOL_SCOPES,
});
export function canCall(scope: Scope, tool: string) {
	const rank = { read: 0, review: 1, full: 2 };
	return rank[scope] >= rank[Object.hasOwn(TOOL_SCOPES, tool) ? TOOL_SCOPES[tool]! : "full"];
}
const expensive = new Set(["start_session", "send_message", "prepare_audio_upload", "submit_spoken_answer", "sync_events", "capture", "flag_for_teaching"]);
export function capabilityRoute(method: string | undefined, pathname: string): boolean {
	return (method === "GET" && /^\/r\/[A-Za-z0-9_.~-]+(?:\/status)?$/.test(pathname))
		|| (method === "POST" && /^\/upload\/[A-Za-z0-9_.~-]+$/.test(pathname))
		|| (method === "GET" && /^\/upload\/[A-Za-z0-9_.~-]+\/status$/.test(pathname));
}
const normalizeIp = (ip: string) => /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? ip.slice(7) : ip;
function forwardedClientIp(req: IncomingMessage, trustLoopback: boolean): string | undefined {
	const socket = normalizeIp(req.socket.remoteAddress ?? "unknown");
	if (trustLoopback && ["127.0.0.1", "::1"].includes(socket)) {
		// Exactly one trusted proxy. Use its appended (rightmost) hop, never a spoofable leftmost hop.
		const value = req.headers["x-forwarded-for"];
		const ip = (Array.isArray(value) ? value.join(",") : value)?.split(",").at(-1)?.trim();
		if (ip && isIP(ip)) {
			const normalized = normalizeIp(ip);
			if (!normalized.startsWith("127.") && !["::1", "::", "0.0.0.0"].includes(normalized)) return normalized;
		}
	}
}
export function clientIp(req: IncomingMessage, trustLoopback: boolean) {
	return forwardedClientIp(req, trustLoopback) ?? normalizeIp(req.socket.remoteAddress ?? "unknown");
}
export class Bucket {
	private entries = new Map<string, { credit: number; at: number }>();
	constructor(readonly capacity: number) {}
	retryAfter(key: string, now = Date.now()): number {
		const old = this.entries.get(key);
		if (!old) return 0;
		const credit = Math.min(this.capacity, old.credit + Math.max(0, now - old.at) * this.capacity / 60_000);
		return credit >= 1 ? 0 : Math.max(1, Math.ceil((1 - credit) * 60 / this.capacity));
	}
	take(key: string, now = Date.now()): number {
		// Bound attacker-controlled IP state. Inactive buckets are full again after one minute.
		for (const [id, b] of this.entries) if (now - b.at >= 60_000) this.entries.delete(id);
		const old = this.entries.get(key) ?? { credit: this.capacity, at: now };
		const credit = Math.min(this.capacity, old.credit + Math.max(0, now - old.at) * this.capacity / 60_000);
		if (!this.entries.has(key) && this.entries.size >= 10_000) return 60;
		this.entries.set(key, { credit: credit >= 1 ? credit - 1 : credit, at: now });
		return credit >= 1 ? 0 : Math.max(1, Math.ceil((1 - credit) * 60 / this.capacity));
	}
}
export class DailyCap {
	private queue: Promise<unknown> = Promise.resolve();
	constructor(readonly file: string, readonly cap: number) {}
	take(key: string, now = Date.now()): Promise<number> {
		const operation = this.queue.then(async () => {
			const day = new Date(now).toISOString().slice(0, 10);
			const raw = await readOptional(this.file);
			let state: { day: string; counts: Record<string, number> } = raw === undefined ? { day, counts: {} } : JSON.parse(raw);
			if (typeof state.day !== "string" || !state.counts || typeof state.counts !== "object" || Array.isArray(state.counts)
				|| Object.entries(state.counts).some(([k, v]) => !/^[a-f0-9]{64}$/.test(k) || !Number.isSafeInteger(v) || v < 0)) throw new Error("Invalid quota store");
			if (state.day !== day) state = { day, counts: {} };
			if ((state.counts[key] ?? 0) >= this.cap) return Math.max(1, Math.ceil((Date.parse(day) + 86_400_000 - now) / 1000));
			state.counts[key] = (state.counts[key] ?? 0) + 1;
			await writePrivateJson(this.file, state, { warnOnExistingAclFailure: true }); // Reserve before invoking teacher.
			return 0;
		});
		this.queue = operation.catch(() => {});
		return operation;
	}
}
export class ReviewRegistryUnavailable extends Error {
	constructor(message = "Review session registry unavailable") { super(message); }
}
export function registryErrorResult(error: ReviewRegistryUnavailable): CallToolResult {
	return { isError: true, content: [{ type: "text", text: `503 ${error.message}` }], structuredContent: { spoken: "The review session registry is unavailable. Please retry later.", data: { status: "error", error: error.message } }, _meta: { status: 503 } };
}
export const REVIEW_RETENTION_MS = 30 * 86_400_000;
interface ReviewSession { id: string; created_at: string }
export class ReviewSessions {
	private queue: Promise<unknown> = Promise.resolve();
	constructor(readonly file: string) {}
	private access<T>(fn: (entries: ReviewSession[]) => T, now: number): Promise<T> {
		const work = this.queue.then(async () => {
			try {
				const raw = await readOptional(this.file);
				const data: unknown = raw === undefined ? [] : JSON.parse(raw);
				if (!Array.isArray(data)) throw new Error();
				// Upgrade the previous string-only registry using its last modification
				// time, never today's date, so old entries cannot be renewed by reads.
				const legacy = data.some((entry) => typeof entry === "string");
				const legacyDate = legacy ? (await stat(this.file)).mtime.toISOString() : "";
				const entries: ReviewSession[] = data.map((entry) => typeof entry === "string" ? { id: entry, created_at: legacyDate } : entry);
				if (entries.some((entry) => !entry || typeof entry.id !== "string" || !entry.id || entry.id.length > 256
					|| typeof entry.created_at !== "string" || !Number.isFinite(Date.parse(entry.created_at)))) throw new Error();
				const active = entries.filter((entry) => Date.parse(entry.created_at) > now - REVIEW_RETENTION_MS);
				const before = JSON.stringify(active);
				const value = fn(active);
				if (legacy || active.length !== entries.length || JSON.stringify(active) !== before) await writePrivateJson(this.file, active);
				return value;
			} catch { throw new ReviewRegistryUnavailable(); }
		});
		this.queue = work.catch(() => {});
		return work;
	}
	has(id: string, now = Date.now()) { return this.access((entries) => entries.some((entry) => entry.id === id), now); }
	add(id: string, now = Date.now()) {
		return this.access((entries) => {
			if (!id || id.length > 256) throw new Error();
			if (!entries.some((entry) => entry.id === id)) entries.push({ id, created_at: new Date(now).toISOString() });
		}, now);
	}
}
export interface RequestContext { identity?: Identity; capability: boolean; tool?: string; result?: string; registered?: Set<string> }
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }).end(JSON.stringify(body));
}
export function scopeError(id: unknown) {
	return { jsonrpc: "2.0", id: id ?? null, result: { isError: true, content: [{ type: "text" as const, text: "403 insufficient scope" }], structuredContent: { spoken: "This action requires additional access.", data: { status: "error", error: "insufficient_scope" } }, _meta: { status: 403 } } };
}
export function installToolPolicy(server: McpServer, context: RequestContext, auth: Auth) {
	// Erase only the SDK's schema-dependent generics at this forwarding boundary.
	// The public registerTool signature (and schema inference at all call sites) stays intact.
	type Register = (name: string, config: unknown, callback: (...args: unknown[]) => Promise<CallToolResult>) => RegisteredTool;
	const register = server.registerTool.bind(server) as unknown as Register;
	server.registerTool = ((...args: Parameters<Register>) => {
		const [name, config, callback] = args;
		(context.registered ??= new Set()).add(name);
		const tool = register(name, config, async (...callArgs: Parameters<typeof callback>) => {
			try {
				if (!context.identity || !await auth.canInvoke(context.identity, name, callArgs[0])) {
					context.result = "scope_denied";
					return scopeError(null).result;
				}
				const result = await callback(...callArgs);
				context.result = result.isError ? "tool_error" : "ok";
				return result;
			} catch (error) {
				context.result = "tool_error";
				if (error instanceof ReviewRegistryUnavailable) return registryErrorResult(error);
				throw new Error("Tool execution failed");
			}
		});
		if (!context.identity || !canCall(context.identity.scope, name)) tool.disable();
		return tool;
	}) as McpServer["registerTool"];
}
function positive(env: NodeJS.ProcessEnv, name: string, fallback: number) {
	const n = env[name] === undefined ? fallback : Number(env[name]);
	if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Invalid ${name}`);
	return n;
}
export class Auth {
	readonly store: TokenStore;
	readonly tokens: Bucket; readonly capability: Bucket; readonly capabilityGlobal: Bucket; readonly failures: Bucket; readonly daily: DailyCap;
	readonly reviewSessions: ReviewSessions;
	readonly startRequests: StartRequests;
	readonly auditFile: string;
	private auditQueue: Promise<unknown> = Promise.resolve();
	private auditReady?: Promise<void>;
	constructor(readonly env = process.env) {
		const paths = tokenPaths(env);
		this.store = new TokenStore(paths.store, paths.legacy, env.LH_MCP_DISABLE_LEGACY === "1");
		this.tokens = new Bucket(positive(env, "LH_MCP_RATE_PER_MINUTE", 60));
		this.capability = new Bucket(positive(env, "LH_MCP_CAPABILITY_PER_MINUTE", 60));
		this.capabilityGlobal = new Bucket(positive(env, "LH_MCP_CAPABILITY_GLOBAL_PER_MINUTE", 600));
		this.failures = new Bucket(positive(env, "LH_MCP_FAILED_AUTH_PER_MINUTE", 10));
		this.daily = new DailyCap(env.LH_MCP_QUOTA_FILE ?? path.join(path.dirname(paths.store), "daily-usage.json"), positive(env, "LH_MCP_DAILY_CAP", 200));
		this.startRequests = new StartRequests(path.join(path.dirname(this.daily.file), "start-requests"));
		this.reviewSessions = new ReviewSessions(env.LH_MCP_REVIEW_SESSIONS_FILE ?? path.join(path.dirname(this.daily.file), "review-sessions.json"));
		this.auditFile = env.LH_MCP_AUDIT_FILE ?? path.join(path.dirname(paths.store), "audit.jsonl");
	}
	async canInvoke(identity: Identity, tool: string, args: unknown): Promise<boolean> {
		if (!canCall(identity.scope, tool)) return false;
		if (identity.scope !== "review") return true;
		const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
		if (tool === "start_session") return input.mode === "review" || input.mode === "language";
		if (["send_message", "prepare_audio_upload", "submit_spoken_answer"].includes(tool)) return typeof input.session_id === "string" && await this.reviewSessions.has(input.session_id);
		return true;
	}
	async audit(context: RequestContext, status: number, latency: number) {
		// Allow-listed metadata only: no raw tool names, methods, paths, exception text or request data.
		const line = JSON.stringify({ timestamp: new Date().toISOString(), tool: context.tool && Object.hasOwn(TOOL_SCOPES, context.tool) ? context.tool : null,
			token_name: context.identity?.name ?? null, scope: context.identity?.scope ?? null,
			route: context.capability ? "capability" : "mcp_or_other", status, result: context.result ?? `http_${status}`, latency_ms: latency }) + "\n";
		const work = this.auditQueue.then(async () => {
			this.auditReady ??= (async () => {
				await privateDirectory(path.dirname(this.auditFile));
				try { await writeFile(this.auditFile, "", { flag: "wx", mode: 0o600 }); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
				await restrictFile(this.auditFile); // Also refresh existing files once per process.
			})();
			try { await this.auditReady; } catch (error) { this.auditReady = undefined; throw error; }
			await appendFile(this.auditFile, line);
		});
		this.auditQueue = work.catch(() => { console.error("MCP audit write failed"); });
		await this.auditQueue;
	}
	async flushAudit() { await this.auditQueue; }
	async authorizeHttp(req: IncomingMessage, res: ServerResponse, pathname: string, verifyCapability: (token: string) => boolean = () => false): Promise<RequestContext | undefined> {
		const context: RequestContext = { capability: capabilityRoute(req.method, pathname) };
		const started = Date.now();
		let written = false;
		const auditOnce = () => {
			if (written) return; written = true;
			if (res.statusCode === 404 && !context.identity) return;
			if (!res.writableFinished) context.result = "aborted";
			void this.audit(context, res.writableFinished ? res.statusCode : 499, Date.now() - started);
		};
		res.once("finish", auditOnce);
		res.once("close", auditOnce);
		const forwarded = forwardedClientIp(req, this.env.LH_MCP_TRUST_LOOPBACK_PROXY === "1");
		const ip = forwarded ?? clientIp(req, false);
		if (context.capability) {
			if (!verifyCapability(pathname.split("/")[2]!)) {
				const retry = this.failures.take(ip);
				if (retry) this.rateError(res, retry);
				else sendJson(res, 404, { error: "invalid capability" });
				return;
			}
			const globalRetry = this.capabilityGlobal.take("all");
			const retry = globalRetry || this.capability.take(hashToken(pathname.split("/")[2]!));
			if (retry) { this.rateError(res, retry); return; }
			return context; // p0-voice MUST validate/consume the signed capability before serving.
		}
		const bearerUpload = req.method === BEARER_AUDIO_UPLOAD_ROUTE.method && BEARER_AUDIO_UPLOAD_ROUTE.pattern.test(pathname);
		if (pathname !== "/mcp" && !bearerUpload) return context;
		// Funnel's shared loopback peer must never lock out valid Bearer tokens.
		// Pre-auth rejection is safe only with an explicitly trusted real client IP.
		const blocked = forwarded ? this.failures.retryAfter(ip) : 0;
		if (blocked) { this.rateError(res, blocked); return; }
		try { context.identity = await this.store.authenticate(req.headers.authorization); }
		catch { sendJson(res, 503, { error: "authentication store unavailable" }); return; }
		if (!context.identity) {
			const retry = this.failures.take(ip);
			if (retry) this.rateError(res, retry);
			else sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="learnharness"' });
			return;
		}
		const retry = this.tokens.take(context.identity.key);
		if (retry) { this.rateError(res, retry); return; }
		if (bearerUpload && !canCall(context.identity.scope, "prepare_audio_upload")) {
			context.result = "scope_denied"; sendJson(res, 403, { error: "insufficient scope" }); return;
		}
		return context;
	}
	async authorizeTool(body: unknown, context: RequestContext, res: ServerResponse, registered: ReadonlySet<string>): Promise<boolean> {
		// One request context and quota reservation per HTTP request. Do not let SDK
		// batching execute additional calls outside that authorization boundary.
		if (Array.isArray(body)) { sendJson(res, 400, { error: "JSON-RPC batches are not supported" }); return false; }
		if (!body || typeof body !== "object") return true;
		const rpc = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown }; id?: unknown };
		if (rpc.method !== "tools/call" || typeof rpc.params?.name !== "string") return true;
		context.tool = rpc.params.name;
		if (!registered.has(context.tool)) return true; // SDK reports unknown tool; no quota reservation.
		let allowed: boolean;
		try { allowed = !!context.identity && await this.canInvoke(context.identity, context.tool, rpc.params.arguments); }
		catch (error) {
			if (!(error instanceof ReviewRegistryUnavailable)) throw error;
			context.result = "review_registry_unavailable"; sendJson(res, 503, { error: error.message }); return false;
		}
		if (!allowed) {
			context.result = "scope_denied"; sendJson(res, 200, scopeError(rpc.id)); return false;
		}
		if (expensive.has(context.tool) || !Object.hasOwn(TOOL_SCOPES, context.tool)) {
			try {
				const input = rpc.params?.arguments as Record<string, unknown> | undefined;
				if (context.tool === "start_session" && input && typeof input === "object" && input.event_id === undefined) input.event_id = this.startRequests.automaticEvent(context.identity!.key, input);
				const retry = context.tool === "start_session" && typeof input?.event_id === "string" && input.event_id.length > 0 && input.event_id.length <= 256
					? await this.startRequests.charge(context.identity!.key, input, () => this.daily.take(context.identity!.key))
					: await this.daily.take(context.identity!.key);
				if (retry) { context.result = "daily_limit"; this.rateError(res, retry); return false; }
			} catch (error) { const status = (error as { status?: number }).status; sendJson(res, status === 409 ? 409 : 503, { error: status === 409 ? "event_id input conflict" : "quota store unavailable" }); return false; }
		}
		return true;
	}
	private rateError(res: ServerResponse, retry: number) { sendJson(res, 429, { error: "rate limit exceeded" }, { "Retry-After": String(retry) }); }
}
