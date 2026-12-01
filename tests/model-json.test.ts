import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { piEngineForSpec, piModels } from "../src/agent/models.ts";
import type { GraphNode } from "../src/core/contracts.ts";
import { BUILTIN_MICRO_LABS } from "../src/core/micro-lab.ts";
import type { UserSettings } from "../src/core/settings.ts";
import { promptModelJson } from "../src/server/model-json.ts";
import { arenaResponse, createArenaService } from "../src/server/arena.ts";
import { audioWalkPostResponse, createAudioWalkService } from "../src/server/audio-walk.ts";
import { createFeynmanService, feynmanResponse } from "../src/server/feynman.ts";
import { counterfactualResponse, createHypergraphIntelService } from "../src/server/hypergraph-intel.ts";
import { microLabPostResponse } from "../src/server/micro-lab.ts";

const faux = fauxProvider({ provider: "model-json-fixture", models: [{ id: "cheap" }, { id: "strong" }] });
piModels().setProvider(faux.provider);
after(() => piModels().deleteProvider(faux.provider.id));
const cheap = { provider: faux.provider.id, id: "cheap", thinkingLevel: "off" } as const;
const strong = { ...cheap, id: "strong" };
const settingsStore = {
	readSettings: (): UserSettings => ({ version: 1, models: {
		cheap: { model: cheap, thinkingLevel: "off", cacheRetention: "short" },
		strong: { model: strong, thinkingLevel: "off", cacheRetention: "long" },
	} }),
};

const post = (name: string, body: object) => new Request(`http://localhost/api/${name}`, {
	method: "POST", body: JSON.stringify(body),
});

test("one tool-free turn accepts raw, fenced and prose-wrapped JSON", async () => {
	const engine = piEngineForSpec(cheap, false);
	for (const raw of ['{"answer":42}', '```JSON\n{"answer":42}\n```', '结果如下 {"answer":42}。',
		'好的（格式见 {example}）：```json\n{"answer":42}\n``` 希望对你有帮助。']) {
		faux.setResponses([(context) => {
			const system = context.messages.find(message => message.role === "system");
			assert.equal(system?.content, "fixture system");
			assert.deepEqual(system?.toolsAdded ?? [], []);
			assert.equal(context.messages.find(message => message.role === "user")?.content, "fixture question");
			return fauxAssistantMessage([fauxText(raw.slice(0, 5)), fauxThinking("not result text"), fauxText(raw.slice(5))]);
		}]);
		const before = faux.state.callCount;
		assert.deepEqual(await promptModelJson(engine, {}, "fixture system", "fixture question"), { answer: 42 });
		assert.equal(faux.state.callCount, before + 1);
	}
});

const malformed = '原样返回：```json\n{"answer":}\n```';

test("bad JSON reports the parse cause and the complete model reply", async () => {
	faux.setResponses([fauxAssistantMessage(malformed)]);
	await assert.rejects(promptModelJson(piEngineForSpec(cheap, false), {}, "fixture system", "fixture question"), (error) => {
		assert.ok(error instanceof SyntaxError);
		assert.ok(error.cause instanceof SyntaxError);
		assert.ok(error.message.includes(error.cause.message));
		assert.ok(error.message.endsWith(malformed));
		return true;
	});
});

test("stop reason and provider HTTP status follow the calling feature's policy", async () => {
	const engine = piEngineForSpec(cheap, false);
	faux.setResponses([fauxAssistantMessage('{"answer":42}', { stopReason: "length" })]);
	assert.deepEqual(await promptModelJson(engine, {}, "system", "question"), { answer: 42 });
	faux.setResponses([fauxAssistantMessage('{"answer":42}', { stopReason: "length" })]);
	await assert.rejects(promptModelJson(engine, { requireStop: true }, "system", "question"), { status: 502, message: "Model generation stopped: length" });
	const errorMessage = "Provider rejection (401): fixture reason";
	for (const [requireStop, status] of [[true, 401], [false, 502]] as const) {
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage })]);
		await assert.rejects(promptModelJson(engine, { requireStop }, "system", "question"), { status, message: errorMessage });
	}
});

