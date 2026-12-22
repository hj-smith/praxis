"use client";

/**
 * Settings → Voice. Three things a learner needs before speaking practice works:
 *   1. the local speech service is running, and the natural-voice model can be loaded or released;
 *   2. the right microphone and the right speaker/headphones, each testable on the spot;
 *   3. their own voices — designed from a description or cloned from a recording —
 *      and which voice reads lesson examples and role-play characters.
 * Device and voice choices are per device (localStorage); the voice library lives
 * with the speech service on this machine.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { MicIcon, PlayIcon, SquareIcon, Trash2Icon, UploadIcon, Volume2Icon } from "lucide-react";
import { SettingsGroup, SettingsRow, ThinSelect } from "@/components/settings/controls";
import { canChooseOutput, openMicrophone, routeToSpeaker, useAudioDevices } from "@/components/speech/audio-devices";
import {
	defaultVoice, sceneVoiceQuality, setDefaultVoice, setSceneVoiceQuality, type SceneVoiceQuality,
} from "@/components/speech/voice-preferences";
import type { SpeechVoice } from "@/components/speech/types";
import { useT, useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface VoxStatus {
	loaded: boolean;
	available: boolean;
	blockedReason: string | null;
	idleUnloadSeconds?: number;
	lastError?: string | null;
}
interface Health {
	device?: { vramFreeMb?: number };
	status?: { tts?: { voxcpm2?: VoxStatus } };
}

const BUTTON = "inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-sm text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY = "inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50";
// Praxis's clone route documents 3–30 seconds for lh-speech reference recordings.
const CLONE_MAX_SECONDS = 30;

async function errorText(response: Response): Promise<string> {
	const text = await response.text();
	try {
		const body = JSON.parse(text) as { detail?: unknown; error?: unknown } | null;
		const reason = body?.detail ?? body?.error;
		if (reason !== undefined) return typeof reason === "string" ? reason : JSON.stringify(reason);
	} catch {
		// The service can return a plain-text error body.
	}
	return text || response.statusText || String(response.status);
}

/** Fetch speech audio for `text` and play it on the chosen output. */
async function playTts(text: string, lang: string, voice?: SpeechVoice): Promise<void> {
	const response = await fetch("/api/speech/tts", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ text, lang, ...(voice ? { voice: voice.id, engine: voice.engine } : {}) }),
	});
	if (!response.ok) throw new Error(await errorText(response));
	await playBlob(await response.blob());
}

async function playBlob(blob: Blob): Promise<void> {
	const url = URL.createObjectURL(blob);
	const audio = new Audio();
	try {
		await routeToSpeaker(audio);
		await new Promise<void>((resolve, reject) => {
			audio.onended = () => resolve();
			audio.onerror = () => reject(new Error(audio.error?.message || `MediaError ${audio.error?.code}`));
			audio.src = url;
			audio.play().catch(reject);
		});
	} finally {
		URL.revokeObjectURL(url);
	}
}

// ─── 1. service ──────────────────────────────────────────────────────────────

interface SpeechSetupState {
	installed: boolean;
	running: boolean;
	enabled: boolean;
	phase: "idle" | "downloading" | "extracting" | "starting" | "ready" | "error";
	downloadedBytes: number;
	totalBytes: number | null;
	error: string | null;
	installDir: string;
	speechUrl: string;
	estimatedMb: number;
	engines: string[];
}

function formatMb(bytes: number): string {
	return (bytes / (1024 * 1024)).toFixed(1);
}

