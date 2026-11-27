import assert from "node:assert/strict";
import path from "node:path";
import { it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import { defaultLearnerProfile } from "../src/core/learner-profile.ts";

process.env.LH_DATA_DIR = path.join(process.env.LH_DATA_DIR!, "learner-profile-agent-tests");
const { createTeacherAgent, createPracticeAgent, createProberAgent } = await import("../src/agent/teacher-agent.ts");
const { writeLearnerProfile } = await import("../src/store/learner-profile.ts");

it("each reconstructed agent reads the latest explicit learner preferences", () => {
	const faux = createFauxCore({});
	const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const profile = defaultLearnerProfile();
	profile.manual.preferenceOrder = "examples-first";
	profile.manual.sessionMinutes = 15;
	writeLearnerProfile(profile);
	const teacher = createTeacherAgent(undefined, { engine });
	assert.match(teacher.state.systemPrompt, /Presentation preference: examples-first/);
	assert.match(teacher.state.systemPrompt, /Preferred session length: 15 minutes/);
	profile.manual.preferenceOrder = "principles-first";
	writeLearnerProfile(profile);
	const practice = createPracticeAgent({ chatId: "p", chatStore: { getChat: () => null } }, { engine });
	assert.match(practice.state.systemPrompt, /Presentation preference: principles-first/);
	assert.match(practice.state.systemPrompt, /confusable pair/i);
	const prober = createProberAgent({} as Parameters<typeof createProberAgent>[0], { engine, tools: {} });
	assert.match(prober.state.systemPrompt, /Presentation preference: principles-first/);
});
