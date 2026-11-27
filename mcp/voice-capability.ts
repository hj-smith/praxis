import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const UPLOAD_TTL_MS = 60 * 60_000;
export const RESULT_GRACE_MS = 10 * 60_000;
export const MAX_BYTES = 25 * 1024 * 1024;
export const MAX_DURATION_S = 600;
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
/** Pure signature check: no filesystem, clock, job lookup, or bucket allocation. */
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
	try { url = new URL(value); } catch { throw new VoiceError("public_url_missing", "Set LH_PUBLIC_BASE_URL to the public HTTPS origin."); }
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (!configured && !loopback) throw new VoiceError("public_url_missing", "Set LH_PUBLIC_BASE_URL for non-loopback recording links.");
	if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || /^https?:\/\/[^/]*@/.test(url.href) || url.search || url.hash || url.pathname !== "/") {
		throw new VoiceError("invalid_public_url", "LH_PUBLIC_BASE_URL must be an HTTPS origin (HTTP allowed only on loopback for tests).");
	}
	return url.origin;
}

export function audioFormat(bytes: Buffer): string {
	if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "webm";
	if (bytes.toString("ascii", 0, 4) === "OggS") return "ogg";
	if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") return "wav";
	if (bytes.toString("ascii", 4, 8) === "ftyp" && bytes.length >= 12) return "mp4";
	let frame = 0;
	if (bytes.toString("ascii", 0, 3) === "ID3") {
		if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3]!) || bytes.subarray(6, 10).some(b => b >= 128)) throw new VoiceError("invalid_audio", "Invalid MP3 ID3 header.", 415);
		frame = 10 + bytes.subarray(6, 10).reduce((n, b) => n * 128 + b, 0) + (bytes[3] === 4 && (bytes[5]! & 0x10) ? 10 : 0);
	}
	const b1 = bytes[frame + 1] ?? 0, b2 = bytes[frame + 2] ?? 0, b3 = bytes[frame + 3] ?? 0;
	// MPEG Layer III, non-reserved version/bitrate/sample-rate/emphasis.
	if (bytes.length >= frame + 4 && bytes[frame] === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 6) === 2 && (b2 >> 4) > 0 && (b2 >> 4) < 15 && (b2 & 0x0c) !== 0x0c && (b3 & 3) !== 2) return "mp3";
	throw new VoiceError("invalid_audio", "不支持的音频文件，请选择 WebM、Ogg、MP4/M4A、WAV 或 MP3。", 415);
}

/** Never log capabilities, query strings, or arbitrary caller-controlled paths. */
export function safeVoiceLogPath(pathname: string): string {
	return pathname.startsWith("/r/") ? "/r/[capability]" : pathname.startsWith("/upload/") ? "/upload/[redacted]" : pathname.startsWith("/audio-jobs/") ? "/audio-jobs/[redacted]/upload" : pathname === "/mcp" ? "/mcp" : "/[unknown]";
}