function ServiceGroup({
	health,
	setup,
	refresh,
}: {
	health: Health | null | "down";
	setup: SpeechSetupState | null;
	refresh: () => void;
}) {
	const t = useT();
	const [busy, setBusy] = useState<"load" | "unload" | "install" | "start" | "stop" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const vox = health && health !== "down" ? health.status?.tts?.voxcpm2 : undefined;
	const free = health && health !== "down" ? health.device?.vramFreeMb ?? 0 : 0;
	const act = async (action: "load" | "unload") => {
		setBusy(action);
		setError(null);
		try {
			const response = await fetch(`/api/speech/engines/${action}`, { method: "POST" });
			if (!response.ok) throw new Error(await errorText(response));
			refresh();
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setBusy(null);
		}
	};
	const manageSpeech = async (action: "install" | "start" | "stop") => {
		setBusy(action);
		setError(null);
		try {
			const response = await fetch("/api/speech/setup", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action }),
			});
			const body = (await response.json().catch(() => null)) as SpeechSetupState | { error?: string } | null;
			if (!response.ok) throw new Error((body && "error" in body && body.error) || `HTTP ${response.status}`);
			if (body && "error" in body && body.error) setError(body.error);
			refresh();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	};
	const installing = busy === "install" || setup?.phase === "downloading" || setup?.phase === "extracting" || setup?.phase === "starting";
	const progressText = setup?.phase === "downloading"
		? (setup.totalBytes
			? `正在下载 SenseVoice（${formatMb(setup.downloadedBytes)} / ${formatMb(setup.totalBytes)} MB）…`
			: `正在下载 SenseVoice（已下载 ${formatMb(setup.downloadedBytes)} MB）…`)
		: setup?.phase === "extracting"
			? "正在解压到本地语音目录…"
			: setup?.phase === "starting"
				? "正在启动本地语音服务…"
				: null;

	return (
		<SettingsGroup label={t("voice.service")} testid="voice-service">
			<SettingsRow label={t("voice.service")}>
				<span className={cn("text-sm", health === "down" ? "text-destructive" : "text-muted-foreground")}>
					{health === null ? t("voice.service.checking")
						: health === "down" ? "未运行"
							: setup?.engines?.includes("sensevoice") ? "运行中（SenseVoice）" : t("voice.service.running")}
				</span>
			</SettingsRow>
			{health === "down" && (
				<div className="space-y-2 rounded-md border border-border/70 bg-muted/30 p-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="min-w-0 flex-1 space-y-1">
							<p className="text-xs font-medium text-foreground">
								{setup?.installed ? "本地语音服务已安装但未启动" : "一键安装本地语音识别（SenseVoice）"}
							</p>
							<p className="text-xs text-muted-foreground">
								{setup?.installed
									? `目录：${setup.installDir}`
									: `下载便携 SenseVoice 离线识别服务（约 ${setup?.estimatedMb ?? 218} MB），自动解压到 ${setup?.installDir ?? "%APPDATA%\\Praxis\\speech"} 并启动。`}
							</p>
						</div>
						{setup?.installed ? (
							<button
								type="button"
								className={PRIMARY}
								disabled={busy !== null || installing}
								data-testid="speech-start-btn"
								onClick={() => void manageSpeech("start")}
							>
								{busy === "start" ? "启动中…" : "启动本地语音识别"}
							</button>
						) : (
							<button
								type="button"
								className={PRIMARY}
								disabled={busy !== null || installing}
								data-testid="speech-install-btn"
								onClick={() => void manageSpeech("install")}
							>
								{installing ? "安装中…" : "下载并启用本地语音识别"}
							</button>
						)}
					</div>
					{progressText && (
						<div className="space-y-1">
							<p role="status" className="text-xs text-foreground">{progressText}</p>
							{setup?.phase === "downloading" && setup.totalBytes && (
								<div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
									<div
										className="h-full bg-primary transition-all"
										style={{ width: `${Math.min(100, Math.round((setup.downloadedBytes / setup.totalBytes) * 100))}%` }}
									/>
								</div>
							)}
						</div>
					)}
					<p className="text-xs text-muted-foreground">
						不安装也能使用：讲课朗读可用微软在线/系统语音，回答支持浏览器语音听写或键盘输入。
					</p>
				</div>
			)}
			{health !== "down" && health !== null && setup?.installed && (
				<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
					<span>SenseVoice 本地语音目录：{setup.installDir}</span>
					<button
						type="button"
						className={BUTTON}
						disabled={busy !== null}
						data-testid="speech-stop-btn"
						onClick={() => void manageSpeech("stop")}
					>
						停止本地服务
					</button>
				</div>
			)}
			{vox && (
				<SettingsRow
					label={t("voice.vox")}
					hint={vox.loaded
						? t("voice.vox.loaded", { minutes: Math.max(1, Math.round((vox.idleUnloadSeconds ?? 600) / 60)) })
						: t("voice.vox.unloaded", { free })}
				>
					{vox.loaded ? (
						<button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void act("unload")}>
							{t("voice.vox.unload")}
						</button>
					) : (
						<button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void act("load")}>
							{busy === "load" ? t("voice.vox.loading") : t("voice.vox.load")}
						</button>
					)}
				</SettingsRow>
			)}
			{vox && !vox.loaded && <p className="text-xs text-muted-foreground">{t("voice.vox.hint")}</p>}
			{(error || setup?.error) && <p role="alert" className="text-sm text-destructive">{error || setup?.error}</p>}
		</SettingsGroup>
	);
}

