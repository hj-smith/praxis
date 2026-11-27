/** App-owned review ledger. The evidence and replay response commit atomically together. */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import type { CompanionItem, CompanionLedgerEntry, OfflinePack } from "../core/companion-review.ts";
import { ReviewError } from "../core/companion-review.ts";

const key = (value: string) => createHash("sha256").update(value).digest("hex");
export const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
export const REVIEW_LOCK_STALE_MS = 30000;
interface QueueRecord { created_at: string; item_ids: string[] }
function oldLock(lock: string) {
	try { return Date.now() - fs.statSync(lock).mtimeMs > REVIEW_LOCK_STALE_MS; } catch { return false; }
}
function removeLock(lock: string) {
	for (const name of ["pid", "owner"]) {
		try { fs.unlinkSync(path.join(lock, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	try { fs.rmdirSync(lock); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
/** Recover a dead writer without racing another recovery or stealing a live lock. */
function recoverDeadWriter(lock: string) {
	const recovery = `${lock}.recovery`;
	try { fs.mkdirSync(recovery); } catch {
		if (!oldLock(recovery)) return;
		removeLock(recovery);
		try { fs.mkdirSync(recovery); } catch { return; }
	}
	try {
		let stale = oldLock(lock);
		try {
			const pid = Number(fs.readFileSync(path.join(lock, "pid"), "utf8"));
			if (Number.isSafeInteger(pid) && pid > 0) {
				try { process.kill(pid, 0); } catch (error) { stale ||= (error as NodeJS.ErrnoException).code === "ESRCH"; }
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				stale ||= oldLock(lock);
			}
		}
		if (stale) {
			removeLock(lock);
		}
	} finally { removeLock(recovery); }
}
export class CompanionReviewStore {
	constructor(readonly directory = path.join(PATHS.data, "review")) {}
	private read<T>(file: string, empty: T): T {
		try { return JSON.parse(fs.readFileSync(path.join(this.directory, file), "utf8")) as T; }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty; throw error; }
	}
	private write(file: string, data: unknown) {
		const target = path.join(this.directory, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		writeFileAtomicSync(target, JSON.stringify(data) + "\n");
	}
	entries(): CompanionLedgerEntry[] {
		const ledger = this.read<{ version: number; entries: CompanionLedgerEntry[] }>("events.json", { version: 1, entries: [] });
		if (ledger.version !== 1 || !Array.isArray(ledger.entries)) throw new Error("Unsupported review ledger");
		return ledger.entries;
	}
	savePack(pack: OfflinePack) { this.write(`packs/${key(pack.pack_id)}.json`, pack); }
	pack(packId: string) { return this.read<OfflinePack | null>(`packs/${key(packId)}.json`, null); }
	supersededEvents() { return this.entries().flatMap(entry => entry.superseded ?? []); }
	events() { return this.entries().flatMap((entry) => entry.events); }
	saveQueue(token: string, items: CompanionItem[], now = Date.now()) {
		for (const item of items) this.write(`items/${key(item.item_id)}.json`, item);
		this.write(`queues/${key(token)}.json`, { created_at: new Date(now).toISOString(), item_ids: items.map((item) => item.item_id) });
		this.prune(now);
	}
	queue(token: string, now = Date.now()): QueueRecord {
		const queue = this.read<QueueRecord | null>(`queues/${key(token)}.json`, null);
		// Timestamped tokens preserve an expired response after the queue file is pruned.
		const issued = /^rq_(\d+)_/.exec(token)?.[1];
		const created = queue ? Date.parse(queue.created_at) : issued ? Number(issued) : NaN;
		if (Number.isFinite(created) && now >= created + QUEUE_TTL_MS) {
			this.prune(now); throw new ReviewError("queue_expired", 410);
		}
		if (!queue || !Number.isFinite(created)) throw new ReviewError("unknown_item", 404);
		return queue;
	}
	resolve(token: string, itemId: string, now = Date.now()): CompanionItem {
		const queue = this.queue(token, now);
		const item = this.read<CompanionItem | null>(`items/${key(itemId)}.json`, null);
		if (!queue.item_ids.includes(itemId) || !item || item.item_id !== itemId) throw new ReviewError("unknown_item", 404);
		return item;
	}
	prune(now = Date.now()) {
		const files = (dir: string) => { try { return fs.readdirSync(path.join(this.directory, dir)).filter((file) => /^[a-f0-9]{64}\.json$/.test(file)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; } };
		const activeItems = new Set<string>();
		for (const file of files("queues")) {
			const queue = this.read<QueueRecord>(`queues/${file}`, { created_at: "", item_ids: [] });
			if (now >= Date.parse(queue.created_at) + QUEUE_TTL_MS) fs.unlinkSync(path.join(this.directory, "queues", file));
			else queue.item_ids.forEach((id) => activeItems.add(`${key(id)}.json`));
		}
		for (const file of files("items")) {
			const target = path.join(this.directory, "items", file);
			if (!activeItems.has(file) && now - fs.statSync(target).mtimeMs >= QUEUE_TTL_MS) fs.unlinkSync(target);
		}
	}
	saveResponse(eventId: string, response_text: string, audio_ref?: string) { this.write(`responses/${key(eventId)}.json`, { response_text, ...(audio_ref === undefined ? {} : { audio_ref }) }); }
	async record(eventId: string, build: (entries: CompanionLedgerEntry[]) => CompanionLedgerEntry, item?: { queue_token: string; item_id: string; now: number }) {
		// A committed replay is read-only, including after an interrupted writer left a lock.
		const replay = this.entries().find((entry) => entry.event_id === eventId);
		if (replay) return replay.result;
		return this.locked((assertOwner) => {
			const entries = this.entries();
			const previous = entries.find((entry) => entry.event_id === eventId);
			if (previous) return previous.result;
			if (item) {
				this.queue(item.queue_token, item.now);
				const first = entries.find((entry) => entry.input.queue_token === item.queue_token && entry.input.item_id === item.item_id);
				if (first) return { ...first.result, data: { ...first.result.data, duplicate_item: true as const } };
			}
			const entry = build(entries);
			assertOwner();
			this.write("events.json", { version: 1, entries: [...entries, entry] });
			return entry.result;

		});
	}
	async recordMany<T>(build: (entries: CompanionLedgerEntry[]) => { added: CompanionLedgerEntry[]; output: T }) {
  return this.locked((assertOwner) => {
   const entries = this.entries(), { added, output } = build(entries);
   if (added.length) { assertOwner(); this.write("events.json", { version: 1, entries: [...entries, ...added] }); }
   return output;
  });
 }
 private async locked<T>(fn: (assertOwner: () => void) => T): Promise<T> {
		fs.mkdirSync(this.directory, { recursive: true });
		const lock = path.join(this.directory, "events.lock");
		const owner = randomUUID();
		const deadline = Date.now() + 1500;
		for (;;) {
			try { fs.mkdirSync(lock); break; }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw new ReviewError("busy", 503, true);
				recoverDeadWriter(lock);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		}
		try {
			fs.writeFileSync(path.join(lock, "pid"), String(process.pid));
			fs.writeFileSync(path.join(lock, "owner"), owner);
   return fn(() => { if (fs.readFileSync(path.join(lock, "owner"), "utf8") !== owner) throw new ReviewError("busy", 503, true); });
		} finally {
			try { if (fs.readFileSync(path.join(lock, "owner"), "utf8") === owner) removeLock(lock); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
	}
}
export const companionReviewStore = new CompanionReviewStore();
