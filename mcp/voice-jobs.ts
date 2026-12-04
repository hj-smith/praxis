import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";
import type { SpeechAnalysis } from "../components/speech/types.ts";
import { capabilitySigner, VoiceError } from "./voice-capability.ts";

const localOwners = new Set<string>();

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
	created_at: number; expires_at?: number; status: VoiceStatus; used_at?: number; receiving?: boolean; upload_total?: number;
	link_id?: string; stated_confidence?: number; analysis?: SpeechAnalysis; result?: VoiceResult;
	error?: { code: string; message: string }; analysis_ms?: number; from?: number;
	phase?: "analyzing" | "grading"; grading_started_at?: number; next_grade_at?: number;
	grade_attempts?: number; turn_observed?: boolean; post_acknowledged?: boolean; teacher_feedback?: string;
}
export interface VoiceDeps {
	question(session: string): Promise<{ id: string; prompt: string; expected?: string; answer_as?: "spoken" | "text" }>;
	transcode(input: string, output: string, signal: AbortSignal): Promise<void>;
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
	private gradingTimer: ReturnType<typeof setInterval>;
	constructor(public dir: string, private deps: VoiceDeps, private now = Date.now, private options: { analysisTimeoutMs?: number; practiceDir?: string } = {}) {
		this.dir = path.resolve(dir);
		if (localOwners.has(this.dir)) throw new Error("Voice directory is already owned in this process.");
		this.signer = capabilitySigner(dir);
		if (options.practiceDir) fs.mkdirSync(options.practiceDir, { recursive: true });
        for (const jobDir of [dir, ...(options.practiceDir ? [options.practiceDir] : [])])
        for (const file of fs.readdirSync(jobDir).filter(f => /^[A-Za-z0-9_-]{32}\.json$/.test(f))) {
			let job: VoiceJob;
			try {
				job = JSON.parse(fs.readFileSync(path.join(jobDir, file), "utf8")) as VoiceJob;
				if (`${job.id}.json` !== file || !["waiting_for_audio", "queued", "running", "done", "error", "expired"].includes(job.status) || typeof job.session_id !== "string" || typeof job.question_id !== "string") throw new Error("Invalid voice job record.");
			} catch {
				fs.renameSync(path.join(jobDir, file), path.join(jobDir, `${file}.corrupt-${randomBytes(6).toString("hex")}`));
				this.deleteAudioSync({ id: file.slice(0, -5) } as VoiceJob);
				continue;
			}
			if (job.status === "expired") job.status = job.used_at === undefined ? "waiting_for_audio" : job.result ? "done" : "error";
			if (job.receiving && job.upload_total !== undefined) job.receiving = false;
			if (job.receiving) { job.receiving = false; job.status = "error"; job.error = { code: "upload_interrupted", message: "上传中断，可以用同一链接重传。" }; }
			if (job.status === "running" && job.phase !== "grading") job.status = "queued";
			this.jobs.set(job.id, job);
			this.save(job);
			if (job.status === "error") this.deleteAudioSync(job);
		}
		localOwners.add(this.dir);
		this.gradingTimer = setInterval(() => this.kick(), 60_000);
		this.gradingTimer.unref();
		this.kick();
	}
	private file(id: string, extension: string) { return path.join(this.jobs.get(id)?.practice && this.options.practiceDir ? this.options.practiceDir : this.dir, `${id}.${extension}`); }
	private save(job: VoiceJob) { writeFileAtomicSync(this.file(job.id, "json"), JSON.stringify(job, null, "\t"), { mode: 0o600 }); }
	get(id: string): VoiceJob {
		const job = this.jobs.get(id);
		if (!job) throw new VoiceError("unknown_job", "找不到录音任务。", 404);
		return job;
	}
	verifyCapability(token: string): boolean { return this.signer.verifyCapability(token); }
	capability(token: string) { return this.get(this.signer.verify(token)); }

