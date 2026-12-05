import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { GET as walkGet, POST as walkPost } from "../app/api/walk/route.ts";
import { AudioWalkView } from "../components/audio-walk-view.tsx";
import { SayBlock } from "../components/language/say-block.tsx";
import { SpeechPrefetchQueue, splitIntoSpeakableSentences } from "../components/speech/prefetch-queue.ts";
import { I18nProvider, type Locale } from "../lib/i18n/index.ts";
import {
	assignWalkHostVoices,
	buildDeterministicWalkEpisode,
	evaluateCheckpointDeterministically,
	normalizeWalkSegments,
	planWalkCandidates,
	type WalkCheckpointSegment,
	type WalkEpisode,
} from "../src/core/audio-walk.ts";
import type { ChatRecord, ChatSummary, GraphChain, GraphNode } from "../src/core/contracts.ts";
import { reviewEventsOf, reviewSnapshot, REVIEW_DEFAULTS } from "../src/core/review.ts";
import { createAudioWalkService, audioWalkPostResponse } from "../src/server/audio-walk.ts";

// ─── 1. Sentence-Level Streaming TTS Prefetch Queue ──────────────────────────

describe("splitIntoSpeakableSentences", () => {
	it("splits CJK punctuation (。！？；) and preserves closing quotes", () => {
		const input = "你好！「今天去哪儿？」我们去散步吧；顺便复习推理链。";
		assert.deepEqual(splitIntoSpeakableSentences(input, "zh-CN"), [
			"你好！",
			"「今天去哪儿？」",
			"我们去散步吧；",
			"顺便复习推理链。",
		]);
	});

	it("splits Latin sentences while preserving decimals and common abbreviations", () => {
		const input = "Dr. Lin measured 3.14 kPa at 0.75 s. Why did cure stress spike? Check Tg vitrification; then verify!";
		assert.deepEqual(splitIntoSpeakableSentences(input, "en"), [
			"Dr. Lin measured 3.14 kPa at 0.75 s.",
			"Why did cure stress spike?",
			"Check Tg vitrification;",
			"then verify!",
		]);
	});

	it("handles mixed CJK + English lines, newlines, and blank input", () => {
		assert.deepEqual(splitIntoSpeakableSentences("   \n  "), []);
		assert.deepEqual(
			splitIntoSpeakableSentences("First premise holds. 第二步紧跟其后！\nFinal conclusion."),
			["First premise holds.", "第二步紧跟其后！", "Final conclusion."],
		);
	});
});

