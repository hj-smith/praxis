import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { PATHS } from "../../config.ts";
import { readSettings, writeSettings } from "../store/settings.ts";

export const SPEECH_PACKAGE_NAME = "praxis-speech-sensevoice-win-x64.zip";
export const SPEECH_ESTIMATED_MB = 218;
const MODEL_REL = path.join(
	"models",
	"sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17",
	"model.int8.onnx",
);

export type SpeechInstallPhase = "idle" | "downloading" | "extracting" | "starting" | "ready" | "error";

export interface SpeechSetupStatus {
	installed: boolean;
	running: boolean;
	enabled: boolean;
	phase: SpeechInstallPhase;
	downloadedBytes: number;
	totalBytes: number | null;
	error: string | null;
	installDir: string;
	speechUrl: string;
	estimatedMb: number;
	engines: string[];
}

interface RuntimeState {
	child: ChildProcess | null;
	phase: SpeechInstallPhase;
	downloadedBytes: number;
	totalBytes: number | null;
	error: string | null;
	installPromise: Promise<SpeechSetupStatus> | null;
	startPromise: Promise<boolean> | null;
	exitHooked: boolean;
}

const globals = globalThis as typeof globalThis & { praxisSpeechRuntime?: RuntimeState };
const state: RuntimeState = (globals.praxisSpeechRuntime ??= {
	child: null,
	phase: "idle",
	downloadedBytes: 0,
	totalBytes: null,
	error: null,
	installPromise: null,
	startPromise: null,
	exitHooked: false,
});

export function speechInstallDir(): string {
	return path.join(path.dirname(PATHS.data), "speech");
}

export function speechServiceBaseUrl(): string {
	return (process.env.LH_SPEECH_URL ?? "http://127.0.0.1:8765").replace(/\/+$/, "");
}

export function isSpeechInstalled(dir = speechInstallDir()): boolean {
	return (
		existsSync(path.join(dir, "python", "python.exe")) &&
		existsSync(path.join(dir, "service.py")) &&
		existsSync(path.join(dir, MODEL_REL))
	);
}

export function speechPackageUrls(): string[] {
	const override = process.env.LH_SPEECH_PACKAGE_URL?.trim();
	if (override) return [override];
	const version = process.env.LH_VERSION?.trim();
	const homepage = (process.env.LH_HOMEPAGE?.trim() || "https://github.com/hj-smith/praxis").replace(/\/+$/, "");
	return [
		...(version ? [`${homepage}/releases/download/v${version}/${SPEECH_PACKAGE_NAME}`] : []),
		`${homepage}/releases/latest/download/${SPEECH_PACKAGE_NAME}`,
	];
}

async function probeSpeechHealth(baseUrl = speechServiceBaseUrl()): Promise<{ ok: boolean; stt: string[] }> {
	try {
		const res = await fetch(`${baseUrl}/health`, { cache: "no-store", signal: AbortSignal.timeout(1_500) });
		if (!res.ok) return { ok: false, stt: [] };
		const body = (await res.json().catch(() => null)) as { ok?: boolean; engines?: { stt?: unknown } } | null;
		const stt = Array.isArray(body?.engines?.stt)
			? body.engines.stt.filter((x): x is string => typeof x === "string")
			: [];
		return { ok: Boolean(body?.ok), stt };
	} catch {
		return { ok: false, stt: [] };
	}
}

export function stopManagedSpeech(): void {
	const child = state.child;
	state.child = null;
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	try {
		if (process.platform === "win32" && child.pid) {
			execFile("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true }, () => {});
		} else {
			child.kill("SIGTERM");
		}
	} catch {
		// Process already exited.
	}
}

function registerExitHook(): void {
	if (state.exitHooked) return;
	state.exitHooked = true;
	process.once("exit", stopManagedSpeech);
}

export async function startManagedSpeech(): Promise<boolean> {
	const baseUrl = speechServiceBaseUrl();
	const currentHealth = await probeSpeechHealth(baseUrl);
	if (currentHealth.ok) {
		state.phase = "ready";
		state.error = null;
		return true;
	}
	const dir = speechInstallDir();
	if (!isSpeechInstalled(dir)) return false;
	if (state.startPromise) return state.startPromise;

	state.startPromise = (async () => {
		const parsed = new URL(baseUrl);
		if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false;
		const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
		const pythonExe = path.join(dir, "python", "python.exe");
		const logFd = openSync(path.join(dir, "speech.log"), "a");
		registerExitHook();
		state.phase = "starting";
		state.error = null;
		const child = spawn(
			pythonExe,
			["-m", "uvicorn", "service:app", "--host", "127.0.0.1", "--port", String(port)],
			{ cwd: dir, windowsHide: true, stdio: ["ignore", logFd, logFd] },
		);
		state.child = child;
		child.once("exit", () => {
			if (state.child === child) state.child = null;
		});
		for (let i = 0; i < 60; i++) {
			if (child.exitCode !== null) break;
			const health = await probeSpeechHealth(baseUrl);
			if (health.ok) {
				state.phase = "ready";
				state.error = null;
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, 350));
		}
		state.phase = "error";
		state.error = "本地语音服务启动超时，请查看 speech.log。";
		return false;
	})().finally(() => {
		state.startPromise = null;
	});
	return state.startPromise;
}

