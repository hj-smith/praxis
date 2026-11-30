"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { getSystemErrorMessage } = require("node:util");

const PROVIDERS = ["github-copilot", "xai"];
const failure = (code, reason) => Object.assign(new Error(reason ? `${code}: ${reason}` : code), { code, reason });
function jsonErrorReason(error) {
	// V8 can quote the input on a parse failure. Expose only the location.
	const position = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message)?.[1];
	if (position) return `SyntaxError: Invalid JSON at position ${position}`;
	return error.message === "Unexpected end of JSON input"
		? `SyntaxError: ${error.message}`
		: "SyntaxError: Invalid JSON";
}
function storageError(error) {
	if (typeof error?.errno === "number" && typeof error.code === "string" && typeof error.syscall === "string") {
		return failure("storage", `${error.code}: ${error.syscall}: ${getSystemErrorMessage(error.errno)}`);
	}
	if (error?.code === "storage") return failure("storage", error.reason);
	return failure("storage", error instanceof Error ? error.name : "Error");
}
async function readCredentialFile(file, io = fs) {
	let text;
	try { text = await io.readFile(file, "utf8"); }
	catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw storageError(error);
	}
	try { return JSON.parse(text); }
	catch (error) { throw failure("storage", jsonErrorReason(error)); }
}
async function preserveCredentialFile(file, io = fs) {
	let original;
	try { original = await io.lstat(file); }
	catch (error) {
		// A prior replacement may already have moved the old file aside.
		if (error.code === "ENOENT") return;
		throw error;
	}
	if (original.isDirectory()) throw failure("storage", "Expected a credential file, found a directory");
	const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "");
	const prefix = `${file}.坏-${stamp}`;
	for (let n = 1; ; n++) {
		const backup = n === 1 ? prefix : `${prefix}-${n}`;
		try { await io.lstat(backup); }
		catch (error) {
			if (error.code !== "ENOENT") throw error;
			await io.rename(file, backup);
			return;
		}
	}
}
const nonempty = (value) => typeof value === "string" && value.length > 0 && !/[\x00-\x20\x7f]/.test(value);
function validateCredential(providerId, credential) {
	if (!credential || credential.type !== "oauth" || !nonempty(credential.access) || !nonempty(credential.refresh) || !Number.isFinite(credential.expires) || credential.expires < 0) throw failure("storage");
	if (providerId === "github-copilot") {
		if (credential.enterpriseUrl !== undefined && !safeDomain(credential.enterpriseUrl)) throw failure("storage");
		if (credential.availableModelIds !== undefined && (!Array.isArray(credential.availableModelIds) || !credential.availableModelIds.every(nonempty))) throw failure("storage");
	}
	return credential;
}
function safeDomain(value) {
	if (typeof value !== "string" || !value || /[\s/:@?#\\]/.test(value)) return false;
	try { return new URL(`https://${value}`).hostname === value; } catch { return false; }
}
function safeHttps(value) {
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password;
	} catch { return false; }
}
function validateState(providerId, state) {
	if (!PROVIDERS.includes(providerId) || !state || state.version !== 1 || typeof state.allowBackgroundUse !== "boolean") throw failure("storage", "Invalid subscription credential format (version or allowBackgroundUse)");
	const hasId = Object.hasOwn(state, "connectionId");
	if (hasId !== Object.hasOwn(state, "credential") || (hasId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state.connectionId))) throw failure("storage", "Invalid subscription credential format (connectionId or credential)");
	if (hasId) {
		try { validateCredential(providerId, state.credential); }
		catch { throw failure("storage", "Invalid subscription credential format (OAuth fields)"); }
	}
	return state;
}
/** Main-process-only, one credential file per provider. */
function fileStore(file, providerId, io = fs) {
	return {
		async read() {
			try {
				if (!(await io.lstat(file)).isFile()) throw failure("storage", "Expected a regular credential file");
			} catch (error) {
				if (error.code === "ENOENT") return { version: 1, allowBackgroundUse: true };
				throw storageError(error);
			}
			const raw = await readCredentialFile(file, io);
			return raw === undefined ? { version: 1, allowBackgroundUse: true } : validateState(providerId, raw);
		},
		async write(state, preserve = false) {
			validateState(providerId, state);
			const temporary = `${file}.${randomUUID()}.tmp`;
			let handle;
			try {
				await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
				handle = await io.open(temporary, "wx", 0o600);
				await handle.writeFile(`${JSON.stringify(state)}\n`);
				await handle.sync(); await handle.close(); handle = null;
				if (preserve) await preserveCredentialFile(file, io);
				await io.rename(temporary, file);
				if (process.platform !== "win32") {
					const directory = await io.open(path.dirname(file), "r");
					try { await directory.sync(); } finally { await directory.close(); }
				}
			} catch (error) { throw storageError(error); }
			finally { await handle?.close().catch(() => {}); await io.unlink(temporary).catch(() => {}); }
		},
	};
}
module.exports = { PROVIDERS, failure, validateCredential, validateState, safeDomain, safeHttps, fileStore, readCredentialFile, preserveCredentialFile, storageError, jsonErrorReason };
