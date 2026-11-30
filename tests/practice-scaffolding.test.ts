import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { PATHS } from "../config.ts";
import { composeInstructions, createPracticeAgent } from "../src/agent/teacher-agent.ts";
import { withArgumentHeal } from "../src/agent/tools/heal.ts";
import { problemInputObject, problemTool, type ProblemInput } from "../src/agent/tools/practice.ts";
import { activeProblemOf, modelSolutionForConclude } from "../src/core/native-messages.ts";
import { handleChatRequest } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";

process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const WORKED: ProblemInput = {
	statement: "Study how $2x+4=10$ is solved and explain why step 1 is valid.",
	mode: "worked",
	steps: [
		{ move: "$2x=6$", why: "Subtract 4 from both sides to preserve equality." },
		{ move: "$x=3$", why: "Divide both sides by the nonzero coefficient 2." },
	],
	explainStep: 1,
	modelSolution: "Subtract 4 from both sides: $2x=6$. Divide by 2: $x=3$.",
};
const COMPLETION: ProblemInput = {
	statement: "Complete the missing step and its reason for $3x+6=18$.",
	mode: "completion",
	steps: [
		{ move: "$3x=12$", why: "Subtract 6 from both sides to preserve equality." },
		{ move: "$x=4$", why: "Divide both sides by the nonzero coefficient 3.", hidden: true },
	],
	modelSolution: "Subtract 6 from both sides: $3x=12$. Divide by 3: $x=4$.",
};
const INDEPENDENT: ProblemInput = {
	statement: "Solve $5x+10=35$.",
	mode: "recall",
	modelSolution: "Subtract 10, then divide by 5: $x=5$.",
};
const CONCLUDE = {
	outcome: "solved",
	verdict: "The requested explanation and moves are correct.",
	rung: null,
	missClass: null,
	retest: false,
};

function validate(input: unknown): ProblemInput {
	return validateToolArguments(
		{ name: "problem", parameters: problemInputObject } as never,
		{ id: "p", type: "toolCall", name: "problem", arguments: input } as never,
	) as ProblemInput;
}

async function reject(input: ProblemInput, expected: RegExp) {
	const gate = { problemActive: false };
	const tool = problemTool(gate);
	const result = await tool.execute("invalid", validate(input));
	assert.equal(result.isError, true);
	assert.match((result.content[0] as { text: string }).text, expected);
	assert.equal(gate.problemActive, false);
	const corrected = await tool.execute("corrected", validate(WORKED));
	assert.equal(corrected.isError, undefined);
	assert.equal(corrected.terminate, true);
}

describe("practice scaffolding schema and execution", () => {
	for (const input of [WORKED, COMPLETION, INDEPENDENT]) {
		it(`accepts ${input.mode} while retaining the committed modelSolution`, async () => {
			const validated = validate(input);
			assert.equal(validated.modelSolution, input.modelSolution);
			const result = await problemTool({ problemActive: false }).execute("p", validated);
			assert.equal(result.isError, undefined);
			assert.equal(result.terminate, true);
		});
	}

	it("requires a modelSolution in scaffolded modes and rejects malformed step shapes", () => {
		const { modelSolution: _solution, ...withoutSolution } = WORKED;
		assert.throws(() => validate(withoutSolution));
		for (const steps of [[{ move: "move" }], [{ move: "move", why: {} }], [{ move: "move", why: "why", hidden: "yes" }]]) {
			assert.throws(() => validate({ ...WORKED, steps }));
		}
		for (const explainStep of [0, -1, "first"]) {
			assert.throws(() => validate({ ...WORKED, explainStep }));
		}
	});

	it("heals encoded scaffold mode, steps, and index before schema validation", () => {
		const tool = withArgumentHeal(problemTool({ problemActive: false }));
		const input = validate(tool.prepareArguments!({
			...WORKED,
			mode: '"worked"',
			steps: JSON.stringify(WORKED.steps),
			explainStep: "1",
		}));
		assert.equal(input.mode, "worked");
		assert.deepEqual(input.steps, WORKED.steps);
		assert.equal(input.explainStep, 1);
	});

	for (const mode of ["worked", "completion"] as const) {
		it(`${mode} rejects missing or empty steps without occupying the problem slot`, async () => {
			await reject({ ...WORKED, mode, steps: undefined }, /requires nonempty steps/);
			await reject({ ...WORKED, mode, steps: [] }, /requires nonempty steps/);
		});
	}

	it("rejects blank moves and reasons, including withheld content", async () => {
		await reject({ ...WORKED, steps: [{ move: "  ", why: "why" }] }, /nonblank move and why/);
		await reject({ ...COMPLETION, steps: [{ move: "move", why: "\n\t", hidden: true }] }, /nonblank move and why/);
	});

	it("requires a real hidden step in completion", async () => {
		await reject({ ...COMPLETION, steps: WORKED.steps }, /at least one hidden:true/);
		await reject({ ...COMPLETION, steps: WORKED.steps!.map((step) => ({ ...step, hidden: false })) }, /at least one hidden:true/);
	});

	it("bounds explainStep to a visible 1-based step", async () => {
		await reject({ ...WORKED, explainStep: 3 }, /1-based step index from 1 to 2/);
		await reject({ ...COMPLETION, explainStep: 2 }, /visible step/);
		const result = await problemTool({ problemActive: false }).execute("p", validate({ ...COMPLETION, explainStep: 1 }));
		assert.equal(result.isError, undefined);
	});

	it("worked treats every step as visible even if marked hidden", async () => {
		const result = await problemTool({ problemActive: false }).execute("p", validate({
			...WORKED,
			steps: WORKED.steps!.map((step) => ({ ...step, hidden: true })),
		}));
		assert.equal(result.isError, undefined);
	});

	it("independent modes ignore optional scaffold semantics", async () => {
		for (const mode of ["recall", "discrimination", "composition"] as const) {
			const result = await problemTool({ problemActive: false }).execute("p", validate({
				...INDEPENDENT, mode, steps: [], explainStep: 99,
			}));
			assert.equal(result.isError, undefined);
		}
	});

	it("keeps the existing active-problem and target gates for scaffolded modes", async () => {
		const active = await problemTool({ problemActive: true }).execute("p", WORKED);
		assert.equal(active.isError, true);
		assert.match((active.content[0] as { text: string }).text, /a problem is already active/);
		const gate = { problemActive: false };
		const tool = problemTool(gate, () => [{ id: "linear", name: "Linear equations" }]);
		const input = validate(tool.prepareArguments!({ ...COMPLETION, target: ["Linear equations"] }));
		assert.deepEqual(input.target, ["linear"]);
		const unknown = await tool.execute("bad-target", { ...input, target: ["unknown"] });
		assert.equal(unknown.isError, true);
		assert.equal(gate.problemActive, false);
		const posed = await tool.execute("p", input);
		assert.equal(posed.isError, undefined);
	});
});