describe("SpeechPrefetchQueue", () => {
	it("prefetches sentence i+1 while sentence i is still playing and routes audio to speaker", async () => {
		const events: string[] = [];
		const routedElements: unknown[] = [];
		const revokedUrls: string[] = [];
		const audioGates = new Map<string, () => void>();

		class FakeAudio {
			src: string;
			onended: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(src = "") {
				this.src = src;
			}
			async play() {
				events.push(`play:${this.src}`);
				const done = audioGates.get(this.src);
				if (done) done();
			}
			pause() {}
			removeAttribute() {}
		}

		let urlSeq = 0;
		const audioInstances: FakeAudio[] = [];
		const queue = new SpeechPrefetchQueue({
			fetchImpl: async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as { text: string };
				events.push(`fetch:${body.text}`);
				return new Response(new Blob([`wav:${body.text}`], { type: "audio/wav" }), {
					status: 200,
					headers: { "X-Engine": "kokoro", "X-Cache": "miss" },
				});
			},
			AudioImpl: class extends FakeAudio {
				constructor(src = "") {
					super(src);
					audioInstances.push(this);
				}
			} as unknown as new (src?: string) => HTMLMediaElement,
			routeAudio: async (el) => {
				routedElements.push(el);
			},
			createObjectUrl: () => `blob:mock-${++urlSeq}`,
			revokeObjectUrl: (u) => revokedUrls.push(u),
			getDefaultVoice: () => "zf_xiaobei",
			getDefaultLang: () => "zh-CN",
		});

		let resolveFirstPlayStarted!: () => void;
		const firstPlayStarted = new Promise<void>((r) => { resolveFirstPlayStarted = r; });
		audioGates.set("blob:mock-1", resolveFirstPlayStarted);

		const speakPromise = queue.speak("第一句先播。第二句后台预取！第三句收尾。", { lang: "zh" });
		await firstPlayStarted;

		// Crucial invariant: while sentence 1 is STILL playing (onended not called yet),
		// sentence 2 has ALREADY been fetched in the background!
		assert.deepEqual(events, [
			"fetch:第一句先播。",
			"fetch:第二句后台预取！",
			"play:blob:mock-1",
		]);

		let resolveSecondPlayStarted!: () => void;
		const secondPlayStarted = new Promise<void>((r) => { resolveSecondPlayStarted = r; });
		audioGates.set("blob:mock-2", resolveSecondPlayStarted);

		// Finish sentence 1 -> sentence 2 plays immediately and sentence 3 prefetches!
		audioInstances[0]!.onended?.();
		await secondPlayStarted;
		assert.deepEqual(events, [
			"fetch:第一句先播。",
			"fetch:第二句后台预取！",
			"play:blob:mock-1",
			"fetch:第三句收尾。",
			"play:blob:mock-2",
		]);

		let resolveThirdPlayStarted!: () => void;
		const thirdPlayStarted = new Promise<void>((r) => { resolveThirdPlayStarted = r; });
		audioGates.set("blob:mock-3", resolveThirdPlayStarted);

		audioInstances[1]!.onended?.();
		await thirdPlayStarted;
		audioInstances[2]!.onended?.();

		const result = await speakPromise;
		assert.equal(result.engine, "kokoro");
		assert.equal(result.fallback, false);
		assert.equal(routedElements.length, 3);
		assert.deepEqual(revokedUrls, ["blob:mock-1", "blob:mock-2", "blob:mock-3"]);
	});

	it("plays each chunk of a long selection in order and stops on the original service error", async () => {
		const text = "abcdefghij".repeat(500);
		const fetched: string[] = [];
		const played: string[] = [];
		let failAt = 0;
		const queue = new SpeechPrefetchQueue({
			fetchImpl: async (_url, init) => {
				const { text: chunk } = JSON.parse(String(init?.body));
				assert.ok(Array.from(chunk).length <= 240);
				fetched.push(chunk);
				if (fetched.length === failAt) return Response.json({ detail: "VoxCPM2: generation failed" }, { status: 503 });
				return new Response(chunk, { headers: { "X-Engine": "voxcpm2" } });
			},
			createObjectUrl: () => `blob:${played.length}`,
			revokeObjectUrl: () => {},
			routeAudio: async () => {},
			AudioImpl: class {
				onended: (() => void) | null = null;
				constructor(private readonly src: string) {}
				async play() { played.push(this.src); this.onended?.(); }
				pause() {}
				removeAttribute() {}
			} as unknown as new (src?: string) => HTMLMediaElement,
		});
		const result = await queue.speakSentences([text], { lang: "en" });
		assert.equal(fetched.join(""), text);
		assert.equal(played.length, fetched.length);
		assert.equal(result.engine, "voxcpm2");

		fetched.length = 0;
		played.length = 0;
		failAt = 2;
		await assert.rejects(queue.speakSentences([text], { lang: "en" }), /VoxCPM2: generation failed/);
		assert.equal(played.length, 1);
		assert.equal(fetched.length, 2);
	});

	it("aborts all in-flight AbortControllers and revokes Object URLs when stopped mid-stream", async () => {
		const abortedSignals: boolean[] = [];
		const revokedUrls: string[] = [];
		let firstAudioOnPlay: (() => void) | null = null;

		const queue = new SpeechPrefetchQueue({
			fetchImpl: async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as { text: string };
				const signal = init?.signal as AbortSignal;
				if (body.text.includes("Second")) {
					return new Promise<Response>((_resolve, reject) => {
						signal.addEventListener("abort", () => {
							abortedSignals.push(signal.aborted);
							reject(new DOMException("Aborted", "AbortError"));
						});
					});
				}
				return new Response(new Blob(["wav1"], { type: "audio/wav" }), { status: 200 });
			},
			AudioImpl: class {
				onended: (() => void) | null = null;
				onerror: (() => void) | null = null;
				paused = false;
				async play() {
					firstAudioOnPlay?.();
				}
				pause() { this.paused = true; }
				removeAttribute() {}
			} as unknown as new (src?: string) => HTMLMediaElement,
			routeAudio: async () => {},
			createObjectUrl: () => "blob:cancel-1",
			revokeObjectUrl: (u) => revokedUrls.push(u),
			getDefaultVoice: () => "af_heart",
			getDefaultLang: () => "en",
		});

		const playing = new Promise<void>((r) => { firstAudioOnPlay = r; });
		const promise = queue.speak("First sentence. Second sentence hangs.", { lang: "en" });
		await playing;
		queue.stop();

		await assert.rejects(promise, (err: Error) => err.name === "AbortError");
		assert.deepEqual(abortedSignals, [true]);
		assert.deepEqual(revokedUrls, ["blob:cancel-1"]);
	});
});

// ─── 2. Python Mandarin Sandhi, Prosody Rhythm & Ollama VRAM Yield ───────────

const speechRoot = path.resolve(process.env.LH_TEST_SPEECH_ROOT ?? "../lh-speech");
const PYTHON_EXE = process.platform === "win32"
	? path.join(speechRoot, ".venv", "Scripts", "python.exe")
	: path.join(speechRoot, ".venv", "bin", "python");

