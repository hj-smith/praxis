import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix, win32 } from "node:path";
import { externalCliEnv } from "../../core/auth-env.ts";
import type { AntigravityStatus } from "../../core/contracts/antigravity.ts";
import { stopProcessTree } from "./process-tree.ts";
import { setAntigravityDynamicModels } from "./provider.ts";

export function resolveAntigravityBinary(
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform,
	isFile: (path: string) => boolean,
): string | null {
	const paths = platform === "win32" ? win32 : posix;
	const override = env.PRAXIS_ANTIGRAVITY_BIN?.trim();
	const local = env.LOCALAPPDATA;
	const candidate = override || (platform === "win32" && local ? paths.join(local, "agy", "bin", "agy.exe") : "");
	return candidate && paths.isAbsolute(candidate) && isFile(candidate) ? candidate : null;
}

export function getAntigravityBinary(): string | null {
	return resolveAntigravityBinary(process.env, process.platform, (file) => {
		try { return statSync(file).isFile(); }
		catch { return false; }
	});
}

export function needsAntigravityLogin(text: string): boolean {
	return /authentication required|not logged in|not signed in|unauthenticated|please log in|please sign in|not authenticated|login required|sign.in required/i.test(text);
}

type ModelsOutput = { ok: boolean; stdout: string; stderr: string; error?: string };

export function parseAntigravityStatus({ ok, stdout, stderr, error }: ModelsOutput): AntigravityStatus {
	if (needsAntigravityLogin(stdout + "\n" + stderr)) return { state: "not-signed-in" };
	const models = stdout.split(/\r?\n/).flatMap((line) => {
		const [id, label] = line.split("\t").map(field => field.trim());
		return id && label ? [{ id, label }] : [];
	});
	if (ok && models.length) {
		setAntigravityDynamicModels(models);
		return { state: "ready", models };
	}
	return { state: "check-failed", ...(error || stderr.trim() ? { error: error || stderr.trim() } : {}) };
}

function readModels(binary: string): Promise<ModelsOutput> {
	return new Promise((resolve) => {
		const child = execFile(binary, ["models"], {
			cwd: tmpdir(), env: externalCliEnv(), windowsHide: true, maxBuffer: 64 * 1024,
		}, (error, stdout, stderr) => {
			clearTimeout(timeout);
			resolve({ ok: !error, stdout, stderr, error: error?.message });
		});
		const timeout = setTimeout(() => {
			resolve({ ok: false, stdout: "", stderr: "", error: "Antigravity model discovery timed out." });
			void stopProcessTree(child);
		}, 10_000);
		child.stdin?.end();
	});
}

export async function inspectAntigravityInstallation(
	findBinary = getAntigravityBinary,
	probe = readModels,
): Promise<AntigravityStatus> {
	const binary = findBinary();
	if (!binary) return { state: "not-found" };
	try { return parseAntigravityStatus(await probe(binary)); }
	catch (error) { return { state: "check-failed", error: error instanceof Error ? error.message : String(error) }; }
}
