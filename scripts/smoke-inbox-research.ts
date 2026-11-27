/** Offline smoke: all imports happen after choosing a fresh, disposable data root. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const scratch = mkdtempSync(path.join(tmpdir(), "lh-research-smoke-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "fake-auth");
process.env.LH_IGNORE_ENV_KEYS = "1";
writeFileSync(process.env.LH_AUTH_FILE, "{}");
try {
	const { createCaptureStore } = await import("../src/store/capture.ts");
	const { createInboxOrganizer } = await import("../src/server/inbox-organizer.ts");
	const { createInboxResearch, learningCardsResponse } = await import("../src/server/inbox-research.ts");
	const { createLearningCardStore } = await import("../src/store/learning-cards.ts");
	const { clusterVersion } = await import("../src/core/learning-card.ts");
	const { registerLearningCardTools } = await import("../mcp/learning-card-tools.ts");
	const store = createCaptureStore(process.env.LH_DATA_DIR), cards = createLearningCardStore(process.env.LH_DATA_DIR);
	const captured = store.capture({ kind: "question", title: "Stress", text: "How does stress differ from strain?", url: "https://example.org/mechanics" });
	let calls = 0, fetches = 0;
	const research = createInboxResearch({ cards, snapshot: () => ({ clusters: store.readOrganization().clusters, inbox: store.readPriorities().inbox }),
		createFetcher: () => async url => { fetches++; return { url, title: "Fake mechanics source", text: "Stress is force per area.", links: [], fetched_at: new Date().toISOString() }; },
		model: async () => async () => {
			calls++;
			const capture = { text: "The learner asks about stress and strain.", evidence: { kind: "capture", item_ids: [captured.inbox_id] } };
			const source = { text: "Stress is force per area.", evidence: { kind: "source", source_ids: ["s1"] } };
			const background = { text: "Check units when comparing quantities.", evidence: { kind: "model_background", confidence: "low" } };
			return { what_it_says: [capture], key_concepts: [source], background_context: [background], web_research: [source], common_misconceptions: [background], self_test: Array.from({ length: 3 }, () => ({ question: { ...source, text: "Define stress?" }, answer_points: [source] })) };
		},
	}, { LH_RESEARCH_DAILY_CALLS: "2" });
	const organizer = createInboxOrganizer({ store, recall: async () => [{ id: "node-stress", kind: "proposition", score: 1 }] as never, afterOrganize: () => research.schedule() });
	const started = performance.now();
	await organizer.organize();
	await new Promise(resolve => setTimeout(resolve, 10));
	await research.run();
	const cluster = store.readOrganization().clusters[0]!;
	assert.equal(cards.read(cluster.cluster_id, clusterVersion(cluster, store.readPriorities().inbox))?.status, "ready");
	await research.run(); assert.equal(calls, 1); assert.equal(fetches, 1);
	const index = JSON.parse(readFileSync(path.join(process.env.LH_DATA_DIR, "capture", "cards", "node-index.json"), "utf8"));
	assert.equal(index["node-stress"][0].cluster_id, cluster.cluster_id);
	for (const scope of ["read", "review", "full"] as const) {
		const handlers: Record<string, (input: unknown) => Promise<any>> = {};
		const server = { registerTool(name: string, _config: unknown, handler: (input: unknown) => Promise<any>) { handlers[name] = handler; } } as unknown as McpServer;
		registerLearningCardTools(server, { scope: () => scope, request: pathname => learningCardsResponse(new Request(`http://isolated.invalid${pathname}`)) });
		const response = await handlers.get_learning_card!({ node_id: "node-stress" });
		assert.equal(response.isError, undefined);
		const question = response.structuredContent.data.cards[0].interpretation.self_test[0];
		assert.equal(Object.hasOwn(question, "answer_points"), scope !== "read");
		if (scope === "read") assert.doesNotMatch(JSON.stringify(response), /answer_points/);
	}
	organizer.stop(); research.stop();
	console.log(JSON.stringify({ status: "passed", model: "fake", model_calls: calls, page_fetches: fetches, indexed_nodes: Object.keys(index).length, scopes_checked: ["read", "review", "full"], real_network_requests: 0, cost: 0, elapsed_ms: Math.round(performance.now() - started) }));
} finally {
	assert.ok(path.resolve(scratch).startsWith(path.resolve(tmpdir()) + path.sep));
	rmSync(scratch, { recursive: true, force: true });
}
