import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";

interface Entry { created?: number; fingerprint: string; expires: number; charged?: boolean; session_id?: string }
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key, value]) => ["mode", "topic", "target_language", "native_language", "review_group"].includes(key) && value !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, canonical(value)]));
	return typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ") : value;
}
export class StartRequests {
	private queue: Promise<unknown> = Promise.resolve();
	private running = new Map<string, Promise<unknown>>();
	constructor(readonly dir: string, readonly clock = Date.now) {}
	automaticEvent(owner: string, args: Record<string, unknown>, now = this.clock()) {
  const normalized = canonical(args);
  const fingerprint = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
  const bucket = Math.floor(now / 60000);
  const event = (index: number) => `auto:${index}:${fingerprint}`;
  for (const index of [bucket, bucket - 1]) {
   try { const entry: Entry = JSON.parse(readFileSync(path.join(this.dir, this.key(owner, { event_id: event(index) })), "utf8")); if (entry.created !== undefined && now >= entry.created && now - entry.created < 60000) return event(index); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return event(bucket);
 }
 private key(owner: string, args: Record<string, unknown>) { return createHash("sha256").update(JSON.stringify([owner, args.event_id])).digest("hex"); }
	private read(owner: string, args: Record<string, unknown>): Entry {
		mkdirSync(this.dir, { recursive: true });
		const fingerprint = createHash("sha256").update(JSON.stringify(canonical(args))).digest("hex");
		let entry: Entry;
		try { entry = JSON.parse(readFileSync(path.join(this.dir, this.key(owner, args)), "utf8")); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; entry = { fingerprint, expires: 0 }; }
		if (entry.expires < this.clock()) entry = { fingerprint, created: this.clock(), expires: this.clock() + 7 * 86400000 };
		if (entry.fingerprint !== fingerprint) throw Object.assign(new Error("event_id input conflict"), { status: 409, cause: "event_conflict" });
		return entry;
	}
	private save(owner: string, args: Record<string, unknown>, entry: Entry) {
		const file = path.join(this.dir, this.key(owner, args)), temp = `${file}.${randomUUID()}.tmp`;
		writeFileSync(temp, JSON.stringify(entry), { flag: "wx", mode: 0o600 }); renameSync(temp, file);
	}
	charge(owner: string, args: Record<string, unknown>, take: () => Promise<number>): Promise<number> {
		const work = this.queue.then(async () => {
			const entry = this.read(owner, args); if (entry.charged) return 0;
			const retry = await take(); if (!retry) { entry.charged = true; this.save(owner, args, entry); } return retry;
		}); this.queue = work.catch(() => {}); return work;
	}
	execute<T>(owner: string, args: Record<string, unknown>, work: (identified: (id: string) => void) => Promise<T>, recover: (id: string) => Promise<T>): Promise<T> {
		const key = this.key(owner, args), entry = this.read(owner, args);
		if (entry.session_id) return recover(entry.session_id);
		const running = this.running.get(key); if (running) return running as Promise<T>;
		const promise = work(id => { entry.session_id = id; this.save(owner, args, entry); });
		this.running.set(key, promise); void promise.finally(() => this.running.delete(key)).catch(() => {}); return promise;
	}
}