// ─── 2. devices ──────────────────────────────────────────────────────────────

function useLevelMeter() {
	const [level, setLevel] = useState(0);
	const [running, setRunning] = useState(false);
	const stop = useRef<(() => Promise<Blob | null>) | null>(null);

	const start = useCallback(async () => {
		const stream = await openMicrophone();
		const context = new AudioContext();
		const analyser = context.createAnalyser();
		analyser.fftSize = 1024;
		context.createMediaStreamSource(stream).connect(analyser);
		const samples = new Float32Array(analyser.fftSize);
		let frame = 0;
		const tick = () => {
			analyser.getFloatTimeDomainData(samples);
			let peak = 0;
			for (const value of samples) peak = Math.max(peak, Math.abs(value));
			setLevel(Math.min(1, peak * 1.6));
			frame = requestAnimationFrame(tick);
		};
		tick();
		const chunks: Blob[] = [];
		const recorder = new MediaRecorder(stream);
		recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data);
		recorder.start();
		setRunning(true);
		stop.current = () => new Promise<Blob | null>((resolve) => {
			recorder.onstop = () => resolve(chunks.length ? new Blob(chunks, { type: recorder.mimeType }) : null);
			recorder.stop();
			cancelAnimationFrame(frame);
			stream.getTracks().forEach((track) => track.stop());
			void context.close();
			setRunning(false);
			setLevel(0);
		});
	}, []);

	const finish = useCallback(async () => {
		const done = stop.current;
		stop.current = null;
		return done ? done() : null;
	}, []);

	useEffect(() => () => void stop.current?.(), []);
	return { level, running, start, finish };
}

