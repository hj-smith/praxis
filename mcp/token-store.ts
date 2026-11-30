import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";

export type Scope = "read" | "review" | "full";
export interface TokenRecord {
	name: string; scope: Scope; hash: string; created_at: string; expires_at?: string; disabled: boolean;
}
export interface Identity { name: string; scope: Scope; key: string }
export function tokenPaths(env = process.env) {
	const legacy = env.LH_MCP_TOKEN_FILE ?? path.join(os.homedir(), ".learnharness-mcp", "token");
	const store = env.LH_MCP_TOKENS_FILE ?? path.join(path.dirname(legacy), "tokens.json");
	return { legacy, store };
}
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export function verifyHash(token: string, hash: string): boolean {
	return /^[a-f0-9]{64}$/.test(hash) && timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(hash, "hex"));
}
export async function readOptional(file: string): Promise<string | undefined> {
	try { return await readFile(file, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
export const tokenId = (record: TokenRecord) => hashToken(record.hash);
const validName = (name: string) => /^[\p{L}\p{N}_-]{1,64}$/u.test(name) && name !== "legacy";
export async function renameWithRetry(from: string, to: string, move = rename) {
	for (let attempt = 0; ; attempt++) {
		try { await move(from, to); return; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM" || attempt >= 4) throw error;
			await delay(20 * (attempt + 1));
		}
	}
}
export async function writePrivateJson(file: string, value: unknown) {
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		await renameWithRetry(temp, file);
	} finally { await unlink(temp).catch(() => {}); }
}
export async function readTokens(file: string): Promise<TokenRecord[]> {
	const raw = await readOptional(file);
	if (raw === undefined) return [];
	let records: unknown;
	try { records = JSON.parse(raw); } catch { throw new Error("Invalid token store JSON"); }
	if (!Array.isArray(records)) throw new Error("Invalid token store");
	const hashes = new Set<string>();
	for (const r of records) {
		if (!r || typeof r.name !== "string" || !validName(r.name)
			|| !["read", "review", "full"].includes(r.scope) || !/^[a-f0-9]{64}$/.test(r.hash)
			|| typeof r.created_at !== "string" || !Number.isFinite(Date.parse(r.created_at))
			|| typeof r.disabled !== "boolean" || (r.expires_at !== undefined && (typeof r.expires_at !== "string" || !Number.isFinite(Date.parse(r.expires_at))))
			|| hashes.has(r.hash)) throw new Error("Invalid token store");
		hashes.add(r.hash);
	}
	return records as TokenRecord[];
}
export class TokenStore {
	constructor(readonly file: string, readonly legacyFile: string, readonly disableLegacy = false) {}
	async authenticate(header: string | undefined, now = Date.now()): Promise<Identity | undefined> {
		const token = /^Bearer\s+([^\s]+)$/i.exec(header?.trim() ?? "")?.[1];
		if (!token || token.length > 4096) return;
		const records = await readTokens(this.file); // Fail closed on corrupt/unreadable store; no legacy downgrade.
		let matched: Identity | undefined;
		for (const r of records) {
			const matches = verifyHash(token, r.hash);
			if (matches && !r.disabled && (!r.expires_at || Date.parse(r.expires_at) > now)) matched = { name: r.name, scope: r.scope, key: r.hash };
		}
		if (matched) return matched;
		if (!this.disableLegacy) {
			const legacy = (await readOptional(this.legacyFile))?.trim();
			if (legacy && legacy.length >= 32 && verifyHash(token, hashToken(legacy))) return { name: "legacy", scope: "full", key: hashToken(legacy) };
		}
	}
	async create(name: string, scope: Scope, expires_at?: string) {
		if (!validName(name)) throw new Error("Invalid or reserved name");
		if (!["read", "review", "full"].includes(scope)) throw new Error("Invalid scope");
		if (expires_at && (!Number.isFinite(Date.parse(expires_at)) || Date.parse(expires_at) <= Date.now())) throw new Error("Expiry must be a future ISO timestamp");
		const records = await readTokens(this.file);
		const token = randomBytes(32).toString("base64url");
		records.push({ name, scope, hash: hashToken(token), created_at: new Date().toISOString(), ...(expires_at ? { expires_at } : {}), disabled: false });
		await writePrivateJson(this.file, records);
		return token;
	}
	async change(selector: string | { id: string }, action: "disable" | "delete") {
		const records = await readTokens(this.file);
		const matches = typeof selector === "string"
			? records.filter(record => record.name === selector)
			: records.filter(record => tokenId(record) === selector.id);
		if (matches.length === 0) throw new Error("Token not found");
		if (matches.length > 1) throw new Error("Use the token id shown by list to select a token with this name");
		const record = matches[0]!;
		if (action === "delete") records.splice(records.indexOf(record), 1);
		else record.disabled = true;
		await writePrivateJson(this.file, records);
	}
}
