import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatWalkVoiceLabel, type WalkVoiceDescriptor } from "../src/core/audio-walk.ts";
import { formatSourceChapterMark, formatSourceChapterName } from "../src/core/source-study.ts";
import { recentSourceSkimActions } from "../src/server/today-actions.ts";

describe("v1.0.37 UI polish helpers", () => {
	test("formatWalkVoiceLabel maps raw Kokoro/VoxCPM2/Edge IDs to readable labels and preserves custom voice names", () => {
		const voices: WalkVoiceDescriptor[] = [
			{ id: "my-ecae5b2144", name: "成都老板娘", engine: "voxcpm2", lang: ["zh"], description: "", custom: true },
			{ id: "zf_xiaobei", engine: "kokoro", lang: ["zh"], description: "Mandarin Chinese, female" },
			{ id: "zm_yunjian", engine: "kokoro", lang: ["zh"], description: "Mandarin Chinese, male" },
			{ id: "warm-female", engine: "voxcpm2", lang: ["zh", "en"], description: "Warm female" },
			{ id: "af_bella", engine: "kokoro", lang: ["en"], description: "American English, female" },
			{ id: "edge:zh-CN-XiaoxiaoMultilingualNeural", engine: "edge", lang: ["zh-CN"], description: "" },
		];
		assert.equal(formatWalkVoiceLabel("my-ecae5b2144", voices, "zh-CN"), "成都老板娘");
		assert.equal(formatWalkVoiceLabel("zf_xiaobei", voices, "zh-CN"), "晓贝（女声）");
		assert.equal(formatWalkVoiceLabel("zm_yunjian", voices, "zh-CN"), "云健（男声）");
		assert.equal(formatWalkVoiceLabel("warm-female", voices, "zh-CN"), "温柔女声");
		assert.equal(formatWalkVoiceLabel("af_bella", voices, "zh-CN"), "Bella（女声）");
		assert.equal(formatWalkVoiceLabel("af_bella", voices, "en"), "Bella (Female)");
		assert.equal(formatWalkVoiceLabel("edge:zh-CN-XiaoxiaoMultilingualNeural", voices, "zh-CN"), "Edge · Xiaoxiao");
	});

	test("formatSourceChapterName & formatSourceChapterMark handle classical Chinese essay headings and numbered chapters cleanly", () => {
		assert.equal(formatSourceChapterName("论 回 望 De respectu a fine σκοπέειν δὲ χρὴ παντὸς"), "论回望");
		assert.equal(formatSourceChapterName("12 聚合固化动力学"), "第 12 章 聚合固化动力学");
		assert.equal(formatSourceChapterMark("论 回 望 De respectu a fine σκοπέειν δὲ χρὴ παντὸς"), "回望");
		assert.equal(formatSourceChapterMark("论节制"), "节制");
		assert.equal(formatSourceChapterMark("试论自省"), "自省");
		assert.equal(formatSourceChapterMark("12 聚合固化动力学"), "12");
	});

	test("recentSourceSkimActions surfaces source directory read errors instead of silently hiding the card (#1366)", () => {
		const failed = recentSourceSkimActions(() => {
			throw new Error("EACCES: permission denied");
		});
		assert.deepEqual(failed.actions, []);
		assert.equal(failed.sourceDirectoryError, "EACCES: permission denied");
	});
});