function DevicesGroup() {
	const t = useT();
	const { locale } = useI18n();
	const devices = useAudioDevices();
	const meter = useLevelMeter();
	const [message, setMessage] = useState<string | null>(null);
	const [playing, setPlaying] = useState(false);

	const testMic = async () => {
		setMessage(null);
		if (meter.running) {
			const blob = await meter.finish();
			if (blob) {
				try {
					await playBlob(blob);
				} catch (cause) {
					setMessage(t("voice.testFailed", { reason: cause instanceof Error ? cause.message : String(cause) }));
				}
			}
			return;
		}
		try {
			await meter.start();
		} catch (cause) {
			const name = (cause as { name?: string }).name;
			setMessage(name === "NotAllowedError" ? t("voice.micDenied") : t("voice.testFailed", { reason: name ?? String(cause) }));
		}
	};
	const testOutput = async () => {
		setMessage(null);
		setPlaying(true);
		try {
			await playTts(t("voice.testOutputText"), locale);
		} catch (cause) {
			setMessage(t("voice.testFailed", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setPlaying(false);
		}
	};

	const label = (device: MediaDeviceInfo, index: number) => device.label || `${index + 1}`;
	return (
		<SettingsGroup label={t("voice.devices")} testid="voice-devices">
			<SettingsRow label={t("voice.mic")}>
				<ThinSelect value={devices.input} ariaLabel={t("voice.mic")} testid="voice-mic" onChange={devices.setInput}>
					<option value="">{t("voice.systemDefault")}</option>
					{devices.inputs.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{label(device, index)}</option>)}
				</ThinSelect>
			</SettingsRow>
			<div className="flex items-center gap-3">
				<button type="button" className={BUTTON} onClick={() => void testMic()} data-testid="voice-test-mic">
					{meter.running ? <SquareIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
					{meter.running ? t("voice.testMicStop") : t("voice.testMic")}
				</button>
				<div className="relative h-2 w-56 shrink-0 overflow-hidden rounded-full bg-border" role="meter" aria-label={t("voice.level")}
					aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(meter.level * 100)}>
					<div className="absolute inset-y-0 left-0 rounded-full bg-primary" style={{ width: `${Math.round(meter.level * 100)}%` }} />
				</div>
			</div>
			{meter.running && <p className="text-xs text-muted-foreground">{t("voice.testMicHint")}</p>}

			<SettingsRow label={t("voice.output")} hint={canChooseOutput() ? undefined : t("voice.outputFixed")}>
				<ThinSelect value={devices.output} ariaLabel={t("voice.output")} testid="voice-output" onChange={devices.setOutput}
					disabled={!canChooseOutput()}>
					<option value="">{t("voice.systemDefault")}</option>
					{devices.outputs.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{label(device, index)}</option>)}
				</ThinSelect>
			</SettingsRow>
			<div>
				<button type="button" className={BUTTON} onClick={() => void testOutput()} disabled={playing} data-testid="voice-test-output">
					<Volume2Icon className="size-3.5" />
					{t("voice.testOutput")}
				</button>
			</div>

			{!devices.labelled && (
				<div className="flex items-center justify-between gap-3 rounded-md bg-muted px-3 py-2">
					<span className="text-xs text-muted-foreground">{t("voice.revealHint")}</span>
					<button type="button" className={BUTTON} onClick={() => void devices.reveal()}>{t("voice.reveal")}</button>
				</div>
			)}
			{devices.error === "NotAllowedError" && <p role="alert" className="text-sm text-destructive">{t("voice.micDenied")}</p>}
			{message && <p role="alert" className="text-sm text-destructive">{message}</p>}
		</SettingsGroup>
	);
}

// ─── 3. voices ───────────────────────────────────────────────────────────────

function DesignForm({ onSaved }: { onSaved: () => void }) {
	const t = useT();
	const { locale } = useI18n();
	const [name, setName] = useState("");
	const [design, setDesign] = useState("");
	const [sample, setSample] = useState("");
	const [busy, setBusy] = useState<"try" | "save" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const sentence = sample.trim() || t("voice.previewDefault");

	const tryIt = async () => {
		if (!design.trim()) return setError(t("voice.descriptionRequired"));
		setBusy("try");
		setError(null);
		try {
			const response = await fetch("/api/speech/tts", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: sentence, lang: locale, engine: "voxcpm2", voiceDesign: design }),
			});
			if (!response.ok) throw new Error(await errorText(response));
			await playBlob(await response.blob());
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setBusy(null);
		}
	};
	const save = async () => {
		if (!design.trim()) return setError(t("voice.descriptionRequired"));
		setBusy("save");
		setError(null);
		try {
			const response = await fetch("/api/speech/voices/design", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name, design }),
			});
			if (!response.ok) throw new Error(await errorText(response));
			setName("");
			setDesign("");
			onSaved();
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="space-y-3">
			<Field label={t("voice.name")}>
				<input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("voice.namePlaceholder")} className={INPUT} />
			</Field>
			<Field label={t("voice.description")}>
				<textarea value={design} onChange={(e) => setDesign(e.target.value)} placeholder={t("voice.descriptionPlaceholder")}
					rows={3} className={cn(INPUT, "h-auto py-2")} />
			</Field>
			<div className="flex flex-wrap gap-1.5">
				<span className="text-xs text-muted-foreground">{t("voice.descriptionExamples")}</span>
				{(["voice.example1", "voice.example2", "voice.example3"] as const).map((key) => (
					<button key={key} type="button" onClick={() => setDesign(t(key))}
						className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
						{t(key)}
					</button>
				))}
			</div>
			<Field label={t("voice.previewText")}>
				<input value={sample} onChange={(e) => setSample(e.target.value)} placeholder={t("voice.previewDefault")} className={INPUT} />
			</Field>
			<div className="flex gap-2">
				<button type="button" className={BUTTON} disabled={busy !== null} onClick={() => void tryIt()}>
					<PlayIcon className="size-3.5" />{t("voice.tryDesign")}
				</button>
				<button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => void save()}>
					{busy === "save" ? t("voice.saving") : t("voice.save")}
				</button>
			</div>
			{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
		</div>
	);
}