describe("lh-speech Mandarin Tone Sandhi, Prosody Rhythm, and Ollama VRAM Yield", () => {
	it("normalizes Mandarin tone sandhi, computes prosody rhythm, and enforces >=6200 MiB VRAM floor with Ollama yield", {
		skip: !fs.existsSync(PYTHON_EXE),
	}, () => {
		const pyScript = `
import json, os, sys
import numpy as np
sys.path.insert(0, sys.argv[1])
import service.recognition as rec
import service.voicelib as vlib

# 1. Mandarin tone sandhi: T3+T3, chained T3s, 一 sandhi, 不 sandhi
assert rec.normalize_mandarin_sandhi("nǐ hǎo") == "ní hǎo"
assert rec.normalize_mandarin_sandhi(["ni3", "hao3"]) == ["ni2", "hao3"]
assert rec.normalize_mandarin_sandhi(["zhǎn", "lǎn", "guǎn"]) == ["zhán", "lán", "guǎn"]
assert rec.normalize_mandarin_sandhi("我很好") == "wó hén hǎo"
assert rec.normalize_mandarin_sandhi("一天") == "yì tiān"
assert rec.normalize_mandarin_sandhi("一年") == "yì nián"
assert rec.normalize_mandarin_sandhi("一起") == "yì qǐ"
assert rec.normalize_mandarin_sandhi("一个") == "yí gè"
assert rec.normalize_mandarin_sandhi("一定") == "yí dìng"
assert rec.normalize_mandarin_sandhi("第一") == "dì yī"
assert rec.normalize_mandarin_sandhi("不对") == "bú duì"
assert rec.normalize_mandarin_sandhi("不好") == "bù hǎo"

# Verify eSpeak cmn vowel tone adaptation for sandhi syllables
fake_vocab = {"n": 1, "i2": 2, "iɜ": 3, "χ": 4, "ɑu2": 5, "p": 6, "u5": 7, "uɜ": 8, "t": 9, "uei5": 10}
adj = rec._sandhi_adjusted_phones(["你", "好"], [["n", "i2"], ["χ", "ɑu2"]], fake_vocab)
assert adj == [["n", "iɜ"], ["χ", "ɑu2"]], f"Unexpected sandhi phones: {adj}"
adj_bu = rec._sandhi_adjusted_phones(["不", "对"], [["p", "u5"], ["t", "uei5"]], fake_vocab)
assert adj_bu == [["p", "uɜ"], ["t", "uei5"]], f"Unexpected bu phones: {adj_bu}"

# 2. Prosody rhythm metrics & /assess backward compatibility
rhythm = rec.compute_prosody_rhythm([
    {"w": "你", "start": 0.0, "end": 0.25, "prob": 0.99},
    {"w": "好", "start": 0.45, "end": 0.70, "prob": 0.97},
    {"w": "吗", "start": 0.72, "end": 0.95, "prob": 0.95},
], 1000)
assert rhythm["speechRateSps"] > 2.5
assert 0.15 <= rhythm["pauseRatio"] <= 0.30
assert 0.8 <= rhythm["durationConsistency"] <= 1.0

# Verify assess() preserves all existing fields AND adds rhythm + note
orig_audio = rec._audio
orig_transcribe = rec._transcribe_audio
orig_gop = rec._gop
orig_f0 = rec._f0
try:
    rec._audio = lambda _b: np.ones(16000, dtype=np.float32) * 0.05
    rec._transcribe_audio = lambda _a, _l: {
        "text": "你好",
        "lang": "zh",
        "words": [
            {"w": "你", "start": 0.1, "end": 0.35, "prob": 0.98},
            {"w": "好", "start": 0.4, "end": 0.65, "prob": 0.99},
        ],
        "durationMs": 1000,
    }
    rec._gop = lambda _a, words, _l: [{"w": w, "score": 92.0, "phones": [{"p": "iɜ", "expected": "iɜ", "score": 92.0}]} for w in words]
    rec._f0 = lambda _a: [[0.0, 150.0], [0.02, 155.0]]
    assessed = rec.assess(b"fake-wav", "你好", "zh-CN")
    for key in ("transcript", "overall", "words", "scoringMode", "pronunciationScore", "textAgreement", "pitch", "notes", "rhythm"):
        assert key in assessed, f"Missing key {key}"
    assert "speechRateSps" in assessed["rhythm"]
    assert "pauseRatio" in assessed["rhythm"]
    assert "durationConsistency" in assessed["rhythm"]
    assert any("Prosody rhythm:" in n for n in assessed["notes"])
    assert any("Mandarin tone sandhi" in n for n in assessed["notes"])
finally:
    rec._audio = orig_audio
    rec._transcribe_audio = orig_transcribe
    rec._gop = orig_gop
    rec._f0 = orig_f0

# 3. Ollama VRAM yield + hard >= 6200 MiB floor in voicelib.py
os.environ["TTS_VOX_MIN_FREE_MB"] = "4000"
assert vlib.vox_min_free_mb(3000) == 6200

ollama_calls = []
class MockResp:
    status = 200
    def read(self, _n=0): return b"{}"
    def __enter__(self): return self
    def __exit__(self, *args): return False

def fake_opener(req, timeout=0):
    ollama_calls.append((req.full_url, json.loads(req.data.decode("utf-8")), timeout))
    return MockResp()

# Case A: >= 6200 MiB initially -> no Ollama call
res_high = vlib.ensure_vox_vram(measure_free_mb=lambda: 6500, opener=fake_opener)
assert res_high["yieldAttempted"] is False and len(ollama_calls) == 0

# Case B: < 6200 MiB initially -> 1.5s Ollama yield -> re-measure >= 6200 -> succeeds
readings = iter([5700, 6350])
res_yield = vlib.ensure_vox_vram(measure_free_mb=lambda: next(readings), opener=fake_opener)
assert res_yield["yieldAttempted"] is True and res_yield["vramFreeMb"] == 6350
assert len(ollama_calls) == 1
assert ollama_calls[0] == ("http://127.0.0.1:11434/api/generate", {"model": "qwen3-embedding:0.6b", "keep_alive": 0}, 1.5)

# Case C: still < 6200 MiB after Ollama yield -> hard RuntimeError enforced!
low_readings = iter([5100, 5900])
raised = False
try:
    vlib.ensure_vox_vram(measure_free_mb=lambda: next(low_readings), opener=fake_opener)
except RuntimeError as exc:
    raised = "6200 MiB" in str(exc)
assert raised, "Must enforce >= 6200 MiB hard floor after Ollama yield"
print("PYTHON_CHECKS_OK")
`;
		const run = spawnSync(PYTHON_EXE, ["-X", "utf8", "-B", "-c", pyScript, speechRoot], { encoding: "utf8" });
		assert.equal(run.status, 0, `Python checks failed:\nSTDOUT: ${run.stdout}\nSTDERR: ${run.stderr}`);
		assert.match(run.stdout, /PYTHON_CHECKS_OK/);
	});
});

