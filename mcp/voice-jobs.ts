import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";
import type { SpeechAnalysis } from "../components/speech/types.ts";
import { audioFormat, capabilitySigner, MAX_BYTES, MAX_DURATION_S, RESULT_GRACE_MS, UPLOAD_TTL_MS, VoiceError } from "./voice-capability.ts";

// One server per directory is an operator contract. An old PID is not evidence
// of ownership on Windows: it can already belong to an unrelated new process.
const localOwners = new Set<string>();
export const DEFAULT_VOICE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export type VoiceStatus = "waiting_for_audio" | "queued" | "running" | "done" | "error" | "expired";
export interface VoiceResult {
	transcript: string;
	grading: { score: number | null; max_score: number | null; teacher_feedback: string };
	pronunciation: { acoustic_score: number | null; calibrated: false; weak_words: unknown[]; phoneme_patterns: unknown[]; wpm: number | null; pauses: unknown; fillers: string[]; pitch_range: number | null; quality_flags: string[] };
	spoken_summary: string;
	review_hint?: "good" | "hard" | "again";
}
export interface VoiceJob {
	answer_as?: "spoken" | "text"; practice?: boolean; audio_url?: string;
	id: string; session_id: string; question_id: string; prompt_text: string; expected_text?: string; lang: string;
	created_at: number; expires_at: number; status: VoiceStatus; used_at?: number; receiving?: boolean; upload_total?: number;
	format?: string; stated_confidence?: number; analysis?: SpeechAnalysis; result?: VoiceResult;
	error?: { code: string; message: string }; analysis_ms?: number; from?: number;
	phase?: "analyzing" | "grading"; grading_started_at?: number; next_grade_at?: number;
	grade_attempts?: number; turn_observed?: boolean; post_acknowledged?: boolean; teacher_feedback?: string;
}
export interface VoiceDeps {
	question(session: string): Promise<{ id: string; prompt: string; expected?: string; answer_as?: "spoken" | "text" }>;
	transcode(input: string, output: string, signal: AbortSignal, format?: string): Promise<void>;
	analyze(wav: string, job: VoiceJob, signal: AbortSignal): Promise<SpeechAnalysis>;
	/** One bounded observation/submission step; undefined means poll again. */
	grade(job: VoiceJob, save: () => void, signal: AbortSignal): Promise<VoiceResult | undefined>;
}

