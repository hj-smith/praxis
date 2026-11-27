import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import path from "node:path";

export class CaptureQuotaError extends Error {
	constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}
/** One MCP process owns reservations. Persist before dispatch; uncertain requests
 * remain charged and identical event retries reuse their reservation. A reservation
 * returns a one-shot refund; replays return a no-op so rejections cannot refund
 * bytes charged for an earlier successful request. */
export class CaptureByteBudget {
	constructor(readonly dir: string, readonly limit = 1024 ** 3) {
		if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid LH_CAPTURE_DAILY_BYTES");
	}
	reserve(owner: string, bytes: number, eventId?: string, fingerprint = "", now = Date.now()) {
		mkdirSync(this.dir, { recursive: true });
		const file = path.join(this.dir, createHash("sha256").update(owner).digest("hex") + ".json");
		const day = new Date(now).toISOString().slice(0, 10);
		let state: { day: string; used: number; events: Record<string, string> };
		try { state = JSON.parse(readFileSync(file, "utf8")); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; state = { day, used: 0, events: {} }; }
		if (state.day !== day) state = { day, used: 0, events: {} };
		const key = eventId ? createHash("sha256").update(eventId).digest("hex") : undefined;
		if (key && Object.hasOwn(state.events, key)) {
			if (state.events[key] !== fingerprint) throw new CaptureQuotaError("event_id input conflict", 409, "event_conflict");
			return () => {};
		}
		if (state.used + bytes > this.limit) throw new CaptureQuotaError("Daily attachment byte quota exceeded", 429, "quota_exceeded");
		state.used += bytes; if (key) state.events[key] = fingerprint;
		const temp = `${file}.${randomUUID()}.tmp`; writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" }); renameSync(temp, file);
		let refunded = false;
		return () => {
			if (refunded) return;
			const current: typeof state = JSON.parse(readFileSync(file, "utf8"));
			if (current.day !== day) return;
			if (key && current.events[key] !== fingerprint) return;
			current.used = Math.max(0, current.used - bytes);
			if (key) delete current.events[key];
			const temp = `${file}.${randomUUID()}.tmp`;
			writeFileSync(temp, JSON.stringify(current), { mode: 0o600, flag: "wx" }); renameSync(temp, file);
			refunded = true;
		};
	}
}
