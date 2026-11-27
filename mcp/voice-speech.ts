import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readFile, stat } from "node:fs/promises";
import type { LhMessage } from "../src/core/index.ts";
import type { SpeechAnalysis } from "../components/speech/types.ts";
import { analysisSummary } from "../components/speech/recognize.ts";
import { answerFromReply, pendingQuestion, renderBlocks } from "./session-text.ts";
import type { VoiceDeps, VoiceJob, VoiceResult } from "./voice-jobs.ts";
import { audioFormat, MAX_BYTES, MAX_DURATION_S, VoiceError } from "./voice-capability.ts";
import { createSpeechProxy } from "../src/server/speech.ts";
import path from "node:path";
import { movAudioDecoder } from "./voice-mov.ts";
import { assertAudioOnlyOgg, assertAudioOnlyWebm } from "./voice-track-guards.ts";

function audioDecoder(format: string, bytes: Buffer): string {
	if (format === "mp3") return "mp3float";
	if (format === "mp4") return movAudioDecoder(bytes);
	if (format === "webm" || format === "ogg") {
		if (format === "webm") assertAudioOnlyWebm(bytes); else assertAudioOnlyOgg(bytes);
		if (bytes.includes(Buffer.from("A_OPUS")) || bytes.includes(Buffer.from("OpusHead"))) return "opus";
		if (bytes.includes(Buffer.from("A_VORBIS")) || bytes.includes(Buffer.from("vorbis"))) return "vorbis";
	}
	if (format === "wav") {
		for (let offset = 12; offset + 24 <= bytes.length;) {
			const length = bytes.readUInt32LE(offset + 4);
			if (bytes.toString("ascii", offset, offset + 4) === "fmt " && length >= 16) {
				let encoding = bytes.readUInt16LE(offset + 8);
				if (encoding === 0xfffe && length >= 40 && offset + 48 <= bytes.length) encoding = bytes.readUInt16LE(offset + 32);
				const bits = bytes.readUInt16LE(offset + 22);
				if (encoding === 1 && [8, 16, 24, 32].includes(bits)) return bits === 8 ? "pcm_u8" : `pcm_s${bits}le`;
				if (encoding === 3 && [32, 64].includes(bits)) return `pcm_f${bits}le`;
				break;
			}
			offset += 8 + length + (length % 2);
		}
	}
	throw new VoiceError("unsupported_codec", "音频编码不支持，请使用 Opus/Vorbis、AAC/ALAC、PCM WAV 或 MP3。", 415);
}

