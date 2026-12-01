import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";

interface Entry { fingerprint: string; expires: number; session_id?: string }
const START_RETRY_WINDOW_MS = 7 * 86_400_000;

function canonical(args: Record<string, unknown>) {
	return Object.fromEntries(Object.entries(args)
		.filter(([key, value]) => ["mode", "topic", "target_language", "native_language", "review_group"].includes(key) && value !== undefined)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => [key, typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ") : value]));
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class StartRequests {
	private running = new Map<string, Promise<unknown>>();
	constructor(readonly dir: string, readonly clock = Date.now) {}

	private read(key: string): Entry | undefined {
		try { return JSON.parse(readFileSync(path.join(this.dir, key), "utf8")) as Entry; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}

	private save(key: string, entry: Entry) {
		mkdirSync(this.dir, { recursive: true });
		writeFileAtomicSync(path.join(this.dir, key), JSON.stringify(entry), { mode: 0o600 });
	}

	execute<T>(owner: string, args: Record<string, unknown>, work: (identified: (id: string) => void) => Promise<T>, recover: (id: string) => Promise<T>): Promise<T> {
		if (args.event_id === undefined) return work(() => {});
		const fingerprint = hash(canonical(args));
		const key = hash([owner, args.event_id, fingerprint]);
		// Previous versions used one file per owner/event, regardless of content.
		const entry = this.read(key) ?? this.read(hash([owner, args.event_id]));
		const now = this.clock();
		if (entry?.session_id && entry.fingerprint === fingerprint && entry.expires >= now) return recover(entry.session_id);
		const running = this.running.get(key);
		if (running) return running as Promise<T>;
		const promise = work(session_id => this.save(key, { fingerprint, session_id, expires: now + START_RETRY_WINDOW_MS }));
		this.running.set(key, promise);
		void promise.finally(() => this.running.delete(key)).catch(() => {});
		return promise;
	}
}