describe("practice scaffold flow", () => {
	it("worked explanation → conclusion → explicit next → completion → independent uses the existing thinking lane", async () => {
		const chat = chatStore.createChat("Test: scaffold fading", "practice");
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		const faux = createFauxCore({});
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("problem", WORKED, { id: "worked" })], { stopReason: "toolUse" }),
			(context) => {
				assert.match(JSON.stringify(context.messages), /Your thinking:.*equal quantities/s);
				return fauxAssistantMessage([fauxToolCall("conclude", CONCLUDE, { id: "worked-done" })], { stopReason: "toolUse" });
			},
			() => fauxAssistantMessage([fauxText("Your explanation identifies why equality is preserved.")]),
			() => fauxAssistantMessage([fauxToolCall("problem", COMPLETION, { id: "completion" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxToolCall("conclude", CONCLUDE, { id: "completion-done" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage([fauxText("The missing move and its reason are correct.")]),
			() => fauxAssistantMessage([fauxToolCall("problem", INDEPENDENT, { id: "independent" })], { stopReason: "toolUse" }),
		]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const factory: Parameters<typeof handleChatRequest>[1] = (opts) => createPracticeAgent(
			{ chatId: chat.id, chatStore }, { engine, messages: opts.messages },
		);
		const send = async (input: unknown) => {
			const response = await handleChatRequest(new Request("http://test/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: chat.id, input }),
			}), factory);
			assert.equal(response.status, 200, await response.text());
			const handle = runningTurn(chat.id);
			if (handle) await new Response(handle.subscribe()).text();
			return chatStore.getChat(chat.id)!.messages;
		};
		try {
			const posed = await send({ type: "text", text: "Practice this newly learned lesson." });
			assert.deepEqual(activeProblemOf(posed)?.input, WORKED);
			const explained = await send({ type: "thinking", problemCallId: "worked", text: "Subtracting equal quantities from equal sides preserves equality." });
			assert.equal(activeProblemOf(explained), null);
			assert.equal(modelSolutionForConclude(explained, "worked-done"), WORKED.modelSolution);
			const completed = await send({ type: "next" });
			assert.deepEqual(activeProblemOf(completed)?.input, COMPLETION);
			const finished = await send({ type: "thinking", problemCallId: "completion", text: "$x=4$: divide both sides by nonzero 3." });
			assert.equal(activeProblemOf(finished), null);
			assert.equal(modelSolutionForConclude(finished, "completion-done"), COMPLETION.modelSolution);
			const independent = await send({ type: "next" });
			assert.deepEqual(activeProblemOf(independent)?.input, INDEPENDENT);
		} finally {
			unlinkSync(path.join(PATHS.chats, `${chat.id}.json`));
		}
	});
});

describe("scaffolding prompt composition", () => {
	it("delivers the fading sequence and keeps self-explanation in the existing thinking field", () => {
		const prompt = composeInstructions("practice");
		assert.match(prompt, /worked → completion → independent/);
		assert.match(prompt, /give one fewer step: hide one additional complete step/);
		assert.match(prompt, /A miss restores one level of support for the next problem/);
		assert.match(prompt, /Do not force this sequence on a learner who has already demonstrated fluent independent use/);
		assert.match(prompt, /Normally follow a worked example with a new problem of the same structure/);
		assert.match(prompt, /The response uses the existing thinking field/);
		assert.match(prompt, /Do not ask the learner to solve the example independently/);
		assert.match(composeInstructions("teacher"), /point out the lesson-to-practice entry/);
	});
});