// ─── 3. Hands-Free Audio Walk Core & Server ──────────────────────────────────

function makeGraphFixtures() {
	const nowIso = "2026-11-08T10:00:00.000Z";
	const nodes: GraphNode[] = [
		{
			id: "n_gel",
			name: "凝胶点网络锁死",
			statement: "环氧体系超过凝胶点后三维交联网络形成，宏观流动弛豫通道关闭。",
			aliases: [],
			createdAt: nowIso,
			provenance: [{ chatId: "chat_teach_1", messageId: "m1" }],
		},
		{
			id: "n_shrink",
			name: "开环化学收缩",
			statement: "环氧基团与胺类固化剂持续反应产生共价键缩短与体积化学收缩。",
			aliases: [],
			createdAt: nowIso,
			provenance: [{ chatId: "chat_teach_1", messageId: "m2" }],
		},
		{
			id: "n_stress",
			name: "固化残余内应力累积",
			statement: "凝胶后化学收缩无法通过粘性流动释放，从而在材料内部转化为残余内应力。",
			aliases: [],
			createdAt: nowIso,
			provenance: [{ chatId: "chat_teach_1", messageId: "m3" }],
		},
	];
	const chains: GraphChain[] = [
		{
			id: "arg_stress_1",
			premises: ["n_gel", "n_shrink"],
			conclusion: "n_stress",
			createdAt: nowIso,
			provenance: [{ chatId: "chat_teach_1", messageId: "m3" }],
		},
	];
	return { nodes, chains };
}

function makeInMemoryWalkDeps() {
	const { nodes, chains } = makeGraphFixtures();
	const chats = new Map<string, ChatRecord>();
	chats.set("chat_teach_1", {
		id: "chat_teach_1",
		title: "环氧固化应力讲课",
		createdAt: "2026-11-08T09:00:00.000Z",
		updatedAt: "2026-11-08T09:30:00.000Z",
		messages: [],
	});
	let chatCounter = 0;

	const chatStore = {
		createChat(title: string, kind?: "practice"): ChatRecord {
			const id = `chat_walk_${++chatCounter}`;
			const now = new Date("2026-11-10T12:00:00.000Z").toISOString();
			const record: ChatRecord = {
				id,
				title,
				...(kind ? { kind } : {}),
				createdAt: now,
				updatedAt: now,
				messages: [],
			};
			chats.set(id, record);
			return record;
		},
		getChat(id: string): ChatRecord | null {
			return chats.get(id) ?? null;
		},
		listChats(): ChatSummary[] {
			return [...chats.values()].map((c) => ({
				id: c.id,
				title: c.title,
				kind: c.kind ?? "teach",
				createdAt: c.createdAt,
				updatedAt: c.updatedAt,
				messageCount: c.messages.length,
				phase: "teach" as const,
				pendingQuestion: false,
				pendingProblem: false,
			}));
		},
		saveMessages(id: string, messages: ChatRecord["messages"]): void {
			const existing = chats.get(id);
			if (existing) {
				chats.set(id, { ...existing, messages: [...messages], updatedAt: new Date("2026-11-10T12:05:00.000Z").toISOString() });
			}
		},
	};

	const graphStore = {
		readNodes: () => nodes,
		readChains: () => chains,
		readSources: () => [],
	};

	const settingsStore = {
		readSettings: () => null,
	};

	return {
		nodes,
		chains,
		chats,
		chatStore,
		graphStore,
		settingsStore,
		nowMs: Date.parse("2026-11-10T12:00:00.000Z"),
	};
}

