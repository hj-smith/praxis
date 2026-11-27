import assert from "node:assert/strict";
import { it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import { composeInstructions, createPracticeAgent, createProberAgent, createTeacherAgent } from "../src/agent/teacher-agent.ts";
import { allSegmentPaths, effectivePromptSegments, listSourceSegments } from "../src/agent/prompt-segments.ts";
import { isValidSegmentPath } from "../src/core/prompt-segments.ts";
import { promptOverrides } from "../src/store/prompt-overrides.ts";
import { GET } from "../app/api/settings/prompts/route.ts";
import { languageExtractionInstruction } from "../src/agent/subagents/extraction.ts";

const language = { target: "es", native: "zh-CN" };
for (const role of ["prober", "teacher", "practice"] as const) {
	it(`${role}: language composition appends shared then role and removes the general reply-language fragment`, () => {
		const plain = listSourceSegments(role).map((segment) => segment.path);
		const fused = listSourceSegments(role, true).map((segment) => segment.path);
		const languageRole = { prober: "probe", teacher: "method", practice: "practice" }[role];
		assert.deepEqual(fused, [
			...plain.filter((path) => path !== "shared/05-language.md"),
			"language/shared/10-language-session.md", `language/${role}/10-language-${languageRole}.md`,
		]);
		assert.equal(plain.some((path) => path.startsWith("language/")), false);
		assert.equal(plain.includes("shared/05-language.md"), true);
		const prompt = composeInstructions(role, undefined, language);
		assert.match(prompt.split("\n")[0]!, /es \(Spanish\).*zh-CN \(Chinese \(China\)\)/);
		assert.match(prompt, /This session teaches a language/);
		assert.doesNotMatch(composeInstructions(role), /\[LANGUAGE SESSION\]/);
	});
}

it("language fragments are discoverable, readable and overridable through the existing settings system", async () => {
	const key = ["language", "practice", "10-language-practice.md"].join("/");
	assert.equal(isValidSegmentPath(key), true);
	assert.equal(isValidSegmentPath("language/../system-prompt.md"), false);
	assert.ok(allSegmentPaths().includes(key));
	promptOverrides.writeOverride(key, "Language practice override");
	assert.equal(effectivePromptSegments("practice", { [key]: true }, true).find((s) => s.path === key)!.enabled, true);
	assert.match(composeInstructions("practice", { [key]: true }, language), /Language practice override/);
	assert.doesNotMatch(composeInstructions("practice", { [key]: true }), /Language practice override/);
	const body = await (await GET()).json();
	for (const role of ["prober", "teacher", "practice"]) {
		assert.ok(body[role].some((s: { path: string }) => s.path === "language/shared/10-language-session.md"));
	}
	promptOverrides.deleteOverride(key);
});

it("agent construction threads the language context for all three roles", () => {
	const faux = createFauxCore({});
	const opts = { language, engine: { model: faux.getModel(), streamFn: faux.streamSimple }, tools: {} };
	const prober = createProberAgent({} as Parameters<typeof createProberAgent>[0], opts);
	const teacher = createTeacherAgent({} as Parameters<typeof createTeacherAgent>[0], opts);
	const practice = createPracticeAgent({} as Parameters<typeof createPracticeAgent>[0], opts);
	for (const agent of [prober, teacher, practice]) assert.match(agent.state.systemPrompt, /^\[LANGUAGE SESSION\]/);
});

it("language extraction defines generators and anchored words in the learner's native language", () => {
	const instruction = languageExtractionInstruction(language);
	assert.match(instruction, /native zh-CN/);
	assert.match(instruction, /generative rule/);
	assert.match(instruction, /rule \+ anchored word/);
	assert.match(instruction, /Do not create a vocabulary list/);
});