export async function ensureManagedSpeechRunning(): Promise<void> {
	const settings = readSettings();
	if (settings?.speech?.enabled === false) return;
	if (!isSpeechInstalled()) return;
	const health = await probeSpeechHealth();
	if (!health.ok) await startManagedSpeech();
}

async function downloadToFile(urls: string[], targetPath: string): Promise<void> {
	let lastError: Error | null = null;
	for (const url of urls) {
		try {
			const res = await fetch(url, { redirect: "follow" });
			if (!res.ok || !res.body) {
				lastError = new Error(`HTTP ${res.status} (${url})`);
				continue;
			}
			const rawTotal = res.headers.get("content-length");
			state.totalBytes = rawTotal && Number(rawTotal) > 0 ? Number(rawTotal) : null;
			state.downloadedBytes = 0;
			const nodeStream = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
			nodeStream.on("data", (chunk: Buffer) => {
				state.downloadedBytes += chunk.byteLength;
			});
			await pipeline(nodeStream, createWriteStream(targetPath));
			return;
		} catch (error) {
			lastError = error instanceof Error ? error : new Error(String(error));
		}
	}
	throw lastError ?? new Error("无法下载 SenseVoice 语音包。");
}

function extractArchive(zipPath: string, destination: string): Promise<void> {
	return new Promise((resolve, reject) => {
		mkdirSync(destination, { recursive: true });
		execFile("tar.exe", ["-xf", zipPath, "-C", destination], { windowsHide: true }, (error, _stdout, stderr) => {
			if (error) reject(new Error(stderr.trim() || error.message));
			else resolve();
		});
	});
}

export async function installAndStartManagedSpeech(): Promise<SpeechSetupStatus> {
	if (state.installPromise) return state.installPromise;
	state.installPromise = (async () => {
		const dir = speechInstallDir();
		const parent = path.dirname(dir);
		const tempZip = path.join(parent, `${SPEECH_PACKAGE_NAME}.part`);
		const staging = path.join(parent, "speech-staging");
		try {
			mkdirSync(parent, { recursive: true });
			rmSync(tempZip, { force: true });
			rmSync(staging, { recursive: true, force: true });

			state.phase = "downloading";
			state.error = null;
			state.downloadedBytes = 0;
			state.totalBytes = null;
			await downloadToFile(speechPackageUrls(), tempZip);

			state.phase = "extracting";
			await extractArchive(tempZip, staging);
			rmSync(tempZip, { force: true });

			if (!isSpeechInstalled(staging)) {
				throw new Error("下载的语音包内容不完整（缺少 Python 运行时或 SenseVoice 模型）。");
			}
			stopManagedSpeech();
			rmSync(dir, { recursive: true, force: true });
			renameSync(staging, dir);

			const settings = readSettings() ?? { version: 1 };
			writeSettings({ ...settings, speech: { enabled: true } });

			const started = await startManagedSpeech();
			if (!started) throw new Error(state.error ?? "本地语音服务未能启动。");
			return await getSpeechSetupStatus();
		} catch (error) {
			rmSync(tempZip, { force: true });
			rmSync(staging, { recursive: true, force: true });
			state.phase = "error";
			state.error = error instanceof Error ? error.message : String(error);
			return await getSpeechSetupStatus();
		}
	})().finally(() => {
		state.installPromise = null;
	});
	return state.installPromise;
}

export async function getSpeechSetupStatus(): Promise<SpeechSetupStatus> {
	const dir = speechInstallDir();
	const installed = isSpeechInstalled(dir);
	const settings = readSettings();
	const enabled = settings?.speech?.enabled !== false;
	const health = await probeSpeechHealth();
	const phase: SpeechInstallPhase = state.installPromise
		? state.phase
		: health.ok
			? "ready"
			: state.phase === "error"
				? "error"
				: "idle";
	return {
		installed,
		running: health.ok,
		enabled,
		phase,
		downloadedBytes: state.downloadedBytes,
		totalBytes: state.totalBytes,
		error: state.error,
		installDir: dir,
		speechUrl: speechServiceBaseUrl(),
		estimatedMb: SPEECH_ESTIMATED_MB,
		engines: health.stt,
	};
}

export async function handleSpeechSetupAction(action: unknown): Promise<SpeechSetupStatus> {
	if (action === "install") return installAndStartManagedSpeech();
	if (action === "start") {
		const settings = readSettings() ?? { version: 1 };
		writeSettings({ ...settings, speech: { enabled: true } });
		await startManagedSpeech();
		return getSpeechSetupStatus();
	}
	if (action === "stop") {
		const settings = readSettings() ?? { version: 1 };
		writeSettings({ ...settings, speech: { enabled: false } });
		stopManagedSpeech();
		state.phase = "idle";
		state.error = null;
		return getSpeechSetupStatus();
	}
	throw new Error("Unsupported action");
}
