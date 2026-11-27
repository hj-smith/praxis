import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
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
export async function privateDirectory(dir: string) {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	// Do not change ACLs on existing shared/profile directories. Each file has its own ACL.
}
const execFileAsync = promisify(execFile);
let accountName: Promise<string> | undefined;
export async function restrictFile(file: string, directory = false) {
	if (process.platform === "win32") {
		accountName ??= execFileAsync("whoami.exe", [], { encoding: "utf8", windowsHide: true }).then((r) => r.stdout.trim());
		try {
			const account = await accountName;
			await execFileAsync("icacls.exe", [file, "/inheritance:r", "/grant:r", `${account}:${directory ? "(OI)(CI)" : ""}(F)`], { windowsHide: true });
		} catch { throw new Error("Unable to restrict private file permissions"); }
	} else await chmod(file, directory ? 0o700 : 0o600);
}
const preparedDirectories = new Map<string, Promise<void>>();
export async function renameWithRetry(from: string, to: string, move = rename) {
	for (let attempt = 0; ; attempt++) {
		try { await move(from, to); return; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM" || attempt >= 4) throw error;
			await delay(20 * (attempt + 1));
		}
	}
}
export async function writePrivateJson(file: string, value: unknown, options: { warnOnExistingAclFailure?: boolean } = {}) {
	await privateDirectory(path.dirname(file));
	// Rename preserves the staging file's ACL. A private staging directory gives
	// every replacement an inherited private ACL without spawning icacls per write.
	const directory = `${file}.private`;
	let prepared = preparedDirectories.get(directory);
	if (!prepared) {
		prepared = (async () => {
			await privateDirectory(directory);
			try { await restrictFile(directory, true); }
			catch (error) {
				if (!options.warnOnExistingAclFailure || !await stat(file).then(() => true, () => false)) throw error;
				console.error("MCP private staging ACL refresh failed; continuing quota writes with unverified staging permissions");
			}
		})();
		preparedDirectories.set(directory, prepared);
		prepared.catch(() => preparedDirectories.delete(directory));
	}
	await prepared;
	const creating = !await stat(file).then(() => true, () => false);
	const temp = path.join(directory, `${randomBytes(8).toString("hex")}.tmp`);
	try {
		await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		await renameWithRetry(temp, file);
		// Protect the initial destination itself against later parent ACL propagation.
		// Later replacements still inherit the protected staging directory's ACL.
		if (creating) await restrictFile(file);
	} finally { await unlink(temp).catch(() => {}); }
}
export async function readTokens(file: string): Promise<TokenRecord[]> {
	const raw = await readOptional(file);
	if (raw === undefined) return [];
	let records: unknown;
	try { records = JSON.parse(raw); } catch { throw new Error("Invalid token store JSON"); }
	if (!Array.isArray(records)) throw new Error("Invalid token store");
	const names = new Set<string>();
	const hashes = new Set<string>();
	for (const r of records) {
		if (!r || typeof r.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.name) || r.name === "legacy"
			|| !["read", "review", "full"].includes(r.scope) || !/^[a-f0-9]{64}$/.test(r.hash)
			|| typeof r.created_at !== "string" || !Number.isFinite(Date.parse(r.created_at))
			|| typeof r.disabled !== "boolean" || (r.expires_at !== undefined && (typeof r.expires_at !== "string" || !Number.isFinite(Date.parse(r.expires_at))))
			|| names.has(r.name) || hashes.has(r.hash)) throw new Error("Invalid token store");
		names.add(r.name); hashes.add(r.hash);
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
		if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name === "legacy") throw new Error("Invalid or reserved name");
		if (!["read", "review", "full"].includes(scope)) throw new Error("Invalid scope");
		if (expires_at && (!Number.isFinite(Date.parse(expires_at)) || Date.parse(expires_at) <= Date.now())) throw new Error("Expiry must be a future ISO timestamp");
		return this.mutate(async (records) => {
			if (records.some((r) => r.name === name)) throw new Error("Token name already exists");
			const token = randomBytes(32).toString("base64url");
			records.push({ name, scope, hash: hashToken(token), created_at: new Date().toISOString(), ...(expires_at ? { expires_at } : {}), disabled: false });
			return token;
		});
	}
	async change(name: string, action: "disable" | "delete") {
		await this.mutate(async (records) => {
			const index = records.findIndex((r) => r.name === name);
			if (index < 0) throw new Error("Token name not found");
			if (action === "delete") records.splice(index, 1); else records[index]!.disabled = true;
		});
	}
	private async mutate<T>(fn: (records: TokenRecord[]) => Promise<T>): Promise<T> {
		await privateDirectory(path.dirname(this.file));
		const lock = `${this.file}.lock`;
		try { await writeFile(lock, "", { flag: "wx", mode: 0o600 }); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Token store is locked; check for an active writer or stale .lock file");
			throw error;
		}
		try { const records = await readTokens(this.file); const result = await fn(records); await writePrivateJson(this.file, records); return result; }
		finally { await unlink(lock); }
	}
}
