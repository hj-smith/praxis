import type { IncomingMessage, ServerResponse } from "node:http";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { readOptional, tokenPaths, TokenStore, writePrivateJson, type Identity, type Scope } from "./token-store";

import { StartRequests } from "./start-requests.ts";
import { CAPTURE_TOOL_SCOPES } from "./capture-tools.ts";
import { LEARNING_CARD_TOOL_SCOPES } from "./learning-card-tools.ts";
import { PLAN_TOOL_SCOPES } from "./plan-tools.ts";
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
export function capabilityRoute(method: string | undefined, pathname: string): boolean {
	return (method === "GET" && /^\/r\/[A-Za-z0-9_.~-]+(?:\/status)?$/.test(pathname))
		|| (method === "POST" && /^\/upload\/[A-Za-z0-9_.~-]+$/.test(pathname))
		|| (method === "GET" && /^\/upload\/[A-Za-z0-9_.~-]+\/status$/.test(pathname));
}
export class ReviewRegistryUnavailable extends Error {
	readonly status = 503;
	constructor(message = "Review session registry unavailable", options?: ErrorOptions) { super(message, options); }
}
export function registryErrorResult(error: ReviewRegistryUnavailable): CallToolResult {
	return { isError: true, content: [{ type: "text", text: error.message }], structuredContent: { spoken: error.message, data: { status: "error", error: error.message } }, _meta: { status: error.status } };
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
				if (!Array.isArray(data)) throw new Error("Review session registry must be an array");
				// Upgrade the previous string-only registry using its last modification
				// time, never today's date, so old entries cannot be renewed by reads.
				const legacy = data.some((entry) => typeof entry === "string");
				const legacyDate = legacy ? (await stat(this.file)).mtime.toISOString() : "";
				const entries: ReviewSession[] = data.map((entry) => typeof entry === "string" ? { id: entry, created_at: legacyDate } : entry);
				if (entries.some((entry) => !entry || typeof entry.id !== "string" || !entry.id || entry.id.length > 256
					|| typeof entry.created_at !== "string" || !Number.isFinite(Date.parse(entry.created_at)))) throw new Error("Invalid review session registry entry");
				const active = entries.filter((entry) => Date.parse(entry.created_at) > now - REVIEW_RETENTION_MS);
				const before = JSON.stringify(active);
				const value = fn(active);
				if (legacy || active.length !== entries.length || JSON.stringify(active) !== before) await writePrivateJson(this.file, active);
				return value;
			} catch (error) {
				throw new ReviewRegistryUnavailable(error instanceof Error ? error.message : String(error), { cause: error });
			}
		});
		this.queue = work.catch(() => {});
		return work;
	}
	has(id: string, now = Date.now()) { return this.access((entries) => entries.some((entry) => entry.id === id), now); }
	add(id: string, now = Date.now()) {
		return this.access((entries) => {
			if (!id || id.length > 256) throw new Error("Invalid review session ID");
			if (!entries.some((entry) => entry.id === id)) entries.push({ id, created_at: new Date(now).toISOString() });
		}, now);
	}
}
export interface RequestContext { identity?: Identity; registered?: Set<string> }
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
				if (!context.identity || !await auth.canInvoke(context.identity, name, callArgs[0])) return scopeError(null).result;
				return await callback(...callArgs);
			} catch (error) {
				console.error("MCP installToolPolicy", error instanceof Error ? error.constructor.name : typeof error);
				if (error instanceof ReviewRegistryUnavailable) return registryErrorResult(error);
				const message = error instanceof Error ? error.message : String(error);
				return { isError: true, content: [{ type: "text", text: message }] };
			}
		});
		if (!context.identity || !canCall(context.identity.scope, name)) tool.disable();
		return tool;
	}) as McpServer["registerTool"];
}
export class Auth {
	readonly store: TokenStore;
	readonly dataDir: string;
	readonly reviewSessions: ReviewSessions;
	readonly startRequests: StartRequests;
	constructor(env = process.env) {
		const paths = tokenPaths(env);
		this.store = new TokenStore(paths.store, paths.legacy, env.LH_MCP_DISABLE_LEGACY === "1");
		// Older installations could relocate review sessions and start requests with this setting.
		this.dataDir = path.dirname(env.LH_MCP_QUOTA_FILE ?? paths.store);
		this.startRequests = new StartRequests(path.join(this.dataDir, "start-requests"));
		this.reviewSessions = new ReviewSessions(env.LH_MCP_REVIEW_SESSIONS_FILE ?? path.join(this.dataDir, "review-sessions.json"));
	}
	async canInvoke(identity: Identity, tool: string, args: unknown): Promise<boolean> {
		if (!canCall(identity.scope, tool)) return false;
		if (identity.scope !== "review") return true;
		const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
		if (tool === "start_session") return input.mode === "review" || input.mode === "language";
		if (["send_message", "prepare_audio_upload", "submit_spoken_answer"].includes(tool)) return typeof input.session_id === "string" && await this.reviewSessions.has(input.session_id);
		return true;
	}
	async authorizeHttp(req: IncomingMessage, res: ServerResponse, pathname: string, verifyCapability: (token: string) => boolean = () => false): Promise<RequestContext | undefined> {
		if (capabilityRoute(req.method, pathname)) {
			if (verifyCapability(pathname.split("/")[2]!)) return {}; // The voice handler still validates the signed capability.
			sendJson(res, 404, { error: "invalid capability" });
			return;
		}
		const bearerUpload = req.method === BEARER_AUDIO_UPLOAD_ROUTE.method && BEARER_AUDIO_UPLOAD_ROUTE.pattern.test(pathname);
		if (pathname !== "/mcp" && !bearerUpload) return {};
		let identity: Identity | undefined;
		try { identity = await this.store.authenticate(req.headers.authorization); }
		catch (error) {
			console.error("MCP authorizeHttp", error instanceof Error ? error.constructor.name : typeof error);
			sendJson(res, 503, { error: error instanceof Error ? error.message : String(error) });
			return;
		}
		if (!identity) {
			sendJson(res, 401, { error: "invalid bearer token" }, { "WWW-Authenticate": 'Bearer realm="learnharness"' });
			return;
		}
		if (bearerUpload && !canCall(identity.scope, "prepare_audio_upload")) {
			sendJson(res, 403, { error: "insufficient scope" });
			return;
		}
		return { identity };
	}
	async authorizeTool(body: unknown, context: RequestContext, res: ServerResponse, registered: ReadonlySet<string>): Promise<boolean> {
		// The registered callbacks enforce policy per call, including in batches.
		// For a single call, keep the existing HTTP response for preflight failures.
		if (!body || typeof body !== "object" || Array.isArray(body)) return true;
		const rpc = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown }; id?: unknown };
		if (rpc.method !== "tools/call" || typeof rpc.params?.name !== "string" || !registered.has(rpc.params.name)) return true;
		if (context.identity && await this.canInvoke(context.identity, rpc.params.name, rpc.params.arguments)) return true;
		sendJson(res, 200, scopeError(rpc.id));
		return false;
	}
}