export class VoiceJobs {
	private jobs = new Map<string, VoiceJob>();
	private signer;
	private active?: Promise<void>;
	private controller = new AbortController();
	private closed = false;
	private cleanupTimer: ReturnType<typeof setInterval>;
	private lock: string;
	constructor(public dir: string, private deps: VoiceDeps, private now = Date.now, private options: { retentionMs?: number; analysisTimeoutMs?: number; practiceDir?: string } = {}) {
		this.dir = path.resolve(dir);
		if (localOwners.has(this.dir)) throw new Error("Voice directory is already owned in this process.");
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.lock = path.join(dir, "worker.lock");
		this.signer = capabilitySigner(dir);
		// Diagnostic metadata only; never use a persisted PID as a startup gate.
		fs.writeFileSync(this.lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() - process.uptime() * 1000 }), { mode: 0o600 });
		if (options.practiceDir) fs.mkdirSync(options.practiceDir, { recursive: true });
        for (const jobDir of [dir, ...(options.practiceDir ? [options.practiceDir] : [])])
        for (const file of fs.readdirSync(jobDir).filter(f => /^[A-Za-z0-9_-]{32}\.json$/.test(f))) {
			let job: VoiceJob;
			try {
				job = JSON.parse(fs.readFileSync(path.join(jobDir, file), "utf8")) as VoiceJob;
				if (`${job.id}.json` !== file || !Number.isFinite(job.expires_at) || !["waiting_for_audio", "queued", "running", "done", "error", "expired"].includes(job.status) || typeof job.session_id !== "string" || typeof job.question_id !== "string") throw new Error("Invalid voice job record.");
			} catch {
				fs.renameSync(path.join(jobDir, file), path.join(jobDir, `${file}.corrupt-${randomBytes(6).toString("hex")}`));
				this.deleteAudioSync({ id: file.slice(0, -5) } as VoiceJob);
				continue;
			}
			if (job.receiving && job.upload_total !== undefined) job.receiving = false;
			if (job.receiving) { job.receiving = false; job.status = "error"; job.error = { code: "upload_interrupted", message: "上传中断，请重新获取录音链接。" }; }
			if (job.status === "running" && job.phase !== "grading") job.status = "queued";
			this.jobs.set(job.id, job);
			this.save(job);
			if (job.status === "error") this.deleteAudioSync(job);
		}
		localOwners.add(this.dir);
		this.cleanup();
		this.cleanupTimer = setInterval(() => { this.cleanup(); this.kick(); }, 60_000);
		this.cleanupTimer.unref();
		this.kick();
	}
	private file(id: string, extension: string) { return path.join(this.jobs.get(id)?.practice && this.options.practiceDir ? this.options.practiceDir : this.dir, `${id}.${extension}`); }
	private save(job: VoiceJob) { writeFileAtomicSync(this.file(job.id, "json"), JSON.stringify(job, null, "\t"), { mode: 0o600 }); }
	get(id: string): VoiceJob {
		this.cleanup();
		const job = this.jobs.get(id);
		if (!job) throw new VoiceError("unknown_job", "找不到录音任务。", 404);
		if (job.status === "waiting_for_audio" && this.now() >= job.expires_at) { job.status = "expired"; this.save(job); }
		return job;
	}
	/** Bound HMAC-only check for p0-auth before capability rate-limit charging. */
	verifyCapability(token: string): boolean { return this.signer.verifyCapability(token); }
	capability(token: string, upload = false) {
		const job = this.get(this.signer.verify(token));
		if (this.now() >= job.expires_at + (upload ? 0 : RESULT_GRACE_MS)) throw new VoiceError("expired", "录音链接已过期，请重新获取。", 410);
		return job;
	}
	async preparePractice(text: string, lang: string, audio_url: string, base: string) {
        const job: VoiceJob = { id: randomBytes(24).toString("base64url"), session_id: "language-practice", question_id: "shadow", prompt_text: text, expected_text: text, lang, practice: true, audio_url, created_at: this.now(), expires_at: this.now() + UPLOAD_TTL_MS, status: "waiting_for_audio" };
        this.jobs.set(job.id, job); this.save(job);
        return { job_id: job.id, record_url: `${base}/r/${this.signer.sign(job.id)}` };
    }
    async prepare(args: { session_id: string; prompt_text?: string; expected_text?: string; lang?: string }, base: string) {
		const q = await this.deps.question(args.session_id);
		let job = [...this.jobs.values()].find(j => j.session_id === args.session_id && j.question_id === q.id && !["expired", "error"].includes(j.status) && (j.used_at || j.expires_at > this.now()));
		if (!job) {
			job = { id: randomBytes(24).toString("base64url"), session_id: args.session_id, question_id: q.id, prompt_text: args.prompt_text ?? q.prompt,
				answer_as: q.answer_as, expected_text: args.expected_text ?? q.expected, lang: args.lang ?? "en", created_at: this.now(), expires_at: this.now() + UPLOAD_TTL_MS, status: "waiting_for_audio" };
			this.jobs.set(job.id, job); this.save(job);
		}
		const token = this.signer.sign(job.id);
		return { record_url: `${base}/r/${token}`, upload_url: `${base}/upload/${token}`, audio_ref: job.id, job_id: job.id, expires_at: new Date(job.expires_at).toISOString(), max_bytes: MAX_BYTES, max_duration_s: MAX_DURATION_S };
	}
	async upload(job: VoiceJob, chunks: AsyncIterable<Uint8Array>) {
		if (this.now() >= job.expires_at) throw new VoiceError("expired", "录音链接已过期，请重新获取。", 410);
		if (job.used_at !== undefined || job.status !== "waiting_for_audio") throw new VoiceError("already_used", "录音已发送，请等待结果；此链接只能发送一次。", 409);
		job.used_at = this.now(); job.receiving = true; this.save(job); // no await before the durable claim
		const file = this.file(job.id, "audio");
		let handle;
		try {
			handle = await open(file, "wx", 0o600);
			let size = 0;
			for await (const chunk of chunks) {
				size += chunk.length;
				if (size > MAX_BYTES) throw new VoiceError("too_large", "音频不能超过 25 MB。", 413);
				await handle.writeFile(chunk);
			}
			await handle.sync(); await handle.close(); handle = undefined;
			// Scan past ID3 metadata only after streaming has enforced the 5 MiB cap.
			job.format = audioFormat(await readFile(file));
			job.receiving = false; job.status = "queued"; this.save(job); this.kick();
			return this.status(job.id);
		} catch (e) {
			await handle?.close(); await unlink(file).catch(() => {});
			job.receiving = false;
			const error = e instanceof VoiceError ? e : new VoiceError("upload_interrupted", "上传中断，请重新获取链接。新录音页支持保存录音并继续上传。", 400);
			this.fail(job, error); throw error;
		}
	}
	async uploadChunk(job: VoiceJob, chunks: AsyncIterable<Uint8Array>, offset: number, total: number) {
		if (this.now() >= job.expires_at) throw new VoiceError("expired", "录音链接已过期，请重新获取。", 410);
		if (job.used_at !== undefined || job.status !== "waiting_for_audio" || job.receiving) throw new VoiceError("already_used", "录音已发送或正在接收，请查询状态。", 409);
		if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_BYTES || !Number.isSafeInteger(offset) || offset < 0) throw new VoiceError("invalid_range", "上传大小、分块或偏移无效。", 400);
		if (offset !== this.uploadOffset(job) || (job.upload_total !== undefined && job.upload_total !== total)) throw new VoiceError("offset_mismatch", "请查询服务器进度后继续上传。", 409);
		job.upload_total = total; job.receiving = true; this.save(job);
		let handle;
		try {
			handle = await open(this.file(job.id, "audio"), "a", 0o600);
			let received = offset, chunkBytes = 0;
			for await (const chunk of chunks) {
				chunkBytes += chunk.length;
				if (chunkBytes > 256 * 1024 || received + chunk.length > total) throw new VoiceError("invalid_range", "上传大小、分块或偏移无效。", 413);
				await handle.writeFile(chunk); received += chunk.length;
			}
			await handle.sync();
			if (received === total) {
				job.format = audioFormat(await readFile(this.file(job.id, "audio")));
				job.used_at = this.now(); job.status = "queued";
			}
		} finally {
			await handle?.close(); job.receiving = false; this.save(job);
		}
		this.kick(); return this.status(job.id);
	}
	private uploadOffset(job: VoiceJob) {
		try { return fs.statSync(this.file(job.id, "audio")).size; }
		catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return job.used_at !== undefined ? job.upload_total ?? 0 : 0; throw e; }
	}

	async submit(args: { session_id: string; audio_ref?: string; audio_base64?: string; expected_text?: string; stated_confidence?: number; client_transcript?: string; wait?: boolean }, base: string) {
		if (Boolean(args.audio_ref) === Boolean(args.audio_base64)) throw new VoiceError("audio_required", "Supply exactly one of audio_ref or audio_base64.");
		let job: VoiceJob;
		if (args.audio_ref) {
			job = this.get(args.audio_ref);
			if (job.session_id !== args.session_id) throw new VoiceError("wrong_session", "Audio belongs to another session.", 403);
			if (args.expected_text !== undefined && args.expected_text !== job.expected_text) {
				if (job.status !== "waiting_for_audio") throw new VoiceError("metadata_locked", "Set expected_text before uploading; analysis has already been queued.", 409);
				job.expected_text = args.expected_text;
			}
			if (args.stated_confidence !== undefined && args.stated_confidence !== job.stated_confidence) {
				if (job.from !== undefined || ["done", "error"].includes(job.status)) throw new VoiceError("metadata_locked", "Confidence cannot change after grading starts.", 409);
				job.stated_confidence = args.stated_confidence;
			}
			this.save(job);
		} else {
			const encoded = args.audio_base64!;
			if (encoded.length >= 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new VoiceError("invalid_base64", "Supply valid base64 under 1 MB, without a data URL prefix.");
			job = this.get((await this.prepare(args, base)).job_id);
			if (job.status === "waiting_for_audio") {
				job.stated_confidence = args.stated_confidence; this.save(job);
				await this.upload(job, (async function* () { yield Buffer.from(encoded, "base64"); })());
			}
		}
		// client_transcript is reference only: never used for recognition or grading.
		if (args.wait) {
			const deadline = Date.now() + 90_000;
			while (["queued", "running"].includes(job.status) && Date.now() < deadline) { this.kick(); await new Promise(r => setTimeout(r, 100)); }
		}
		return this.status(job.id);
	}
	status(id: string) {
		const job = this.get(id);
		this.kick(); // Polls drive bounded teacher observations after audio analysis.
		return { job_id: id, status: job.status, upload_used: job.used_at !== undefined, upload_offset: this.uploadOffset(job), upload_total: job.upload_total ?? null, eta_s: job.status === "queued" ? 20 * ([...this.jobs.values()].filter(j => j.status === "queued").indexOf(job) + 1) : job.status === "running" ? 20 : null,
			...(job.phase ? { phase: job.phase } : {}),
			...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}), ...(job.analysis_ms !== undefined ? { analysis_ms: job.analysis_ms } : {}) };
	}
	private fail(job: VoiceJob, error: unknown) {
		job.status = "error";
		job.error = error instanceof VoiceError ? { code: error.code, message: error.message } : { code: "voice_failed", message: "语音处理失败，请检查 LearnHarness、lh-speech 和 ffmpeg 后重新获取链接。" };
		this.save(job);
		this.deleteAudioSync(job);
	}
	private kick() {
		if (this.active || this.closed) return;
		this.active = this.run().finally(() => { this.active = undefined; if (!this.closed && [...this.jobs.values()].some(j => j.status === "queued")) this.kick(); });
	}
	private async run() {
		for (const job of this.jobs.values()) {
			if (this.closed) return;
			if (job.status !== "queued" && !(job.status === "running" && job.phase === "grading" && (job.next_grade_at ?? 0) <= this.now())) continue;
			job.status = "running"; this.save(job);
			try {
				if (!job.analysis) {
					job.phase = "analyzing"; this.save(job);
					const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.options.analysisTimeoutMs ?? 180_000)]);
					const started = Date.now();
					await this.deps.transcode(this.file(job.id, "audio"), this.file(job.id, "wav"), signal, job.format);
					job.analysis = await this.deps.analyze(this.file(job.id, "wav"), job, signal);
					if (!job.analysis.transcript?.trim()) throw new VoiceError("empty_transcript", "没有听清语音，请重新录音。语音服务可能尚未就绪。");
					job.analysis_ms = Date.now() - started; this.save(job);
				}
				await this.deleteAudio(job);
				job.phase = "grading"; job.grading_started_at ??= this.now(); this.save(job);
				job.result = await this.deps.grade(job, () => this.save(job), this.controller.signal);
				if (job.result) job.status = "done";
				else job.next_grade_at = Math.max(job.next_grade_at ?? 0, this.now() + 1000);
				this.save(job);
			} catch (e) {
				if (this.closed) { if (job.phase !== "grading") job.status = "queued"; this.save(job); }
				else if (job.analysis && e instanceof VoiceError && ["session_busy", "learnharness_offline"].includes(e.code)) {
					job.phase = "grading"; job.next_grade_at = this.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, job.grade_attempts ?? 0)); job.grade_attempts = (job.grade_attempts ?? 0) + 1; this.save(job);
				} else this.fail(job, e);
			}
		}
	}
	private async deleteAudio(job: VoiceJob) { await Promise.all(["audio", "wav"].map(ext => unlink(this.file(job.id, ext)).catch(e => { if (e.code !== "ENOENT") throw e; }))); }
	private deleteAudioSync(job: VoiceJob) { for (const ext of ["audio", "wav"]) { try { fs.unlinkSync(this.file(job.id, ext)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } } }
	private cleanup() {
		const configured = Number(process.env.LH_VOICE_RETENTION_DAYS ?? 7);
		const retention = this.options.retentionMs ?? (Number.isFinite(configured) && configured >= 0 ? configured * 86_400_000 : DEFAULT_VOICE_RETENTION_MS);
		for (const job of this.jobs.values()) {
			if (job.status === "waiting_for_audio" && !job.receiving && this.now() >= job.expires_at) { job.status = "expired"; this.save(job); }
			if (!["running", "queued"].includes(job.status) && !job.receiving && this.now() >= job.expires_at + RESULT_GRACE_MS) {
				this.deleteAudioSync(job);
				if (this.now() >= job.expires_at + RESULT_GRACE_MS + retention) {
					try { fs.unlinkSync(this.file(job.id, "json")); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
					this.jobs.delete(job.id);
				}
			}
		}
	}
	async close() {
		this.closed = true; clearInterval(this.cleanupTimer); this.controller.abort(); await this.active;
		localOwners.delete(this.dir);
		try { fs.unlinkSync(this.lock); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
	}
}

export type VoiceService = Pick<VoiceJobs, "preparePractice" | "prepare" | "submit" | "status" | "get" | "verifyCapability" | "capability" | "upload" | "uploadChunk" | "close">;
/** Voice storage failures must not take down the seven unrelated MCP tools. */
export function startVoiceJobs(dir: string, deps: VoiceDeps, report: (message: string) => void = console.error, options: { practiceDir?: string } = {}): VoiceService {
	try { return new VoiceJobs(dir, deps, Date.now, options); }
	catch {
		report("Voice initialization failed; voice is disabled. Check the private voice data directory. Other MCP tools remain available.");
		const unavailable = (): never => { throw new VoiceError("voice_unavailable", "Voice is disabled; check the voice data directory and restart the MCP when convenient.", 503); };
		return { preparePractice: async () => unavailable(), prepare: async () => unavailable(), submit: async () => unavailable(), status: unavailable, get: unavailable, verifyCapability: () => false, capability: unavailable, upload: async () => unavailable(), uploadChunk: async () => unavailable(), close: async () => {} };
	}
}