	private createJob(input: Pick<VoiceJob, "session_id" | "question_id" | "prompt_text" | "expected_text" | "answer_as" | "lang" | "practice" | "audio_url" | "link_id" | "stated_confidence">, created_at = this.now()) {
		const job: VoiceJob = { ...input, id: randomBytes(24).toString("base64url"), created_at, status: "waiting_for_audio" };
		this.jobs.set(job.id, job);
		this.save(job);
		return job;
	}
	async preparePractice(text: string, lang: string, audio_url: string, base: string) {
		const job = this.createJob({ session_id: "language-practice", question_id: "shadow", prompt_text: text, expected_text: text, lang, practice: true, audio_url });
		return { job_id: job.id, record_url: `${base}/r/${this.signer.sign(job.id)}` };
	}
	private async prepareJob(args: { session_id: string; prompt_text?: string; expected_text?: string; lang?: string }) {
		const q = await this.deps.question(args.session_id);
		return [...this.jobs.values()].find(j => !j.link_id && !j.practice && j.session_id === args.session_id && j.question_id === q.id)
			?? this.createJob({ session_id: args.session_id, question_id: q.id, prompt_text: args.prompt_text ?? q.prompt,
				answer_as: q.answer_as, expected_text: args.expected_text ?? q.expected, lang: args.lang ?? "en" });
	}
	async prepare(args: { session_id: string; prompt_text?: string; expected_text?: string; lang?: string }, base: string) {
		const job = await this.prepareJob(args);
		const token = this.signer.sign(job.id);
		return { record_url: `${base}/r/${token}`, upload_url: `${base}/upload/${token}`, audio_ref: job.id, job_id: job.id };
	}
	private latest(root: VoiceJob) {
		let latest = root;
		for (const job of this.jobs.values()) {
			if (job.link_id === root.id && job.created_at >= latest.created_at) latest = job;
		}
		return latest;
	}
	linkStatus(root: VoiceJob) { return this.status(this.latest(root).id); }
	private newRecording(job: VoiceJob) {
		if (job.status === "waiting_for_audio" && job.used_at === undefined && !job.receiving && job.upload_total === undefined) return job;
		const root = job.link_id ? this.get(job.link_id) : job;
		const { session_id, question_id, prompt_text, expected_text, answer_as, lang, practice, audio_url, stated_confidence } = job;
		return this.createJob({ session_id, question_id, prompt_text, expected_text, answer_as, lang, practice, audio_url, stated_confidence, link_id: root.id },
			Math.max(this.now(), this.latest(root).created_at + 1));
	}
	async upload(root: VoiceJob, chunks: AsyncIterable<Uint8Array>, metadata: { expected_text?: string; stated_confidence?: number } = {}) {
		const job = this.newRecording(root);
		Object.assign(job, metadata);
		job.used_at = this.now(); job.receiving = true; this.save(job);
		const file = this.file(job.id, "audio");
		let handle;
		try {
			handle = await open(file, "wx", 0o600);
			let size = 0;
			for await (const chunk of chunks) { await handle.writeFile(chunk); size += chunk.length; }
			await handle.sync(); await handle.close(); handle = undefined;
			job.upload_total = size;
			job.receiving = false; job.status = "queued"; this.save(job); this.kick();
			return this.status(job.id);
		} catch (error) {
			await handle?.close();
			job.receiving = false;
			this.fail(job, error);
			throw error;
		}
	}
	async uploadChunk(root: VoiceJob, chunks: AsyncIterable<Uint8Array>, offset: number, total: number, replaceJobId?: string) {
		if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new VoiceError("invalid_range", "上传大小、分块或偏移无效。", 400);
		let job = this.latest(root);
		if (replaceJobId !== undefined) {
			if (offset !== 0 || job.id !== replaceJobId || job.receiving) {
				throw new VoiceError("offset_mismatch", "上传任务已改变，请重试。", 409);
			}
			job = this.newRecording(job);
		}
		if (job.status !== "waiting_for_audio" || job.used_at !== undefined) {
			if (offset !== 0) throw new VoiceError("offset_mismatch", "请查询服务器进度后继续上传。", 409);
			job = this.newRecording(root);
		}
		if (job.receiving || offset !== this.uploadOffset(job) || (job.upload_total !== undefined && job.upload_total !== total)) throw new VoiceError("offset_mismatch", "请查询服务器进度后继续上传。", 409);
		job.upload_total = total; job.receiving = true; this.save(job);
		let handle;
		try {
			handle = await open(this.file(job.id, "audio"), "a", 0o600);
			let received = offset;
			for await (const chunk of chunks) {
				if (received + chunk.length > total) throw new VoiceError("invalid_range", "上传超过声明的文件大小。", 400);
				await handle.writeFile(chunk); received += chunk.length;
			}
			await handle.sync();
			if (received === total) {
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

	async submit(args: { session_id: string; audio_ref?: string; audio_base64?: string; expected_text?: string; stated_confidence?: number; client_transcript?: string; wait?: boolean }, _base: string) {
		if (Boolean(args.audio_ref) === Boolean(args.audio_base64)) throw new VoiceError("audio_required", "Supply exactly one of audio_ref or audio_base64.");
		const metadata = {
			...(args.expected_text === undefined ? {} : { expected_text: args.expected_text }),
			...(args.stated_confidence === undefined ? {} : { stated_confidence: args.stated_confidence }),
		};
		let job: VoiceJob;
		if (args.audio_ref) {
			job = this.get(args.audio_ref);
			if (job.session_id !== args.session_id) throw new VoiceError("wrong_session", "Audio belongs to another session.", 403);
			Object.assign(job, metadata);
			this.save(job);
		} else {
			const encoded = args.audio_base64!;
			const audio = Buffer.from(encoded, "base64");
			if (audio.toString("base64") !== encoded) throw new VoiceError("invalid_base64", "Supply valid base64 without a data URL prefix.");
			const prepared = await this.prepareJob(args);
			const result = await this.upload(prepared, (async function* () { yield audio; })(), metadata);
			job = this.get(result.job_id);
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
		job.error = error instanceof VoiceError ? { code: error.code, message: error.message } : { code: "voice_failed", message: error instanceof Error ? error.message : String(error) };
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
					const signal = this.options.analysisTimeoutMs === undefined ? this.controller.signal
						: AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.options.analysisTimeoutMs)]);
					const started = Date.now();
					await this.deps.transcode(this.file(job.id, "audio"), this.file(job.id, "wav"), signal);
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
	async close() {
		this.closed = true; clearInterval(this.gradingTimer); this.controller.abort(); await this.active;
		localOwners.delete(this.dir);
	}
}

export type VoiceService = Pick<VoiceJobs, "preparePractice" | "prepare" | "submit" | "status" | "get" | "verifyCapability" | "capability" | "linkStatus" | "upload" | "uploadChunk" | "close">;
/** Voice storage failures must not take down the seven unrelated MCP tools. */
export function startVoiceJobs(dir: string, deps: VoiceDeps, report: (message: string) => void = console.error, options: { practiceDir?: string } = {}): VoiceService {
	try { return new VoiceJobs(dir, deps, Date.now, options); }
	catch (error) {
		report(`MCP startVoiceJobs ${error instanceof Error ? error.constructor.name : typeof error}`);
		const message = error instanceof Error ? error.message : String(error);
		const unavailable = (): never => { throw new VoiceError("voice_unavailable", message, 503); };
		return { preparePractice: async () => unavailable(), prepare: async () => unavailable(), submit: async () => unavailable(), status: unavailable, get: unavailable, verifyCapability: () => false, capability: unavailable, linkStatus: unavailable, upload: async () => unavailable(), uploadChunk: async () => unavailable(), close: async () => {} };
	}
}
