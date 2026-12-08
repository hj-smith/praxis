import { spawn } from "node:child_process";
import { open, readFile } from "node:fs/promises";
import type { LhMessage } from "../src/core/index.ts";
import type { SpeechAnalysis } from "../components/speech/types.ts";
import { analysisSummary } from "../components/speech/recognize.ts";
import { answerFromReply, pendingQuestion, renderBlocks } from "./session-text.ts";
import type { VoiceDeps, VoiceJob, VoiceResult } from "./voice-jobs.ts";
import { VoiceError } from "./voice-capability.ts";
import { createSpeechProxy } from "../src/server/speech.ts";
import path from "node:path";
export async function transcodeAudio(input: string, output: string, signal: AbortSignal) {
	const source = await open(input, "r");
	try {
		// The inherited descriptor stays seekable for MOV whose index is at the end.
		// Do not allow a demuxer to open other files referenced by the upload.
		const args = ["-nostdin", "-hide_banner", "-v", "error", "-xerror", "-protocol_whitelist", "fd,pipe", "-fd", "0", "-i", "fd:",
			"-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", "-y", path.resolve(output)];
		await new Promise<void>((resolve, reject) => {
			const child = spawn(process.env.LH_FFMPEG_PATH ?? "ffmpeg", args, { signal, windowsHide: true, stdio: [source.fd, "ignore", "pipe"] });
			let stderr = "";
			let spawnError: Error | undefined;
			child.stderr!.setEncoding("utf8");
			child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-32 * 1024); });
			child.once("error", error => { spawnError = error; });
			child.once("close", (code, killedBy) => {
				if (spawnError) reject(spawnError);
				else if (code === 0) resolve();
				else {
					const reason = stderr.trimEnd().split(/\r?\n/).slice(-8).join("\n");
					reject(new VoiceError("decode_failed", reason || `ffmpeg exited with ${killedBy ?? code}`, 422));
				}
			});
		});
	} finally { await source.close(); }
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
		try { return await api.getChat(id); } catch (error) { throw new VoiceError("learnharness_offline", error instanceof Error ? error.message : String(error), 503); }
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
				const response = process.env.LH_VOICE_SPEECH_URL
					? await createSpeechProxy({ url: process.env.LH_VOICE_SPEECH_URL })(new Request("http://localhost/api/speech/analyze", { method: "POST", body: form, signal }), "analyze")
					: await api.request("/api/speech/analyze", { method: "POST", body: form, signal });
				if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).trim() || response.statusText}`.trim());
				return await response.json() as SpeechAnalysis;
			} catch (error) { throw new VoiceError("speech_unavailable", error instanceof Error ? error.message : String(error), 503); }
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
				if (timedOut()) throw new VoiceError("grading_unavailable", e instanceof Error ? e.message : String(e), 503);
				throw e;
			}
			const savedRecording = () => {
				const message = "这段录音已转写保存。原题已结束，复习记录保持原样。";
				return { ...voiceResult(job.analysis!, message), spoken_summary: message };
			};
			const landed = record.messages.findIndex(m => m.role === "toolResult" && m.toolCallId === job.question_id);
			if (landed >= 0) {
				const saved = record.messages[landed] as unknown as { details?: { spoken?: { transcript?: string; via?: string } } };
				const matches = saved.details?.spoken?.via === "speech" && saved.details.spoken.transcript === job.analysis!.transcript;
				if (job.link_id && (job.from === undefined || (job.answer_as !== "text" && !matches))) return savedRecording();
				if (job.answer_as !== "text" && !matches) throw new VoiceError("stale_question", "此题已有其他答案，请重新获取当前题目的链接。", 409);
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
			if (question?.toolCallId !== job.question_id || (job.answer_as !== "text" && question.spec?.answerType !== "spoken")) {
				if (job.link_id) return savedRecording();
				throw new VoiceError("stale_question", "题目已更换，请重新获取当前题目的录音链接。", 409);
			}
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
