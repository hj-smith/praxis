/** App-owned review ledger. The evidence and replay response commit atomically together. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import type { CompanionItem, CompanionLedgerEntry, OfflinePack } from "../core/companion-review.ts";
import { ReviewError } from "../core/companion-review.ts";
import { acquireLease } from "./lease-lock.ts";

const key = (value: string) => createHash("sha256").update(value).digest("hex");
export const REVIEW_LOCK_STALE_MS = 30000;
interface QueueRecord { created_at: string; item_ids: string[] }
interface ReviewLedger { version: number; entries: CompanionLedgerEntry[] }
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
	private ledger(): ReviewLedger {
		const ledger = this.read<ReviewLedger>("events.json", { version: 1, entries: [] });
		if (!Number.isInteger(ledger.version) || ledger.version < 1 || !Array.isArray(ledger.entries)) throw new Error("Unsupported review ledger");
		return ledger;
	}
	entries(): CompanionLedgerEntry[] { return this.ledger().entries; }
	savePack(pack: OfflinePack) { this.write(`packs/${key(pack.pack_id)}.json`, pack); }
	pack(packId: string) { return this.read<OfflinePack | null>(`packs/${key(packId)}.json`, null); }
	supersededEvents() { return this.entries().flatMap(entry => entry.superseded ?? []); }
	events() { return this.entries().flatMap((entry) => entry.events); }
	saveQueue(token: string, items: CompanionItem[], now = Date.now()) {
		for (const item of items) this.write(`items/${key(item.item_id)}.json`, item);
		this.write(`queues/${key(token)}.json`, { created_at: new Date(now).toISOString(), item_ids: items.map((item) => item.item_id) });
	}
	queue(token: string): QueueRecord {
		const queue = this.read<QueueRecord | null>(`queues/${key(token)}.json`, null);
		if (!queue || !Number.isFinite(Date.parse(queue.created_at))) throw new ReviewError("unknown_item", 404);
		return queue;
	}
	savedItem(itemId: string) {
		return this.read<CompanionItem | null>(`items/${key(itemId)}.json`, null);
	}
	resolve(token: string, itemId: string): CompanionItem {
		const queue = this.queue(token);
		const item = this.savedItem(itemId);
		if (!queue.item_ids.includes(itemId) || !item || item.item_id !== itemId) throw new ReviewError("unknown_item", 404);
		return item;
	}
	saveResponse(eventId: string, response_text: string, audio_ref?: string) { this.write(`responses/${key(eventId)}.json`, { response_text, ...(audio_ref === undefined ? {} : { audio_ref }) }); }
	async record(eventId: string, build: (entries: CompanionLedgerEntry[]) => CompanionLedgerEntry, item?: { queue_token: string; item_id: string }) {
		// A committed replay is read-only, including after an interrupted writer left a lock.
		const replay = this.entries().find((entry) => entry.event_id === eventId);
		if (replay) return replay.result;
		return this.locked((assertOwner) => {
			const ledger = this.ledger();
			const { entries } = ledger;
			const previous = entries.find((entry) => entry.event_id === eventId);
			if (previous) return previous.result;
			if (item) {
				this.queue(item.queue_token);
				const first = entries.find((entry) => entry.input.queue_token === item.queue_token && entry.input.item_id === item.item_id);
				if (first) return { ...first.result, data: { ...first.result.data, duplicate_item: true as const } };
			}
			const entry = build(entries);
			assertOwner();
			this.write("events.json", { ...ledger, entries: [...entries, entry] });
			return entry.result;

		});
	}
	async correct(eventId: string, build: (original: CompanionLedgerEntry, entries: CompanionLedgerEntry[]) => CompanionLedgerEntry) {
		return this.locked((assertOwner) => {
			const ledger = this.ledger();
			const { entries } = ledger;
			const index = entries.findIndex((entry) => entry.event_id === eventId);
			if (index === -1) throw new ReviewError("unknown_event", 404);
			const entry = build(entries[index]!, entries);
			entries[index] = entry;
			assertOwner();
			this.write("events.json", ledger);
			return entry.result;
		});
	}
	async recordMany<T>(build: (entries: CompanionLedgerEntry[]) => { added: CompanionLedgerEntry[]; output: T }) {
  return this.locked((assertOwner) => {
   const ledger = this.ledger();
   const { added, output } = build(ledger.entries);
   if (added.length) { assertOwner(); this.write("events.json", { ...ledger, entries: [...ledger.entries, ...added] }); }
   return output;
  });
 }
 private async locked<T>(fn: (assertOwner: () => void) => T): Promise<T> {
		fs.mkdirSync(this.directory, { recursive: true });
		const lease = await acquireLease(path.join(this.directory, "events.lease"), REVIEW_LOCK_STALE_MS);
		try { return fn(lease.assertOwned); }
		finally { lease.release(); }
	}
}
export const companionReviewStore = new CompanionReviewStore();
