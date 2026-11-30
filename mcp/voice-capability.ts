import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const VOICE_TOOL_SCOPES = { prepare_audio_upload: "review", submit_spoken_answer: "review", get_spoken_result: "review" } as const;
/** Integration contract for p0-auth: these routes validate capabilities themselves. */
export const CAPABILITY_AUTH_ROUTES = [
	{ method: "GET", pattern: /^\/a\/([A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43})(?:\.wav)?$/ },
	{ method: "GET", pattern: /^\/upload\/([A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43})\/status$/ },
	{ method: "GET", pattern: /^\/r\/([A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43})$/ },
	{ method: "GET", pattern: /^\/r\/([A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43})\/status$/ },
	{ method: "POST", pattern: /^\/upload\/([A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43})$/ },
] as const;
/** NOT a capability exemption. p0-auth must enforce Bearer + review before dispatch. */
export const BEARER_AUDIO_UPLOAD_ROUTE = { method: "POST", pattern: /^\/audio-jobs\/([A-Za-z0-9_-]{32})\/upload$/, scope: "review" } as const;

export class VoiceError extends Error {
	constructor(public code: string, message: string, public httpStatus = 400) { super(message); }
}

const signature = (id: string, secret: Uint8Array, domain = "voice") => `${id}.${createHmac("sha256", secret).update(`${domain}:${id}`).digest("base64url")}`;
export function verifyCapability(token: string, secret: Uint8Array, domain = "voice"): boolean {
	if (typeof token !== "string" || secret.byteLength !== 32 || !/^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
	return timingSafeEqual(Buffer.from(token), Buffer.from(signature(token.slice(0, 32), secret, domain)));
}

export function capabilitySigner(dir: string, domain = "voice") {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, "capability.key");
	try { writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 }); }
	catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
	const secret = readFileSync(file);
	if (secret.length !== 32) throw new Error("Invalid voice capability key; restore the voice data directory.");
	const sign = (id: string) => signature(id, secret, domain);
	return {
		sign,
		verifyCapability: (token: string) => verifyCapability(token, secret, domain),
		verify(token: string): string {
			if (!verifyCapability(token, secret, domain)) throw new VoiceError("invalid_token", "录音链接无效，请重新获取。", 403);
			return token.slice(0, 32);
		},
	};
}

export function publicBaseUrl(host?: string, configured = process.env.LH_PUBLIC_BASE_URL): string {
	const value = configured ?? (host ? `http://${host}` : "");
	let url: URL;
	try { url = new URL(value); }
	catch { throw new VoiceError("public_url_missing", "Set LH_PUBLIC_BASE_URL to the recording origin."); }
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (!configured && !loopback) throw new VoiceError("public_url_missing", "Set LH_PUBLIC_BASE_URL for non-loopback recording links.");
	if (!["http:", "https:"].includes(url.protocol) || /^https?:\/\/[^/]*@/.test(url.href) || url.search || url.hash || url.pathname !== "/") {
		throw new VoiceError("invalid_public_url", "LH_PUBLIC_BASE_URL must be an HTTP or HTTPS origin.");
	}
	return url.origin;
}
