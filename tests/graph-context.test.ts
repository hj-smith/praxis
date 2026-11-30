/**
 * THE GRAPH-CONTEXT MARKER (owner, 2026-10-04 late): a session started
 * with map picks gets its context as a SEPARATE custom message BEFORE
 * the learner's first user message — the picked propositions plus the
 * reasoning chains among them (formatChainLine lines), no more seed
 * text glued into the opening prompt. The model reads the marker's
 * content (toLlmMessages flattens it to a user message like every
 * marker); `details` feeds the transcript's collapsible
 * GraphContextCard (render-practice pins live in the render suite).
 *
 * The route pin drives POST /api/chats under an isolated LH_DATA_DIR
 * (the birth-stamp discipline): picks ride the CREATION, the marker
 * lands as message[0], and the chains derive from the live graph
 * snapshot.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";

// ── the seam, BEFORE any config-loading import ──────────────────────────────
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-context-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { newGraphContextMessage } = await import("../src/core/native-messages.ts");
const { toLlmMessages } = await import("../src/core/native-messages.ts");
import type { LhMessage } from "../src/core/native-messages.ts";
const { projectView } = await import("../src/core/view.ts");
const { POST } = await import("../app/api/chats/route.ts");
const { initialPromptOwed } = await import("../components/chat.tsx");
const { chatStore } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { fitGraphContext, handleChatRequest } = await import("../src/server/chat-handler.ts");
const { createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn, settledTurnResponse } = await import("../src/server/turn-runs.ts");
const { PUT: saveSettings } = await import("../app/api/settings/[section]/route.ts");
const { resolveRoleSpec } = await import("../src/core/settings-resolution.ts");
const { settingsStore } = await import("../src/store/settings.ts");
const { sourceOrganizationStore } = await import("../src/store/source-organization.ts");
const { SOURCE_ORGANIZATION_FILE } = await import("../config.ts");
const { GET: readKnowledgePoints } = await import("../app/api/graph/route.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const PICKS = [
	{ id: "n_a", name: "Modus ponens", statement: "If P implies Q and P holds, Q holds." },
	{ id: "n_b", name: "Soundness", statement: "A valid argument from true premises has a true conclusion." },
];

it("GET /api/graph carries the original read error and leaves the source file intact", async () => {
	const corrupt = "{\"placements\":]";
	fs.mkdirSync(path.dirname(SOURCE_ORGANIZATION_FILE), { recursive: true });
	fs.writeFileSync(SOURCE_ORGANIZATION_FILE, corrupt);
	try {
		let reason = "";
		assert.throws(() => sourceOrganizationStore.read(), (error: Error) => { reason = error.message; return true; });
		const url = "http://test/api/graph";
		const res = await readKnowledgePoints(new Request(url, { headers: { Accept: "application/json" } }));
		assert.equal(res.status, 500);
		assert.deepEqual(await res.json(), { error: reason });
		const legacy = await readKnowledgePoints(new Request(url));
		assert.equal(legacy.status, 500);
		assert.equal(await legacy.text(), reason);
		assert.equal(fs.readFileSync(SOURCE_ORGANIZATION_FILE, "utf8"), corrupt);
	} finally {
		fs.rmSync(SOURCE_ORGANIZATION_FILE);
	}
});

// ── the pure marker ─────────────────────────────────────────────────────────

describe("newGraphContextMessage", () => {
	it("frames the context for the model: propositions listed, chains appended", () => {
		const m = newGraphContextMessage(PICKS, ["Modus ponens → Soundness"]);
		assert.equal(m.customType, "graph-context");
		assert.match(m.content, /\[Session context\] — picked from the learner's knowledge map/);
		// IDS FIRST (owner round 9): every pick carries its id — the problem
		// tool's target field references these; names alone no longer.
		assert.ok(m.content.includes(`- [${PICKS[0]!.id}] Modus ponens: If P implies Q and P holds, Q holds.`));
		assert.ok(m.content.includes("Reasoning chains among them"));
		assert.ok(m.content.includes("- Modus ponens → Soundness"));
		// the UI payload is the structured pick, not the flattened text
		assert.deepEqual(m.details, { propositions: PICKS, chains: ["Modus ponens → Soundness"] });
	});

	it("no chains: the chains section stays out entirely", () => {
		const m = newGraphContextMessage(PICKS, []);
		assert.ok(!m.content.includes("Reasoning chains"));
		assert.deepEqual(m.details, { propositions: PICKS, chains: [] });
	});

	it("toLlmMessages flattens it to a user message (the model's face)", () => {
		const m = newGraphContextMessage(PICKS, ["Modus ponens → Soundness"]);
		const wire = toLlmMessages([m as unknown as LhMessage] as never);
		assert.equal(wire.length, 1);
		assert.equal(wire[0]!.role, "user");
		assert.ok(String((wire[0]!.content as { text?: string }[])[0]!.text).includes("[Session context]"));
	});

	it("projectView: a user-side data part — never a text bubble", () => {
		const m = newGraphContextMessage(PICKS, []);
		const view = projectView([m as unknown as LhMessage] as never);
		assert.equal(view.length, 1);
		assert.equal(view[0]!.role, "user");
		const part = view[0]!.parts[0] as { type: string; data: unknown };
		assert.equal(part.type, "data-graph-context");
		assert.deepEqual(part.data, m.details);
	});
});

// ── the first-send gate (the dead first turn, owner report 2026-10-04) ──────

describe("initialPromptOwed", () => {
	it("a marker-only record still owes the prompt — scaffolding is not conversation", () => {
		const marker = newGraphContextMessage(PICKS, []);
		assert.equal(initialPromptOwed([marker as never], "drill me on logic"), true);
	});

	it("once a user or assistant message exists, the prompt is spent", () => {
		const marker = newGraphContextMessage(PICKS, []);
		const user = { role: "user" } as never;
		assert.equal(initialPromptOwed([marker as never, user], "drill me"), false);
		assert.equal(initialPromptOwed([{ role: "assistant" } as never], "drill me"), false);
	});

	it("no prompt → nothing owed (the empty-draft case)", () => {
		assert.equal(initialPromptOwed([], undefined), false);
	});
});

// ── the route (picks ride the creation) ─────────────────────────────────────

describe("POST /api/chats — graphContext becomes message[0]", () => {
	it("writes the marker before any user message; chains derive from the live graph", async () => {
		// Seed the map: two picked nodes joined by one chain.
		const node = (id: string, name: string, statement: string) => ({
			id, name, statement, aliases: [] as string[], createdAt: "2026-10-01T00:00:00.000Z", provenance: [],
		});
		graphStore.appendNode(node("n_a", "Modus ponens", "If P implies Q and P holds, Q holds."));
		graphStore.appendNode(node("n_b", "Soundness", "A valid argument from true premises has a true conclusion."));
		graphStore.appendChain({
			id: "arg_1", premises: ["n_a"], conclusion: "n_b",
			provenance: [], createdAt: "2026-10-01T00:00:00.000Z",
		});

		const res = await POST(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "drill me on logic",
				kind: "practice",
				graphContext: { propositions: PICKS },
			}),
		}));
		assert.equal(res.status, 200);
		const { id } = (await res.json()) as { id: string };

		const record = chatStore.getChat(id)!;
		assert.equal(record.messages.length, 1, "the marker is message[0], alone until the first turn");
		const m = record.messages[0] as { role: string; customType: string; content: string };
		assert.equal(m.role, "custom");
		assert.equal(m.customType, "graph-context");
		assert.ok(m.content.includes("- [n_a] Modus ponens: If P implies Q and P holds, Q holds."));
		// the chain AMONG the picks rides the marker (formatChainLine shape — names)
		assert.ok(m.content.includes("- Modus ponens → Soundness"));
	});

	it("stores all 100 picks and only shortens the model copy when the turn window needs room", async () => {
		const picks = Array.from({ length: 100 }, (_, i) => ({ id: `n_${i}`, name: `Point ${i}`, statement: "A complete statement." }));
		const res = await POST(new Request("http://test/api/chats", {
			method: "POST", body: JSON.stringify({ graphContext: { propositions: picks } }),
		}));
		assert.equal(res.status, 200);
		const { id } = await res.json() as { id: string };
		const messages = chatStore.getChat(id)!.messages;
		const marker = messages[0]!;
		assert.ok(marker.role === "custom" && marker.customType === "graph-context");
		assert.deepEqual(marker.details, { propositions: picks, chains: [] });
		assert.equal(fitGraphContext(messages, 8192, 200), messages);
		const [bounded] = fitGraphContext(messages, 384, 200);
		assert.ok(bounded?.role === "custom");
		assert.match(bounded.content, /\[n_0\] Point 0/);
		assert.doesNotMatch(bounded.content, /\[n_99\]/);
		assert.ok(Math.ceil(bounded.content.length / 4) + 200 <= 384);
		assert.match(marker.content, /\[n_99\] Point 99/);
		assert.deepEqual(chatStore.getChat(id)!.messages, messages);
	});

	it("saves only the main model, opens a chat and answers without requiring either optional slot", async (t) => {
		const savedKey = process.env.OPENAI_API_KEY;
		process.env.OPENAI_API_KEY = "fixture-main-model";
		t.after(() => {
			if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = savedKey;
		});
		const strong = { model: { provider: "openai", id: "gpt-4" } };
		const saved = await saveSettings(new Request("http://test/api/settings/models", {
			method: "PUT", body: JSON.stringify({ strong }),
		}), { params: Promise.resolve({ section: "models" }) });
		assert.equal(saved.status, 200, await saved.text());
		const settings = settingsStore.readSettings();
		assert.deepEqual(settings?.models, { strong });
		assert.equal(resolveRoleSpec("extractor", settings)?.id, strong.model.id);
		const res = await POST(new Request("http://test/api/chats", {
			method: "POST", body: JSON.stringify({ title: "Main model only", kind: "practice" }),
		}));
		assert.equal(res.status, 200);
		const { id } = await res.json() as { id: string };
		assert.deepEqual(chatStore.getChat(id)?.settings?.model, strong.model);
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage("Main model replied.")]);
		const turn = await handleChatRequest(new Request("http://test/api/chat", {
			method: "POST", body: JSON.stringify({ chatId: id, input: { type: "text", text: "Begin." } }),
		}), (opts) => createPracticeAgent({ chatId: id, chatStore, graphNodes: () => [] }, { ...opts, engine: { model: faux.getModel(), streamFn: faux.streamSimple } }), undefined, async () => []);
		assert.equal(turn.status, 200);
		const running = runningTurn(id);
		await (running ? new Response(running.subscribe()) : settledTurnResponse(id)).text();
		const answer = chatStore.getChat(id)?.messages.find((message) => message.role === "assistant");
		assert.ok(answer?.content.some((block) => block.type === "text" && block.text === "Main model replied."));
	});

	it("no picks (or malformed) → no marker, an empty record as before", async () => {
		for (const body of [{ title: "t" }, { title: "t", graphContext: { propositions: "junk" } }]) {
			const res = await POST(new Request("http://test/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}));
			const { id } = (await res.json()) as { id: string };
			assert.equal(chatStore.getChat(id)!.messages.length, 0);
		}
	});
});