const nodes: GraphNode[] = [{ id: "n_fixture", name: "Envelope decay", statement: "Damping reduces the amplitude envelope.", aliases: [], provenance: [], createdAt: "2026-10-01T00:00:00.000Z" }];
const graphStore = { readNodes: () => nodes, readChains: () => [], readSources: () => [], readEpistemic: () => [], appendEpistemic: () => {}, appendNode: () => {} };
const chatStore = { listChats: () => [], getChat: () => null, createChat: () => { throw new Error("planning must not create a chat"); }, saveMessages: () => {} };
const arena = createArenaService({ graphStore, settingsStore, recallFn: async () => [], appendEpistemicRecord: () => {} });
const feynman = createFeynmanService({ graphStore, settingsStore, chatStore });
const walk = createAudioWalkService({ graphStore, settingsStore, chatStore,
	readLibraryDocs: () => [{ kind: "source", id: "s_fixture", title: "A note on damping", text: "Damping decreases the envelope.", location: { filePath: "fixture.md" } }],
});
const hypergraph = createHypergraphIntelService({ graphStore, settingsStore });

const features = [
	{ name: "arena", slot: "cheap", payload: { advocateOpening: "Fixture advocate", criticOpening: "Fixture critic" },
		serve: () => arenaResponse(post("arena", { action: "start", claim: "The envelope decays", locale: "en" }), arena) },
	{ name: "feynman", slot: "cheap", payload: { reply: "Fixture apprentice" },
		serve: () => feynmanResponse(post("feynman", { action: "start", topic: "Envelope decay", locale: "en" }), feynman) },
	{ name: "audio-walk", slot: "cheap", payload: (userPrompt: string) => ({ title: "Fixture episode", stops: JSON.parse(userPrompt).stops.map(({ stopId }: { stopId: string }) => ({
		stopId, dialogue: [{ speaker: "hostA", text: "Fixture navigator" }, { speaker: "hostB", text: "Fixture co-host" }], question: "Why does it decay?", scaffoldHint: "Think about the energy loss.",
	})) }), serve: () => audioWalkPostResponse(post("audio-walk", { action: "plan", locale: "en", maxStops: 1 }), walk) },
	{ name: "hypergraph", slot: "strong", payload: { narrative: "Fixture counterfactual" },
		serve: () => counterfactualResponse(post("graph/counterfactual", { targetNodeId: "n_fixture", assumptionText: "No damping" }), hypergraph) },
	{ name: "micro-lab", slot: "strong", payload: { ...BUILTIN_MICRO_LABS[0]!, title: "Fixture Micro-Lab", translations: undefined },
		serve: () => microLabPostResponse(post("micro-lab", { topic: "Envelope decay", generate: true, language: "en" }), { graphStore, resolveEngine: () => piEngineForSpec(strong, true, undefined, () => "long") }) },
];

for (const feature of features) test(`${feature.name} parses model output at its API and reports malformed replies`, async () => {
	const label = {
		arena: "Fixture advocate", feynman: "Fixture apprentice", "audio-walk": "Fixture episode",
		hypergraph: "Fixture counterfactual", "micro-lab": "Fixture Micro-Lab",
	}[feature.name as "arena" | "feynman" | "audio-walk" | "hypergraph" | "micro-lab"];
	for (const wrapped of [false, true]) {
		faux.setResponses([(context, options, _state, model) => {
			assert.equal(model.id, feature.slot);
			assert.equal(options?.cacheRetention, feature.slot === "cheap" ? "short" : "long");
			assert.equal(options?.reasoning, undefined);
			const input = context.messages.find(message => message.role === "user")?.content;
			assert.equal(typeof input, "string");
			const payload = typeof feature.payload === "function" ? feature.payload(input as string) : feature.payload;
			const json = JSON.stringify(payload);
			return fauxAssistantMessage(wrapped ? `好的：{说明}\n\`\`\`json\n${json}\n\`\`\`\n希望有帮助。` : json);
		}]);
		const before = faux.state.callCount;
		const result = await feature.serve();
		const body = await result.text();
		assert.equal(result.status, 200, body);
		assert.ok(body.includes(label), body);
		assert.equal(faux.state.callCount, before + 1);
	}
	faux.setResponses([fauxAssistantMessage(malformed)]);
	const failure = await feature.serve();
	assert.equal(failure.status, 500);
	const body = await failure.json();
	assert.deepEqual(Object.keys(body), ["error"]);
	assert.match(body.error, /Invalid JSON in model reply: .+/);
	assert.ok(body.error.endsWith(malformed));
});