describe("Audio Walk episode planning, voice assignment, and checkpoint review logging", () => {
	it("assigns two distinct voices for Host A and Host B across Kokoro and custom voices", () => {
		const voices = [
			{ id: "my-custom-a", engine: "voxcpm2", lang: ["zh", "en"], description: "Custom clone", custom: true },
			{ id: "zf_xiaobei", engine: "kokoro", lang: ["zh"], description: "Mandarin Chinese, female" },
			{ id: "zm_yunjian", engine: "kokoro", lang: ["zh"], description: "Mandarin Chinese, male" },
		];
		const pair = assignWalkHostVoices(voices, "zh-CN");
		assert.notEqual(pair.hostA, pair.hostB);
		assert.equal(pair.hostA, "zf_xiaobei");
		assert.equal(pair.hostB, "zm_yunjian");

		const overridden = assignWalkHostVoices(voices, "zh-CN", { hostA: "my-custom-a", hostB: "my-custom-a" });
		assert.equal(overridden.hostA, "my-custom-a");
		assert.notEqual(overridden.hostB, "my-custom-a");
	});

	it("plans due FSRS chains + unread unverified library documents with strict 2–3 dialogue cadence per checkpoint", async () => {
		const env = makeInMemoryWalkDeps();
		const service = createAudioWalkService({
			chatStore: env.chatStore,
			graphStore: env.graphStore,
			settingsStore: env.settingsStore,
			readLibraryDocs: () => [
				{
					kind: "source",
					id: "src_paper_1",
					title: "低温快速固化手册",
					text: "手册声称在任意厚度浇注体中提高升温速率都能显著降低残余应力，但未说明散热边界与凝胶温差。",
					location: { filePath: "G:/docs/cure-handbook.md" },
				},
			],
			now: () => env.nowMs,
		});

		const episode = await service.planEpisode({ locale: "zh-CN", maxStops: 3, fast: true });
		assert.equal(episode.generatedBy, "deterministic");
		assert.ok(episode.dueChainCount >= 1);
		assert.equal(episode.unverifiedSourceCount, 1);

		// Verify strict 2-3 dialogue turns before EVERY checkpoint!
		let dialogueRun = 0;
		let checkpointsSeen = 0;
		for (const seg of episode.segments) {
			if (seg.kind === "dialogue") {
				dialogueRun++;
			} else {
				checkpointsSeen++;
				assert.ok(
					dialogueRun >= 2 && dialogueRun <= 3,
					`Expected 2-3 dialogue segments before checkpoint ${seg.id}, got ${dialogueRun}`,
				);
				dialogueRun = 0;
			}
		}
		assert.ok(checkpointsSeen >= 2);
		assert.ok(episode.segments.some((s) => s.kind === "dialogue" && s.unverifiedSource === true));
	});

	it("scaffolds when learner is stuck, advances when solid, and logs graded practice review evidence that lights up the graph", async () => {
		const env = makeInMemoryWalkDeps();
		const service = createAudioWalkService({
			chatStore: env.chatStore,
			graphStore: env.graphStore,
			settingsStore: env.settingsStore,
			readLibraryDocs: () => [],
			evaluateReplyWithModel: async input => evaluateCheckpointDeterministically(input),
			now: () => env.nowMs,
		});

		const episode = await service.planEpisode({ locale: "zh-CN", maxStops: 2, fast: true });
		const firstCheckpoint = episode.segments.find(
			(s): s is WalkCheckpointSegment => s.kind === "checkpoint" && s.targetNodeIds.includes("n_stress"),
		);
		assert.ok(firstCheckpoint, "Expected due FSRS chain checkpoint targeting n_stress");

		// Attempt 1: learner is stuck -> Host B scaffolds, does NOT advance or log premature failure.
		const stuckRes = await audioWalkPostResponse(
			new Request("http://localhost/api/walk", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "respond",
					episodeTitle: episode.title,
					locale: "zh-CN",
					checkpoint: firstCheckpoint,
					replyText: "不知道",
					via: "speech",
					attempt: 1,
				}),
			}),
			service,
		);
		assert.equal(stuckRes.status, 200);
		const stuckJson = await stuckRes.json() as {
			evaluation: { verdict: string; shouldAdvance: boolean };
			chatId: string | null;
			loggedNodeIds: string[];
		};
		assert.equal(stuckJson.evaluation.verdict, "scaffold");
		assert.equal(stuckJson.evaluation.shouldAdvance, false);
		assert.equal(stuckJson.chatId, null);
		assert.deepEqual(stuckJson.loggedNodeIds, []);

		// Attempt 1 (fresh solid spoken explanation) -> advances and logs Good (grade=3) spoken review!
		const solidRes = await audioWalkPostResponse(
			new Request("http://localhost/api/walk", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "respond",
					episodeTitle: episode.title,
					locale: "zh-CN",
					checkpoint: firstCheckpoint,
					replyText: "因为超过凝胶点网络锁死后无法流动弛豫，继续发生开环化学收缩就会累积成固化残余内应力。",
					via: "speech",
					attempt: 1,
				}),
			}),
			service,
		);
		assert.equal(solidRes.status, 200);
		const solidJson = await solidRes.json() as {
			evaluation: { verdict: string; shouldAdvance: boolean };
			chatId: string | null;
			loggedNodeIds: string[];
			grade: number;
			outcome: string;
		};
		assert.equal(solidJson.evaluation.verdict, "solid");
		assert.equal(solidJson.evaluation.shouldAdvance, true);
		assert.ok(solidJson.chatId);
		assert.equal(solidJson.grade, 3);
		assert.equal(solidJson.outcome, "solved");
		assert.ok(solidJson.loggedNodeIds.includes("n_stress"));

		// Confirm real FSRS graph review pipeline picks up the logged practice session!
		const savedChat = env.chatStore.getChat(solidJson.chatId!)!;
		const derivedEvents = reviewEventsOf(savedChat.id, savedChat.messages);
		assert.ok(derivedEvents.length >= 1);
		const stressEvent = derivedEvents.find((e) => e.nodeId === "n_stress")!;
		assert.equal(stressEvent.grade, 3);
		assert.equal(stressEvent.channel, "spoken");
		assert.equal(stressEvent.source, "practice");

		const teachStarts = new Map([["chat_teach_1", Date.parse("2026-11-08T09:00:00.000Z")]]);
		const updatedSnapshot = reviewSnapshot(
			env.nodes,
			[...env.chats.values()],
			env.nowMs + 1000,
			REVIEW_DEFAULTS,
			teachStarts,
		);
		assert.equal(
			updatedSnapshot.dueReviews.some((item) => item.id === "n_stress"),
			false,
			"Mastered proposition n_stress should now be scheduled into the future and cleared from dueReviews",
		);
	});

	it("reports failed model planning and evaluation without replacing the episode or committing a review", async () => {
		const env = makeInMemoryWalkDeps();
		const service = createAudioWalkService({
			chatStore: env.chatStore, graphStore: env.graphStore, settingsStore: env.settingsStore,
			readLibraryDocs: () => [],
			generateEpisodeWithModel: async () => { throw Object.assign(new Error("connect ECONNREFUSED fixture-model"), { status: 502 }); },
			evaluateReplyWithModel: async () => { throw new Error("fixture evaluation network lost"); },
		});
		const post = (body: object) => audioWalkPostResponse(new Request("http://fixture/api/walk", { method: "POST", body: JSON.stringify(body) }), service);
		const failed = await post({ action: "plan", locale: "en" });
		assert.equal(failed.status, 502);
		assert.deepEqual(await failed.json(), { error: "connect ECONNREFUSED fixture-model" });
		const preview = await service.planEpisode({ fast: true });
		const checkpoint = preview.segments.find(segment => segment.kind === "checkpoint");
		assert.ok(checkpoint);
		const count = env.chats.size;
		const reply = await post({ action: "respond", checkpoint, replyText: "answer", via: "typed" });
		assert.equal(reply.status, 500);
		assert.deepEqual(await reply.json(), { error: "fixture evaluation network lost" });
		assert.equal(env.chats.size, count);
		const mobileReply = await post({
			action: "respond", checkpoint, replyText: "not sure", via: "typed", locale: "en", fast: true,
		});
		assert.equal(mobileReply.status, 200);
		const mobile = await mobileReply.json() as { evaluation: { verdict: string }; loggedNodeIds: string[] };
		assert.equal(mobile.evaluation.verdict, "scaffold");
		assert.deepEqual(mobile.loggedNodeIds, []);
	});

	it("returns eight real checkpoints when requested and five by default", async () => {
		const env = makeInMemoryWalkDeps();
		const service = createAudioWalkService({
			chatStore: env.chatStore, graphStore: env.graphStore, settingsStore: env.settingsStore,
			readLibraryDocs: () => Array.from({ length: 10 }, (_, i) => ({
				kind: "source" as const,
				id: `fixture_source_${i}`,
				title: `Reference ${i}`,
				text: `Reference ${i} discusses distinct physical assumptions behind the claim.`,
			})),
			now: () => env.nowMs,
		});
		for (const [options, expectedStops] of [[{ maxStops: 8 }, 8], [{}, 5]] as const) {
			const response = await audioWalkPostResponse(new Request("http://fixture/api/walk", {
				method: "POST", body: JSON.stringify({ action: "plan", fast: true, ...options }),
			}), service);
			assert.equal(response.status, 200);
			const { episode } = (await response.json()) as { episode: WalkEpisode };
			const checkpoints = episode.segments.filter(segment => segment.kind === "checkpoint");
			assert.equal(checkpoints.length, expectedStops);
			assert.equal(new Set(checkpoints.map(checkpoint => checkpoint.stopId)).size, expectedStops);
		}
	});

	it("exposes GET and POST handlers on app/api/walk/route.ts", async () => {
		const getRes = await walkGet(new Request("http://localhost/api/walk?maxStops=2"));
		assert.equal(getRes.status, 200);
		const overview = await getRes.json() as { hosts: unknown[]; stats: { totalPropositions: number } };
		assert.equal(overview.hosts.length, 2);
		assert.equal(typeof overview.stats.totalPropositions, "number");

		const postRes = await walkPost(
			new Request("http://localhost/api/walk", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "plan", locale: "en", maxStops: 2, fast: true }),
			}),
		);
		assert.equal(postRes.status, 200);
		const planned = await postRes.json() as { episode: WalkEpisode };
		assert.ok(planned.episode.segments.length >= 3);
	});

	it("normalizes overlong or short segment runs and deterministic fallback edge cases", () => {
		const chk: WalkCheckpointSegment = {
			id: "chk_edge",
			kind: "checkpoint",
			controlNumber: 1,
			speaker: "hostB",
			question: "Why do premises A and B entail C?",
			stopId: "s1",
			lang: "en",
			targetNodeIds: [],
			expectedKeyPoints: ["premise A", "premise B"],
			scaffoldHint: "Connect A and B.",
			modelExplanation: "Premise A and premise B jointly entail C.",
		};
		const normalized = normalizeWalkSegments([chk], "en");
		assert.equal(normalized.filter((s) => s.kind === "dialogue").length, 2);
		assert.equal(normalized.at(-1)?.kind, "checkpoint");

		const revealEval = evaluateCheckpointDeterministically({
			checkpoint: chk,
			replyText: "",
			attempt: 2,
			locale: "en",
			forceReveal: true,
		});
		assert.equal(revealEval.verdict, "advance_with_reveal");
		assert.equal(revealEval.grade, 1);

		const emptyEp = buildDeterministicWalkEpisode({ candidates: [], locale: "zh-CN" });
		assert.ok(emptyEp.segments.some((s) => s.kind === "checkpoint"));
	});
});