function CloneForm({ onSaved }: { onSaved: () => void }) {
	const t = useT();
	const [name, setName] = useState("");
	const [transcript, setTranscript] = useState("");
	const [audio, setAudio] = useState<{ blob: Blob; seconds: number } | null>(null);
	const [recording, setRecording] = useState<{ stop: () => void; started: number } | null>(null);
	const [elapsed, setElapsed] = useState(0);
	const [busy, setBusy] = useState<"preview" | "save" | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!recording) return;
		const timer = setInterval(() => setElapsed(Math.round((Date.now() - recording.started) / 1000)), 250);
		return () => clearInterval(timer);
	}, [recording]);

	const record = async () => {
		setError(null);
		if (recording) return recording.stop();
		try {
			const stream = await openMicrophone({ echoCancellation: true, noiseSuppression: true });
			const recorder = new MediaRecorder(stream);
			const chunks: Blob[] = [];
			const started = Date.now();
			recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data);
			recorder.onstop = () => {
				stream.getTracks().forEach((track) => track.stop());
				setRecording(null);
				setAudio({ blob: new Blob(chunks, { type: recorder.mimeType }), seconds: Math.round((Date.now() - started) / 1000) });
			};
			recorder.start();
			setElapsed(0);
			setRecording({ started, stop: () => { recorder.stop(); } });
		} catch (cause) {
			const reason = (cause as { name?: string }).name;
			setError(reason === "NotAllowedError" ? t("voice.micDenied") : t("voice.error", { reason: reason ?? String(cause) }));
		}
	};
	const preview = async (blob: Blob) => {
		setBusy("preview");
		setError(null);
		try {
			await playBlob(blob);
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setBusy(null);
		}
	};
	const save = async () => {
		if (!audio) return setError(t("voice.audioRequired"));
		setBusy("save");
		setError(null);
		const form = new FormData();
		form.set("name", name);
		form.set("audio", audio.blob, "voice.webm");
		if (transcript.trim()) form.set("transcript", transcript.trim());
		try {
			const response = await fetch("/api/speech/voices/clone", { method: "POST", body: form });
			if (!response.ok) throw new Error(await errorText(response));
			setName("");
			setTranscript("");
			setAudio(null);
			onSaved();
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="space-y-3">
			<Field label={t("voice.name")}>
				<input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("voice.namePlaceholder")} className={INPUT} />
			</Field>
			<p className="text-xs text-muted-foreground">{t("voice.cloneHint")} {t("voice.cloneMax", { seconds: CLONE_MAX_SECONDS })}</p>
			<div className="flex flex-wrap items-center gap-2">
				<button type="button" className={recording ? PRIMARY : BUTTON} onClick={() => void record()}>
					{recording ? <SquareIcon className="size-3.5" /> : <MicIcon className="size-3.5" />}
					{recording ? t("voice.cloneStop", { seconds: elapsed }) : t("voice.cloneRecord")}
				</button>
				<label className={cn(BUTTON, "cursor-pointer")}>
					<UploadIcon className="size-3.5" />{t("voice.cloneUpload")}
					<input type="file" accept="audio/*" className="sr-only" onChange={(event) => {
						const file = event.target.files?.[0];
						if (file) setAudio({ blob: file, seconds: 0 });
					}} />
				</label>
				{audio && (
					<button type="button" className={BUTTON} disabled={busy !== null} data-testid="voice-clone-preview" onClick={() => void preview(audio.blob)}>
						<PlayIcon className="size-3.5" />
						{audio.seconds ? t("voice.cloneReady", { seconds: audio.seconds }) : t("voice.preview")}
					</button>
				)}
			</div>
			<Field label={t("voice.cloneTranscript")}>
				<input value={transcript} onChange={(e) => setTranscript(e.target.value)} className={INPUT} />
			</Field>
			<button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => void save()}>
				{busy === "save" ? t("voice.saving") : t("voice.save")}
			</button>
			{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
		</div>
	);
}

