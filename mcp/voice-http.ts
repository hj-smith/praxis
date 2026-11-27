import type { IncomingMessage, ServerResponse } from "node:http";
import { BEARER_AUDIO_UPLOAD_ROUTE, CAPABILITY_AUTH_ROUTES, MAX_BYTES, VoiceError } from "./voice-capability.ts";
import type { VoiceService } from "./voice-jobs.ts";
import { recordingPage } from "./voice-page.ts";

export const VOICE_SECURITY_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Permissions-Policy": "microphone=(self), camera=(), geolocation=()", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" };

/** Called before the /mcp Bearer gate. Bearer-only job-id uploads still use that same verifier. */
export async function handleVoiceRequest(req: IncomingMessage, res: ServerResponse, pathname: string, jobs: VoiceService, bearerAuthorized: (scope: "review") => boolean, options: { uploadTimeoutMs?: number } = {}): Promise<boolean> {
	if (!pathname.startsWith("/r/") && !pathname.startsWith("/upload/") && !pathname.startsWith("/audio-jobs/")) return false;
	for (const [key, value] of Object.entries(VOICE_SECURITY_HEADERS)) res.setHeader(key, value);
	const json = (code: number, value: unknown) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(value)); };
	try {
		const route = CAPABILITY_AUTH_ROUTES.find(r => r.method === req.method && r.pattern.test(pathname));
		const bearerRoute = req.method === BEARER_AUDIO_UPLOAD_ROUTE.method && BEARER_AUDIO_UPLOAD_ROUTE.pattern.exec(pathname);
		if (!route && !bearerRoute) { json(404, { error: { code: "not_found", message: "录音页面或请求方式无效。" } }); return true; }
		if (bearerRoute && !bearerAuthorized(BEARER_AUDIO_UPLOAD_ROUTE.scope)) throw new VoiceError("unauthorized", "Upload requires Bearer authorization with review scope.", 401);
		const value = bearerRoute ? bearerRoute[1]! : route!.pattern.exec(pathname)![1]!;
		if (req.method === "GET") {
			const job = jobs.capability(value);
			if (pathname.endsWith("/status")) json(200, jobs.status(job.id));
			else {
				const page = recordingPage(job);
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": page.csp }).end(page.html);
			}
		} else {
			const job = bearerRoute ? jobs.get(value) : jobs.capability(value, true);
			if ((req.headers["content-type"] ?? "").startsWith("multipart/")) throw new VoiceError("raw_body_required", "Send the audio file as the raw request body.", 415);
			if (Number(req.headers["content-length"]) > MAX_BYTES) throw new VoiceError("too_large", "音频不能超过 25 MB。", 413);
			// IncomingMessage streams with backpressure; upload enforces actual bytes independently.
			req.setTimeout(options.uploadTimeoutMs ?? 30_000, () => req.destroy(new VoiceError("upload_timeout", "上传超时，请向学伴获取新的录音链接。", 408)));
			let result;
			try {
				result = req.headers["upload-offset"] !== undefined
					? await jobs.uploadChunk(job, req.iterator({ destroyOnReturn: false }), Number(req.headers["upload-offset"]), Number(req.headers["upload-length"]))
					: await jobs.upload(job, req.iterator({ destroyOnReturn: false }));
			}
			finally { req.setTimeout(0); }
			json(202, result);
		}
	} catch (e) {
		const error = e instanceof VoiceError ? e : new VoiceError("upload_failed", "上传失败，请重新获取录音链接。", 400);
		if (req.method === "POST" && !req.complete) { res.setHeader("Connection", "close"); req.resume(); }
		if (!res.headersSent && !res.destroyed) json(error.httpStatus, { error: { code: error.code, message: error.message } });
	}
	return true;
}