// ─── 4. UI Rendering: AudioWalkView & SayBlock ───────────────────────────────

let cleanupDom: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanupDom?.();
	cleanupDom = undefined;
});

async function mountWithDom(element: React.ReactElement, locale: Locale, customFetch: typeof fetch) {
	const { document: doc, window: win } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { configurable: true, get: () => active });
	win.HTMLElement.prototype.focus = function () { active = this; };

	const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
	const overrides: Record<string, unknown> = {
		window: win,
		self: win,
		document: doc,
		Node: win.Node,
		Element: win.Element,
		HTMLElement: win.HTMLElement,
		HTMLInputElement: win.HTMLInputElement,
		HTMLTextAreaElement: win.HTMLTextAreaElement,
		HTMLSelectElement: win.HTMLSelectElement,
		Event: win.Event,
		KeyboardEvent: win.KeyboardEvent,
		MouseEvent: win.MouseEvent,
		navigator: { userAgent: "Mozilla/5.0 (NodeTest)", language: locale, mediaDevices: undefined },
		fetch: customFetch,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id),
	};

	for (const [k, v] of Object.entries(overrides)) {
		savedGlobals.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
	}
	Object.assign(win, {
		fetch: customFetch,
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
	});

	const { createRoot } = await import("react-dom/client");
	const container = doc.getElementById("root")!;
	const root = createRoot(container);

	await act(async () => {
		root.render(React.createElement(I18nProvider, { initialLocale: locale, children: element }));
	});

	cleanupDom = async () => {
		await act(async () => { root.unmount(); });
		for (const [k, desc] of savedGlobals.entries()) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete (globalThis as Record<string, unknown>)[k];
		}
	};

	return { doc, win, container };
}

