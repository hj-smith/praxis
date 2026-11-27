import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { positiveCaptureSetting } from "../core/capture-settings.ts";
import { acquireLease, LeaseBusy } from "./lease-lock.ts";
import { PATHS } from "../../config.ts";
import { captureSchema, teachingFlagSchema, type CaptureInput, type TeachingFlagInput, type TeachingPriorities, type InboxItem, type TeachingTicket, type InboxOrganization } from "../core/capture.ts";
import { CaptureError, sha, validateAttachment } from "./capture-validation.ts";
export { CaptureError } from "./capture-validation.ts";

interface Event { key: string; fingerprint: string; id: string; expires: number }
interface Entry { type: "inbox" | "ticket"; item: InboxItem | TeachingTicket; owner: string; event?: Event }
export function createCaptureStore(dataDir: string, env: NodeJS.ProcessEnv = process.env, clock = Date.now, freeSpace = (root: string) => { const fs = statfsSync(root); return fs.bavail * fs.bsize; }) {
 const root = path.resolve(dataDir);
 const positive = (key: string, fallback: number) => positiveCaptureSetting(env, key, fallback);
 const blobCap = positive("LH_CAPTURE_BLOB_MAX_BYTES", 100 * 1024 ** 3);
 const minFree = positive("LH_CAPTURE_MIN_FREE_BYTES", 5 * 1024 ** 3);
 const staleMs = positive("LH_CAPTURE_LOCK_STALE_SECONDS", 30) * 1000;
 let diskCache: { at: number; free: number } | undefined;
 let fence: (() => void) | undefined;
 const ttl = positive("LH_CAPTURE_EVENT_TTL_DAYS", 7) * 86400000;
 const ticketTtl = positive("LH_CAPTURE_TICKET_TTL_DAYS", 14) * 86400000;
 const maxTickets = positive("LH_CAPTURE_MAX_ACTIVE_TICKETS", 100);
 const perTokenTickets = positive("LH_CAPTURE_MAX_TOKEN_TICKETS", 20);
 const inbox = new Map<string, InboxItem>(), tickets = new Map<string, TeachingTicket>();
 const events = new Map<string, Event>(), owners = new Map<string, string>();
 let loadedSize = -1, blobBytes = 0, needsNewline = false;
 function inside(...segments: string[]) {
  mkdirSync(root, { recursive: true }); const realRoot = realpathSync(root); let current = root;
  for (const segment of segments) { current = path.join(current, segment); if (existsSync(current)) { const relative = path.relative(realRoot, realpathSync(current)); if (relative.startsWith("..") || path.isAbsolute(relative)) throw new CaptureError("Capture path escapes data directory"); } }
  return current;
 }
 function apply(entry: Entry) {
  const id = entry.type === "inbox" ? (entry.item as InboxItem).inbox_id : (entry.item as TeachingTicket).ticket_id;
  if (entry.type === "inbox") inbox.set(id, entry.item as InboxItem); else tickets.set(id, entry.item as TeachingTicket);
  owners.set(id, entry.owner);
  if (entry.event && entry.event.expires > clock()) events.set(entry.event.key, entry.event);
 }
 function append(entry: Entry) {
  const line = (needsNewline ? "\n" : "") + JSON.stringify(entry) + "\n";
  const journal = inside("capture", "items.jsonl");
  fence?.();
  appendFileSync(journal, line, { mode: 0o600 });
  needsNewline = false;
  loadedSize += Buffer.byteLength(line); apply(entry);
 }
 function load() {
  mkdirSync(inside("capture"), { recursive: true });
  const journal = inside("capture", "items.jsonl");
  const size = existsSync(journal) ? statSync(journal).size : 0;
  if (size === loadedSize) return;
  inbox.clear(); tickets.clear(); events.clear(); owners.clear();
  const raw = size ? readFileSync(journal, "utf8") : "";
  needsNewline = !!raw && !raw.endsWith("\n");
  let corrupt = false;
  for (const line of raw.split("\n")) if (line.trim()) {
   let entry: Entry;
   try { entry = JSON.parse(line); } catch { corrupt = true; continue; }
   apply(entry);
  }
  if (corrupt) console.warn("Capture journal: skipped unparsable lines");
  loadedSize = size;
  const legacy = inside("capture", "state.json");
  if (existsSync(legacy)) {
   const state = JSON.parse(readFileSync(legacy, "utf8")) as TeachingPriorities;
   for (const item of state.inbox) if (!inbox.has(item.inbox_id)) append({ type: "inbox", item: { ...item, status: "open" }, owner: "legacy" });
   for (const item of state.needsTeaching) if (!tickets.has(item.ticket_id)) append({ type: "ticket", item: { ...item, status: "open" }, owner: "legacy" });
   renameSync(legacy, inside("capture", "state.migrated.json"));
  }
  const blobs = inside("capture", "blobs");
  blobBytes = existsSync(blobs) ? readdirSync(blobs).reduce((sum, name) => sum + statSync(inside("capture", "blobs", name)).size, 0) : 0;
 }
 function transaction<T>(fn: () => T): T {
  mkdirSync(inside("capture"), { recursive: true }); const lock = inside("capture", "write.lock");
  let lease: ReturnType<typeof acquireLease>;
  try { lease = acquireLease(lock, staleMs, clock); } catch (error) { if (error instanceof LeaseBusy) throw new CaptureError("Capture store busy; retry", 503, "store_busy"); throw error; }
  try { lease.assertOwned(); fence = lease.assertOwned; load(); return fn(); } finally { fence = undefined; lease.release(); }
 }
 function prior(operation: string, owner: string, eventId: string | undefined, fingerprint: string) {
  for (const [expiredKey, event] of events) { if (event.expires > clock()) break; events.delete(expiredKey); }
  const key = sha(JSON.stringify([operation, owner, eventId]));
  const previous = eventId ? events.get(key) : undefined;
  if (previous && previous.expires <= clock()) { events.delete(key); return { key }; }
  if (previous && previous.fingerprint !== fingerprint) throw new CaptureError("event_id already used with different input", 409, "event_conflict");
  return { key, previous };
 }
 function reconcile(covered: ReadonlyMap<string, number> = new Map(), now = clock()) {
  for (const ticket of tickets.values()) {
   if (ticket.status && ticket.status !== "open") continue;
   const born = Date.parse(ticket.created_at);
   const resolved = ticket.prop_ids.filter(id => ticket.resolved_prop_ids?.includes(id) || (covered.get(id) ?? 0) > born);
   const status = now - born >= ticketTtl ? "expired" : resolved.length === ticket.prop_ids.length ? "resolved" : "open";
   if (status !== (ticket.status ?? "open") || resolved.length !== (ticket.resolved_prop_ids?.length ?? 0)) append({ type: "ticket", item: { ...ticket, status, resolved_prop_ids: resolved }, owner: owners.get(ticket.ticket_id)! });
  }
 }
 function organization(): InboxOrganization {
  const file = inside("capture", "organization.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as InboxOrganization : { clusters: [] };
 }
 function saveOrganization(value: InboxOrganization) {
  const file = inside("capture", "organization.json"), temp = inside("capture", `${randomUUID()}.tmp`);
  const raw = JSON.stringify(value); fence?.();
  writeFileSync(temp, raw, { mode: 0o600, flag: "wx" }); fence?.(); renameSync(temp, file);
 }
 return {
  organizerLockPath() { mkdirSync(inside("capture"), { recursive: true }); return inside("capture", "organizer.lock"); },
  readOrganization: organization,
  reserveSummaryCall(limit: number, assertLease: () => void, now = clock()) {
   return transaction(() => { assertLease(); const value = organization(), day = new Date(now).toISOString().slice(0, 10);
    const usage = value.summary_usage?.day === day ? value.summary_usage : { day, calls: 0 };
    if (usage.calls >= limit) return false;
    saveOrganization({ ...value, summary_usage: { day, calls: usage.calls + 1 } }); return true;
   });
  },
  commitOrganization(value: InboxOrganization, processed: Set<string>, duplicates: Map<string, string>, assertLease: () => void) {
   transaction(() => { assertLease(); const latest = organization(); saveOrganization({ ...value, summary_usage: latest.summary_usage });
    const membership = new Map(value.clusters.flatMap(cluster => cluster.item_ids.map(id => [id, cluster.cluster_id] as const)));
    for (const id of processed) { const item = inbox.get(id); if (!item || item.status === "resolved") continue;
     const cluster_id = membership.get(id), duplicate_of = duplicates.get(id);
     if (item.processed_at && item.cluster_id === cluster_id && item.duplicate_of === duplicate_of) continue;
     assertLease(); append({ type: "inbox", item: { ...item, processed_at: new Date(clock()).toISOString(), cluster_id, duplicate_of }, owner: owners.get(id)! });
    }
   });
  },
  readPriorities(): TeachingPriorities { load(); if ([...tickets.values()].some(item => (!item.status || item.status === "open") && clock() - Date.parse(item.created_at) >= ticketTtl)) transaction(() => reconcile()); return { inbox: [...inbox.values()].filter(item => !item.status || item.status === "open"), needsTeaching: [...tickets.values()].filter(item => !item.status || item.status === "open") }; },
  reconcile(covered: ReadonlyMap<string, number>, now = clock()) { load(); if ([...tickets.values()].some(item => !item.status || item.status === "open")) transaction(() => reconcile(covered, now)); },
  closeInbox(id: string) { transaction(() => { const item = inbox.get(id); if (item) append({ type: "inbox", item: { ...item, status: "resolved" }, owner: owners.get(id)! }); }); },
  capture(raw: CaptureInput, owner = "local"): InboxItem {
   const parsed = captureSchema.safeParse(raw);
   if (!parsed.success) throw new CaptureError("Invalid capture input", parsed.error.issues.some(issue => issue.code === "too_big" && issue.path.includes("base64")) ? 413 : 400);
   const input = parsed.data; const attachment = input.attachment ? validateAttachment(input.attachment) : undefined;
   const { attachment: _encoded, ...metadata } = input;
   const fingerprint = sha(JSON.stringify({ ...metadata, attachment: attachment?.metadata }));
   return transaction(() => {
    const { key, previous } = prior("capture", owner, input.event_id, fingerprint);
    if (previous) return inbox.get(previous.id)!;
    if (attachment) {
     mkdirSync(inside("capture", "blobs"), { recursive: true });
     const blob = inside("capture", "blobs", attachment.metadata.sha256);
     if (!existsSync(blob)) {
      blobBytes = readdirSync(inside("capture", "blobs")).reduce((sum, name) => sum + statSync(inside("capture", "blobs", name)).size, 0);
      if (blobBytes + attachment.bytes.length > blobCap) throw new CaptureError("Blob-store quota exceeded", 507, "quota_exceeded");
      if (!diskCache || clock() - diskCache.at >= 5000) diskCache = { at: clock(), free: freeSpace(root) };
      if (diskCache.free - attachment.bytes.length < minFree) throw new CaptureError("Data drive has insufficient free space", 507, "disk_low");
      fence?.();
      writeFileSync(blob, attachment.bytes, { mode: 0o600, flag: "wx" }); blobBytes += attachment.bytes.length; diskCache.free -= attachment.bytes.length;
     }
    }
    const item: InboxItem = { ...metadata, inbox_id: randomUUID(), created_at: new Date(clock()).toISOString(), status: "open", source: input.url || attachment ? "share" : "capture", ...(input.url ? { fetch_status: "pending" } : {}), ...(attachment ? { attachment: attachment.metadata } : {}) };
    append({ type: "inbox", item, owner, ...(input.event_id ? { event: { key, fingerprint, id: item.inbox_id, expires: clock() + ttl } } : {}) }); return item;
   });
  },
  flag(raw: TeachingFlagInput, knownIds: ReadonlySet<string>, owner = "local"): TeachingTicket {
   const parsed = teachingFlagSchema.safeParse(raw); if (!parsed.success) throw new CaptureError("Invalid teaching flag input");
   const input = { ...parsed.data, prop_ids: [...new Set(parsed.data.prop_ids)].sort() }; const fingerprint = sha(JSON.stringify(input));
   return transaction(() => {
    const { key, previous } = prior("flag", owner, input.event_id, fingerprint); if (previous) return tickets.get(previous.id)!;
    if (input.prop_ids.some(id => !knownIds.has(id))) throw new CaptureError("Unknown proposition id", 404);
    reconcile(); const active = [...tickets.values()].filter(item => !item.status || item.status === "open");
    if (active.length >= maxTickets || active.filter(item => owners.get(item.ticket_id) === owner).length >= perTokenTickets) throw new CaptureError("Active teaching-ticket quota exceeded", 429, "quota_exceeded");
    const item: TeachingTicket = { ...input, ticket_id: randomUUID(), created_at: new Date(clock()).toISOString(), status: "open" };
    append({ type: "ticket", item, owner, ...(input.event_id ? { event: { key, fingerprint, id: item.ticket_id, expires: clock() + ttl } } : {}) }); return item;
   });
  },
 };
}
export const captureStore = createCaptureStore(PATHS.data);