const INPUT = "h-8 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<label className="block space-y-1">
			<span className="text-xs font-medium text-muted-foreground">{label}</span>
			{children}
		</label>
	);
}

function VoicesGroup({ voices, refresh }: { voices: SpeechVoice[]; refresh: () => void }) {
	const t = useT();
	const { locale } = useI18n();
	const [mode, setMode] = useState<"design" | "clone" | null>(null);
	const [playing, setPlaying] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [chosen, setChosen] = useState("");
	const [scene, setScene] = useState<SceneVoiceQuality>("fast");
	useEffect(() => {
		setChosen(defaultVoice());
		setScene(sceneVoiceQuality());
	}, []);
	const mine = voices.filter((voice) => voice.custom);
	const presets = voices.filter((voice) => !voice.custom && voice.engine === "voxcpm2");
	const online = voices.filter((voice) => voice.engine === "edge");
	const displayName = (voice: SpeechVoice) => voice.name?.trim() ? voice.name : t("voice.unnamed");

	const preview = async (voice: SpeechVoice) => {
		setPlaying(voice.id);
		setError(null);
		try {
			await playTts(t("voice.previewDefault"), locale, voice);
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		} finally {
			setPlaying(null);
		}
	};
	const remove = async (voice: SpeechVoice) => {
		if (!window.confirm(t("voice.deleteConfirm", { name: voice.name ?? voice.id }))) return;
		setError(null);
		try {
			const response = await fetch(`/api/speech/voices/${encodeURIComponent(voice.id)}`, { method: "DELETE" });
			if (!response.ok) throw new Error(await errorText(response));
			if (chosen === voice.id) {
				setDefaultVoice("");
				setChosen("");
			}
			refresh();
		} catch (cause) {
			setError(t("voice.error", { reason: cause instanceof Error ? cause.message : String(cause) }));
		}
	};

	return (
		<SettingsGroup label={t("voice.myVoices")} testid="voice-library">
			{mine.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t("voice.myVoices.empty")}</p>
			) : (
				<ul className="divide-y divide-border rounded-md border border-border">
					{mine.map((voice) => (
						<li key={voice.id} className="flex items-center gap-3 px-3 py-2">
							<span className="min-w-0 flex-1">
								<span className="block wrap-anywhere text-sm font-medium">{displayName(voice)}</span>
								<span className="block wrap-anywhere text-xs text-muted-foreground">
									{voice.kind === "clone" ? t("voice.myVoices.clone") : t("voice.myVoices.design")}
									{voice.description ? ` · ${voice.description}` : ""}
								</span>
							</span>
							<button type="button" className={BUTTON} disabled={playing !== null} onClick={() => void preview(voice)}>
								<PlayIcon className="size-3.5" />{t("voice.preview")}
							</button>
							<button type="button" aria-label={t("voice.delete")} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-destructive"
								onClick={() => void remove(voice)}>
								<Trash2Icon className="size-4" />
							</button>
						</li>
					))}
				</ul>
			)}

			<div className="flex gap-2">
				<button type="button" className={cn(BUTTON, mode === "design" && "border-primary text-primary")} onClick={() => setMode(mode === "design" ? null : "design")}>
					{t("voice.new.design")}
				</button>
				<button type="button" className={cn(BUTTON, mode === "clone" && "border-primary text-primary")} onClick={() => setMode(mode === "clone" ? null : "clone")}>
					{t("voice.new.clone")}
				</button>
			</div>
			{mode && (
				<div className="rounded-md border border-border p-3">
					<p className="mb-3 text-xs text-muted-foreground">{t("voice.needsVox")}</p>
					{mode === "design" ? <DesignForm onSaved={() => { setMode(null); refresh(); }} /> : <CloneForm onSaved={() => { setMode(null); refresh(); }} />}
				</div>
			)}

			<SettingsRow label={t("voice.defaultVoice")}>
				<ThinSelect value={chosen} ariaLabel={t("voice.defaultVoice")} testid="voice-default" onChange={(value) => { setDefaultVoice(value); setChosen(value); }}>
					<option value="">{t("voice.defaultVoice.auto")}</option>
					{mine.map((voice) => <option key={voice.id} value={voice.id}>{displayName(voice)}</option>)}
					{presets.map((voice) => <option key={voice.id} value={voice.id}>{voice.description}</option>)}
					{online.length > 0 && <optgroup label={t("voice.engine.edge")}>
						{online.map((voice) => <option key={voice.id} value={voice.id}>{voice.description}</option>)}
					</optgroup>}
				</ThinSelect>
			</SettingsRow>
			<SettingsRow label={t("voice.sceneVoices")}>
				<ThinSelect value={scene} ariaLabel={t("voice.sceneVoices")} testid="voice-scene" onChange={(value) => {
					const next = value === "natural" ? "natural" : "fast";
					setSceneVoiceQuality(next);
					setScene(next);
				}}>
					<option value="fast">{t("voice.sceneVoices.fast")}</option>
					<option value="natural">{t("voice.sceneVoices.natural")}</option>
				</ThinSelect>
			</SettingsRow>
			{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
		</SettingsGroup>
	);
}