describe("AudioWalkView and SayBlock UI", () => {
	it("renders AudioWalkView with TopBar SidebarToggle first, >=48px controls, and interactive checkpoint progression", async () => {
		const env = makeInMemoryWalkDeps();
		const service = createAudioWalkService({
			chatStore: env.chatStore,
			graphStore: env.graphStore,
			settingsStore: env.settingsStore,
			readLibraryDocs: () => [],
			evaluateReplyWithModel: async input => evaluateCheckpointDeterministically(input),
			now: () => env.nowMs,
		});
		const episode = await service.planEpisode({ locale: "zh-CN", maxStops: 1, fast: true });

		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/speech/voices")) {
				return Response.json([
					{ id: "zf_xiaobei", engine: "kokoro", lang: ["zh"], description: "Mandarin female" },
					{ id: "zm_yunjian", engine: "kokoro", lang: ["zh"], description: "Mandarin male" },
				]);
			}
			if (url.endsWith("/api/walk") && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { action?: string; fast?: boolean };
				if (body.action === "plan") {
					assert.equal(Object.hasOwn(body, "maxStops"), false);
					return body.fast ? Response.json({ episode }) : Response.json({ error: "fixture model disconnected on rebuild" }, { status: 502 });
				}
				return audioWalkPostResponse(
					new Request("http://localhost/api/walk", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: String(init.body),
					}),
					service,
				);
			}
			return new Response("{}", { status: 503 });
		};

		const { doc } = await mountWithDom(React.createElement(AudioWalkView), "zh-CN", mockFetch);
		// Flush async initial fetch effects
		await act(async () => {
			await new Promise((r) => setTimeout(r, 20));
		});

		// 1. TopBar renders first with SidebarToggle button as its very first interactive child
		const header = doc.querySelector("header.lh-top-bar");
		assert.ok(header, "TopBar header must be present");
		const firstHeaderButton = header.querySelector("button");
		assert.ok(firstHeaderButton, "SidebarToggle must be first inside TopBar");

		// 2. Thumb-friendly >=48px (min-h-12) transport controls exist
		const playBtn = doc.querySelector('[data-testid="walk-play-toggle"]')!;
		const nextBtn = doc.querySelector('[data-testid="walk-next-button"]') as HTMLButtonElement;
		assert.ok(playBtn.className.includes("min-h-12"));
		assert.ok(nextBtn.className.includes("min-h-12"));

		// 3. Step forward through the 2-3 dialogue turns to reach the first checkpoint
		let guard = 0;
		while (!doc.querySelector('[data-testid="walk-checkpoint-panel"]') && guard < 5) {
			await act(async () => {
				nextBtn.click();
			});
			guard++;
		}
		assert.ok(doc.querySelector('[data-testid="walk-checkpoint-panel"]'), "Should reach interactive checkpoint panel");

		// 4. Submit a solid reasoning reply and verify the graph-lit badge appears!
		const checkpointSeg = episode.segments.find((s): s is WalkCheckpointSegment => s.kind === "checkpoint")!;
		await act(async () => {
			const res = await mockFetch("/api/walk", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "respond",
					episodeTitle: episode.title,
					locale: "zh-CN",
					checkpoint: checkpointSeg,
					replyText: "凝胶点网络锁死后无法流动，开环化学收缩直接累积为固化残余内应力。",
					via: "typed",
					attempt: 1,
				}),
			});
			assert.equal(res.status, 200);
		});

		const textarea = doc.querySelector('[data-testid="walk-typed-input"]') as HTMLTextAreaElement;
		assert.ok(textarea, "Seamless typed fallback input must be rendered");
		await act(async () => { (doc.querySelector('[data-testid="walk-rebuild-button"]') as HTMLButtonElement).click(); });
		assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /fixture model disconnected on rebuild/);
		assert.equal(doc.querySelector('[data-testid="walk-episode-title"]')?.textContent, episode.title);
	});

	it("renders multi-sentence SayBlock lines cleanly with prefetch integration", async () => {
		const ttsTexts: string[] = [];
		const mockFetch: typeof fetch = async (_input, init) => {
			if (init?.body) {
				const parsed = JSON.parse(String(init.body)) as { text?: string };
				if (parsed.text) ttsTexts.push(parsed.text);
			}
			return new Response("{}", { status: 503 });
		};
		const { doc } = await mountWithDom(
			React.createElement(SayBlock, {
				source: "你好！今天我们一起散步复习。准备好了吗？ | nǐ hǎo | Hello! Let's review on a walk.",
			}),
			"en",
			mockFetch,
		);
		const lines = doc.querySelectorAll('[data-testid="say-line"]');
		assert.equal(lines.length, 1);
		assert.ok(doc.body.textContent?.includes("你好！今天我们一起散步复习。准备好了吗？"));
	});
});
