import { jsonErrorReason, storageError } from "../../electron/subscription-store.cjs";
import { NATIVE_SUBSCRIPTIONS, type NativeSubscriptionSnapshot } from "../core/contracts/subscriptions.ts";
import type { ChatGPTStatus } from "../core/contracts/chatgpt.ts";
import { AUTH_KEYS } from "../core/auth-keys.ts";
import { chatGPTRequest } from "../agent/chatgpt-bridge.ts";
import { subscriptionRequest } from "../agent/subscription-bridge.ts";
import { subscriptionRequestOrigin } from "./desktop-access.ts";
import { keyStatuses } from "./keys.ts";
import { webSubscriptionOwner, webSubscriptionsEnabled, webSubscriptionStatus } from "./web-subscriptions.ts";

// Lives in desktop-access.ts so proxy.ts can share it without loading the
// subscription runtime; re-exported for existing callers.
export { subscriptionRequestOrigin };

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
function error(message: string, status: number) { return Response.json({ error: message }, { status, headers: HEADERS }); }

function connectionState(status: { available: boolean; pending: boolean } | undefined, connected = false) {
	if (!status?.available) return "unavailable";
	if (status.pending) return "pending";
	return connected ? "connected" : "sign-in";
}

/** Paired clients get connection states only. Account management uses the owner's controls. */
export async function pairedSubscriptionStatusResponse() {
	const [chatGPTReply, nativeReply] = await Promise.allSettled([
		chatGPTRequest<{ status: ChatGPTStatus }>("status"),
		subscriptionRequest<NativeSubscriptionSnapshot>("snapshot"),
	]);
	const chatgpt = chatGPTReply.status === "fulfilled" ? chatGPTReply.value.status : undefined;
	const native = nativeReply.status === "fulfilled" ? nativeReply.value.statuses : [];
	const active = chatgpt?.accounts.find((account) => account.id === chatgpt.activeId);
	const configured = new Set(keyStatuses().filter((key) => key.present).map((key) => key.id));
	return Response.json({
		subscriptions: [
			{ name: "ChatGPT", state: connectionState(chatgpt, active?.connected === true && active.planEnabled === true) },
			...NATIVE_SUBSCRIPTIONS.map(({ providerId, label }) => {
				const status = native.find((entry) => entry.providerId === providerId);
				return { name: label, state: connectionState(status, status?.connected) };
			}),
		],
		tools: AUTH_KEYS.map((key) => ({ name: key.label, configured: configured.has(key.id) })),
	}, { headers: HEADERS });
}

export const WEB_SUBSCRIPTIONS_UNAVAILABLE_CODE = "desktop_owned_unavailable" as const;

export async function subscriptionControlsResponse(request: Request): Promise<Response> {
	if (!webSubscriptionsEnabled()) {
		return Response.json(
			{ error: "Web subscription controls are unavailable in desktop-owned mode.", code: WEB_SUBSCRIPTIONS_UNAVAILABLE_CODE },
			{ status: 404, headers: HEADERS },
		);
	}
	try {
		if (request.method === "GET") return Response.json(await webSubscriptionStatus(), { headers: HEADERS });
		if (request.method !== "POST") return error("Unsupported method.", 405);
		if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") return error("Expected JSON.", 415);
		let command: unknown;
		try { command = await request.json(); }
		catch (cause) { return error(jsonErrorReason(cause), 400); }
		if (!command || typeof command !== "object" || Array.isArray(command)) return error("Invalid command.", 400);
		const fields = command as Record<string, unknown>;
		const providerId = fields.providerId;
		if (providerId !== "chatgpt" && !NATIVE_SUBSCRIPTIONS.some((provider) => provider.providerId === providerId)) return error("Unsupported connection.", 400);
		const allowed = providerId === "chatgpt" ? ["login", "cancel", "select", "disconnect", "logout", "consent"] : ["login", "cancel", "respond", "open", "retry", "disconnect", "consent"];
		if (typeof fields.op !== "string" || !allowed.includes(fields.op)) return error("Unsupported control.", 400);
		const owner = webSubscriptionOwner();
		let reply;
		try {
			reply = await owner.control(providerId as string, fields, subscriptionRequestOrigin(request)!);
		} catch (cause) {
			// Subscription controls already project provider errors to public messages.
			return error(cause instanceof Error ? `${cause.name}: ${cause.message}` : "Subscription control failed.", 400);
		}
		return Response.json(reply, { headers: HEADERS });
	} catch (cause) {
		return error(`Subscription request failed. ${storageError(cause).reason ?? "Error"}`, 500);
	}
}
/** One-use same-origin navigation. Full provider authorization URLs go only to
 * a top-level browser redirect, never status JSON, the SSE bus or application JS. */
export async function subscriptionBrowserResponse(request: Request): Promise<Response> {
	if (!webSubscriptionsEnabled()) return error("Unavailable.", 404);
	const origin = subscriptionRequestOrigin(request);
	// GET consumes a one-use action. Proxy checks origins on write methods.
	if (!origin || (request.method === "GET" && request.headers.get("sec-fetch-site") !== "same-origin")) return error("Open sign-in from LearnHarness.", 403);
	const id = new URL(request.url).searchParams.get("id");
	if (!id || !/^[0-9a-f-]{36}$/.test(id)) return error("This sign-in action is no longer available.", 410);
	const target = await webSubscriptionOwner().takeBrowserAction(id, origin);
	if (!target) return error("This sign-in action is no longer available.", 410);
	return new Response(null, { status: 303, headers: { ...HEADERS, Location: target } });
}