export async function transcodeAudio(input: string, output: string, signal: AbortSignal, detected?: string) {
	if ((await stat(input)).size > MAX_BYTES) throw new VoiceError("too_large", "音频不能超过 25 MB。", 413);
	const bytes = await readFile(input);
	const format = audioFormat(bytes);
	if (detected && detected !== format) throw new VoiceError("invalid_audio", "音频格式与上传记录不一致。", 415);
	const decoder = audioDecoder(format, bytes);
	const seekable = format === "mp4";
	const inputArgs = seekable
		? ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp", "-f", "mov", "-enable_drefs", "0", "-c:a", decoder, "-i", path.resolve(input)]
		: ["-protocol_whitelist", "pipe", "-format_whitelist", format, "-f", format, "-c:a", decoder, "-i", "pipe:0"];
	try {
		const child = spawn(process.env.LH_FFMPEG_PATH ?? "ffmpeg", ["-nostdin", "-v", "error", "-xerror", ...inputArgs, "-map", "0:a:0", "-vn", "-t", String(MAX_DURATION_S + 1), "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"], { signal, timeout: 60_000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
		let diagnostics = 0;
		child.stderr.on("data", chunk => { diagnostics += chunk.length; if (diagnostics > 32 * 1024) child.kill(); });
		const exited = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", code => code === 0 ? resolve() : reject(new Error("ffmpeg rejected audio"))); });
		let size = 0;
		const bounded = new Transform({ transform(chunk, _encoding, callback) { size += chunk.length; callback(size > (MAX_DURATION_S + 1) * 32_000 + 1024 ? new Error("Decoded audio exceeds limit") : null, chunk); } });
		try {
			if (seekable) child.stdin.end();
			const feed = seekable ? Promise.resolve() : pipeline(Readable.from([bytes]), child.stdin).catch(error => {
				// -t can legitimately stop consuming an overlong stream. The exit
				// status and decoded-size check still decide whether it is valid.
				if (!["EPIPE", "EOF", "ERR_STREAM_PREMATURE_CLOSE"].includes(error.code)) throw error;
			});
			await Promise.all([exited, feed, pipeline(child.stdout, bounded, createWriteStream(output, { mode: 0o600 }))]);
		} finally { if (child.exitCode === null) child.kill(); }
	} catch (e) {
		throw new VoiceError((e as NodeJS.ErrnoException).code === "ENOENT" ? "ffmpeg_missing" : "decode_failed", (e as NodeJS.ErrnoException).code === "ENOENT" ? "ffmpeg is missing; install it on PATH or set LH_FFMPEG_PATH." : "音频无法解码或转码超时，请重新录音。", 422);
	}
	// ffmpeg emits at most 121 seconds. Reject rather than silently truncate overlong uploads.
	if ((await stat(output)).size > MAX_DURATION_S * 16_000 * 2 + 100) throw new VoiceError("too_long", "录音不能超过 600 秒。", 422);
}

export function voiceResult(analysis: SpeechAnalysis, teacher: string): VoiceResult {
	// Open spoken answers have no structured numeric grade in the desktop contract.
	// Only accept a teacher's explicitly labelled score; never derive one from GOP.
	const match = /(?:得分|评分|分数|score)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?)|分)/i.exec(teacher);
	const score = match ? Number(match[1]) : null;
	const max = match ? Number(match[2] ?? 100) : null;
	const valid = score !== null && max !== null && max > 0 && score >= 0 && score <= max;
	const flags = [...analysis.notes];
	if (analysis.scoringMode !== "phoneme-gop") flags.push("acoustic_scoring_unavailable");
	if (analysis.loudness?.quiet) flags.push("quiet");
	if (analysis.loudness?.clipped) flags.push("clipped");
	const pattern = analysis.pronunciation?.patterns[0];
	const word = analysis.pronunciation?.weakWords[0];
	const tip = analysis.loudness?.quiet ? "下次靠近麦克风一点，让声音更清楚。"
		: analysis.loudness?.clipped ? "下次离麦克风稍远一点，避免声音失真。"
		: pattern ? `优先练习 ${pattern.phone} 这个音，可以用 ${pattern.examples.slice(0, 2).join("、")} 慢读后连读。`
		: word && word.score < 70 ? `优先把 ${word.w} 慢读清楚，再放回句子里连读。`
		: analysis.fluency?.longPauses.some(p => p.where === "mid-sentence") ? "先练习按短语连读，减少句子中间的长停顿。"
		: "继续按意群自然连读，保持稳定的节奏。";
	return {
		transcript: analysis.transcript,
		grading: { score: valid ? score : null, max_score: valid ? max : null, teacher_feedback: teacher },
		pronunciation: { acoustic_score: analysis.pronunciation?.score ?? null, calibrated: false, weak_words: analysis.pronunciation?.weakWords ?? [], phoneme_patterns: analysis.pronunciation?.patterns ?? [], wpm: analysis.fluency?.rateUnit === "words/min" ? analysis.fluency.rate : null, pauses: analysis.fluency ? { count: analysis.fluency.pauses, ratio: analysis.fluency.pauseRatio, long: analysis.fluency.longPauses } : null, fillers: analysis.fluency?.fillers ?? [], pitch_range: analysis.intonation?.rangeSemitones ?? null, quality_flags: flags },
		spoken_summary: `${valid ? `本次得分 ${score}/${max}` : "本次老师未提供数字评分"}。${tip}`,
	};
}

