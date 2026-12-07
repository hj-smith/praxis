import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { getAntigravityBinary, inspectAntigravityInstallation } from "../agent/antigravity/installation.ts";
import { claudeCommand, getClaudeBinary } from "../agent/claude-code/binary.ts";
import { inspectClaudeInstallation } from "../agent/claude-code/installation.ts";
import { externalCliEnv } from "../core/auth-env.ts";
import type { AntigravityStatus } from "../core/contracts/antigravity.ts";
import type { ClaudeCodeStatus } from "../core/contracts/claude-code.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { initAuthEnv } from "./keys.ts";

export const ANTIGRAVITY_INSTALL_URL = "https://antigravity.google/docs/getting-started/?tab=cli";
export const CLAUDE_CODE_INSTALL_URL = "https://code.claude.com/docs/en/setup";

export interface ExternalCliOverview {
	antigravity: {
		enabled: boolean;
		explicitlyDisabled: boolean;
		autoEnabled: boolean;
		installed: boolean;
		signedIn: boolean;
		status: AntigravityStatus;
		installUrl: string;
	};
	claudeCode: {
		enabled: boolean;
		installed: boolean;
		signedIn: boolean;
		status: ClaudeCodeStatus;
		installUrl: string;
	};
}

export async function inspectClaudeSignedIn(findBinary = getClaudeBinary): Promise<boolean> {
	const binary = findBinary();
	if (!binary) return false;
	const { file, args, windowsVerbatimArguments } = claudeCommand(binary, ["auth", "status"]);
	return new Promise((resolve) => {
		execFile(
			file,
			args,
			{ cwd: tmpdir(), env: externalCliEnv(), windowsHide: true, windowsVerbatimArguments, timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
			(_error, stdout) => {
				try {
					const parsed = JSON.parse(stdout.trim()) as { loggedIn?: unknown };
					resolve(parsed?.loggedIn === true);
				} catch {
					resolve(false);
				}
			},
		);
	});
}

let lastSpeechAutoCheckAt = 0;
const SPEECH_AUTO_CHECK_TTL_MS = 15_000;

export async function maybeAutoEnableAntigravitySpeech(
	inspect = inspectAntigravityInstallation,
	findBinary = getAntigravityBinary,
): Promise<boolean> {
	const current = readSettings();
	if (current?.antigravity?.enabled === true) return findBinary() !== null;
	if (current?.antigravity?.enabled === false) return false;
	if (!findBinary()) return false;
	const now = Date.now();
	if (now - lastSpeechAutoCheckAt < SPEECH_AUTO_CHECK_TTL_MS) return false;
	lastSpeechAutoCheckAt = now;
	initAuthEnv();
	const status = await inspect();
	if (status.state !== "ready") return false;
	const latest = readSettings() ?? { version: 1 };
	if (latest.antigravity?.enabled === false) return false;
	if (latest.antigravity?.enabled !== true) {
		writeSettings({ ...latest, antigravity: { enabled: true } });
	}
	return true;
}

export async function inspectExternalClis(options?: {
	inspectAntigravity?: typeof inspectAntigravityInstallation;
	inspectClaude?: typeof inspectClaudeInstallation;
	inspectClaudeAuth?: typeof inspectClaudeSignedIn;
}): Promise<ExternalCliOverview> {
	initAuthEnv();
	const inspectAgy = options?.inspectAntigravity ?? inspectAntigravityInstallation;
	const inspectClaude = options?.inspectClaude ?? inspectClaudeInstallation;
	const inspectClaudeAuth = options?.inspectClaudeAuth ?? inspectClaudeSignedIn;

	const [agyStatus, claudeStatus] = await Promise.all([inspectAgy(), inspectClaude()]);
	const claudeInstalled = claudeStatus.state !== "not-found";
	const claudeSignedIn = claudeInstalled ? await inspectClaudeAuth() : false;

	const settings = readSettings() ?? { version: 1 };
	const explicitlyDisabled = settings.antigravity?.enabled === false;
	let agyEnabled = settings.antigravity?.enabled === true;
	let autoEnabled = false;
	if (!agyEnabled && !explicitlyDisabled && agyStatus.state === "ready") {
		writeSettings({ ...settings, antigravity: { enabled: true } });
		agyEnabled = true;
		autoEnabled = true;
	}

	return {
		antigravity: {
			enabled: agyEnabled,
			explicitlyDisabled,
			autoEnabled,
			installed: agyStatus.state !== "not-found",
			signedIn: agyStatus.state === "ready",
			status: agyStatus,
			installUrl: ANTIGRAVITY_INSTALL_URL,
		},
		claudeCode: {
			enabled: settings.claudeCode?.enabled === true,
			installed: claudeInstalled,
			signedIn: claudeSignedIn,
			status: claudeStatus,
			installUrl: CLAUDE_CODE_INSTALL_URL,
		},
	};
}

export async function externalCliResponse(request: Request): Promise<Response> {
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET") return Response.json({ error: "Unsupported method." }, { status: 405, headers });
	return Response.json(await inspectExternalClis(), { headers });
}
