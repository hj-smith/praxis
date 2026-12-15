import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { externalCliEnv } from "../../core/auth-env.ts";
import { CLAUDE_CODE_MINIMUM_VERSION, type ClaudeCodeStatus } from "../../core/contracts/claude-code.ts";
import { claudeCommand, getClaudeBinary } from "./binary.ts";

export type ReadClaudeVersion = (binary: string) => Promise<string>;
export type ClaudeCodeInspection = ClaudeCodeStatus & { error?: string };

/** Advisory version probe for Settings. */
export const readClaudeVersion: ReadClaudeVersion = (binary) => new Promise((resolve, reject) => {
	const { file, args, windowsVerbatimArguments } = claudeCommand(binary, ["--version"]);
	execFile(file, args, {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true, windowsVerbatimArguments,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout, stderr) => {
		if (error) {
			const detail = [error.message, typeof stderr === "string" ? stderr.trim() : ""].filter(Boolean).join(" — ");
			reject(new Error(detail || String(error), { cause: error }));
			return;
		}
		resolve(stdout);
	});
});

export async function inspectClaudeInstallation(
	findBinary: () => string | null = getClaudeBinary,
	readVersion: ReadClaudeVersion = readClaudeVersion,
): Promise<ClaudeCodeInspection> {
	const base = { version: null, minimumVersion: CLAUDE_CODE_MINIMUM_VERSION };
	const binary = findBinary();
	if (!binary) return { ...base, state: "not-found" };
	try {
		const output = await readVersion(binary);
		const trimmed = output.trim();
		const match = /^(\d+)\.(\d+)\.(\d+)(?: \(Claude Code\))?$/.exec(trimmed);
		if (!match) {
			return { ...base, state: "version-unchecked", error: `Unexpected --version output: ${trimmed || "(empty)"}` };
		}
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) {
			return { ...base, state: "version-unchecked", error: `Invalid version numbers in --version output: ${trimmed}` };
		}
		const minimum = CLAUDE_CODE_MINIMUM_VERSION.split(".").map(Number);
		const differing = parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || parts[differing]! > minimum[differing]!;
		return { ...base, version: parts.join("."), state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch (error) {
		return {
			...base,
			state: "version-unchecked",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