interface Chat { messages: LhMessage[]; turnInFlight: boolean; turnError?: unknown }
function submissionFailure(status: number): VoiceError {
	return status >= 400 && status < 500
		? new VoiceError("answer_rejected", `LearnHarness rejected the spoken answer (HTTP ${status}).`, status)
		: new VoiceError("grading_unavailable", `LearnHarness could not accept the spoken answer (HTTP ${status}).`, 503);
}
function networkFailure(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as NodeJS.ErrnoException).code;
	return (error instanceof TypeError && error.message === "fetch failed") || ["AbortError", "TimeoutError"].includes(error.name)
		|| ["LH_OFFLINE", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(code ?? "");
}
export function speechDependencies(api: { getChat(id: string): Promise<Chat>; request(path: string, init?: RequestInit): Promise<Response> }, options: { now?: () => number; gradingTimeoutMs?: number; retryBaseMs?: number } = {}): VoiceDeps {
	const now = options.now ?? Date.now;
	const configuredTimeout = Number(process.env.LH_VOICE_GRADING_TIMEOUT_MS ?? 600_000);
	const gradingTimeout = options.gradingTimeoutMs ?? (Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 600_000);
	const chat = async (id: string) => {
		try { return await api.getChat(id); } catch { throw new VoiceError("learnharness_offline", "LearnHarness 无法连接，请在电脑上启动后重新获取链接。", 503); }
	};
	return {
		async question(session) {
			const record = await chat(session);
			if (record.turnInFlight) throw new VoiceError("session_busy", "导师还在回复，请稍后再试。", 409);
			const q = pendingQuestion(record.messages);
			if (!q || (q.spec?.answerType !== "spoken" && !(q.qd.options.length === 0 && (q.qd.kind === "ask" || q.qd.kind === "explain" || q.spec?.answerType === "short_text")))) throw new VoiceError("no_spoken_question", "当前没有等待作答的口语题。", 409);
			return { id: q.toolCallId, prompt: q.qd.question, expected: q.spec?.expected, answer_as: q.spec?.answerType === "spoken" ? "spoken" : "text" };
		},
		transcode: transcodeAudio,
		async analyze(wav, job, signal) {
			const form = new FormData();
			form.set("audio", new Blob([await readFile(wav)], { type: "audio/wav" }), "recording.wav");
			form.set("lang", job.lang);
			if (job.expected_text) form.set("text", job.expected_text);
			try {
				const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
				const response = process.env.LH_VOICE_SPEECH_URL
					? await createSpeechProxy({ url: process.env.LH_VOICE_SPEECH_URL, timeoutMs: 90_000 })(new Request("http://localhost/api/speech/analyze", { method: "POST", body: form, signal: deadline }), "analyze")
					: await api.request("/api/speech/analyze", { method: "POST", body: form, signal: deadline });
				if (!response.ok) throw new Error("Speech analysis unavailable");
				return await response.json() as SpeechAnalysis;
			} catch { throw new VoiceError("speech_unavailable", "语音分析无法连接或超时，请检查 LearnHarness 和 lh-speech 是否运行。", 503); }
		},
		async grade(job: VoiceJob, save, signal) {
			signal.throwIfAborted();
            if (job.practice) {
                const words = (s: string) => s.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
                const a = words(job.expected_text ?? ""), b = words(job.analysis!.transcript);
                let row = b.map((_, i) => i + 1); row.unshift(0);
                for (let i=1;i<=a.length;i++) { const next=[i]; for(let j=1;j<=b.length;j++) next[j]=Math.min(next[j-1]!+1,row[j]!+1,row[j-1]!+(a[i-1]===b[j-1]?0:1)); row=next; }
                const match = Math.max(0, 1-row[b.length]!/Math.max(1,a.length))*100;
                const result = voiceResult(job.analysis!, "跟读分析，不交老师评分。");
                result.review_hint = match >= 90 ? "good" : match >= 75 ? "hard" : "again";
                result.spoken_summary += ` 文字匹配约 ${Math.round(match)}%，建议 ${result.review_hint}。`;
                return result;
            }
			job.grading_started_at ??= now();
			const timedOut = () => now() - job.grading_started_at! >= gradingTimeout;
			const partial = (flag: string) => {
				const result = voiceResult(job.analysis!, job.teacher_feedback ?? "");
				result.pronunciation.quality_flags.push(flag);
				return result;
			};
			const later = () => {
				job.grade_attempts = (job.grade_attempts ?? 0) + 1;
				job.next_grade_at = now() + Math.min(30_000, (options.retryBaseMs ?? 1000) * 2 ** Math.min(5, job.grade_attempts - 1));
				save();
				return undefined;
			};
			let record: Chat;
			try { record = await chat(job.session_id); }
			catch (e) {
				if (timedOut()) throw new VoiceError("grading_unavailable", "LearnHarness is offline at the grading deadline; the saved answer could not be verified.", 503);
				throw e;
			}
			const landed = record.messages.findIndex(m => m.role === "toolResult" && m.toolCallId === job.question_id);
			if (landed >= 0) {
				const saved = record.messages[landed] as unknown as { details?: { spoken?: { transcript?: string; via?: string } } };
				if (job.answer_as !== "text" && (saved.details?.spoken?.via !== "speech" || saved.details.spoken.transcript !== job.analysis!.transcript)) throw new VoiceError("stale_question", "此题已有其他答案，请重新获取当前题目的链接。", 409);
				job.from = landed + 1;
				job.post_acknowledged = true;
				job.turn_observed ||= record.turnInFlight;
				job.teacher_feedback = renderBlocks(record.messages, job.from, () => "", () => "").filter(b => b.kind === "text").map(b => b.text).join("\n\n");
				save();
				if (timedOut()) return partial("grading_timeout");
				if (record.turnError) return partial("teacher_error");
				const assistantAppeared = record.messages.slice(landed + 1).some(m => m.role === "assistant");
				// A false liveness flag immediately after POST can predate registration.
				if (!record.turnInFlight && (assistantAppeared || job.turn_observed || pendingQuestion(record.messages))) return voiceResult(job.analysis!, job.teacher_feedback);
				return later();
			}
			if (timedOut()) throw new VoiceError("grading_unavailable", "The spoken answer was not saved by LearnHarness before the grading deadline.", 503);
			if (record.turnInFlight || job.post_acknowledged) return later();
			const question = pendingQuestion(record.messages);
			if (question?.toolCallId !== job.question_id || (job.answer_as !== "text" && question.spec?.answerType !== "spoken")) throw new VoiceError("stale_question", "题目已更换，请重新获取当前题目的录音链接。", 409);
			const built = answerFromReply(question, { text: job.analysis!.transcript, confidence: job.stated_confidence, spoken: { transcript: job.analysis!.transcript, via: "speech", lang: job.analysis!.lang, assessment: analysisSummary(job.analysis!) } });
			if ("error" in built) throw new VoiceError("answer_rejected", built.error);
			job.from = record.messages.length; save();
			try {
				const response = await api.request("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: job.session_id, input: { type: "answer", toolCallId: job.question_id, answer: built.answer } }), signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
				job.post_acknowledged = response.ok;
				await response.body?.cancel().catch(() => {}); // HTTP status remains authoritative if body cleanup fails.
				if (!response.ok && response.status !== 409) throw submissionFailure(response.status);
			} catch (error) {
				if (error instanceof VoiceError) throw error;
				const status = (error as { status?: unknown } | null)?.status;
				if (typeof status === "number") { if (status !== 409) throw submissionFailure(status); }
				else if (!networkFailure(error)) throw new VoiceError("grading_unavailable", "The spoken answer could not be submitted to LearnHarness.", 503);
				// Busy or lost response: inspect the durable toolResult on the next
				// poll before considering a retry. Never treat it as a lost answer.
			}
			return later();
		},
	};
}