export function VoiceSection() {
	const [health, setHealth] = useState<Health | null | "down">(null);
	const [setup, setSetup] = useState<SpeechSetupState | null>(null);
	const [voices, setVoices] = useState<SpeechVoice[]>([]);
	const refresh = useCallback(() => {
		void fetch("/api/speech/health", { cache: "no-store" })
			.then(async (response) => setHealth(response.ok ? ((await response.json()) as Health) : "down"))
			.catch(() => setHealth("down"));
		void fetch("/api/speech/setup", { cache: "no-store" })
			.then(async (response) => setSetup(response.ok ? ((await response.json()) as SpeechSetupState) : null))
			.catch(() => setSetup(null));
		void fetch("/api/speech/voices", { cache: "no-store" })
			.then(async (response) => setVoices(response.ok ? ((await response.json()) as SpeechVoice[]) : []))
			.catch(() => setVoices([]));
	}, []);
	useEffect(() => {
		refresh();
		const activeInstall = setup?.phase === "downloading" || setup?.phase === "extracting" || setup?.phase === "starting";
		const timer = setInterval(refresh, activeInstall ? 600 : 15_000);
		return () => clearInterval(timer);
	}, [refresh, setup?.phase]);
	return (
		<div data-testid="voice-section">
			<ServiceGroup health={health} setup={setup} refresh={refresh} />
			<DevicesGroup />
			<VoicesGroup voices={voices} refresh={refresh} />
		</div>
	);
}
