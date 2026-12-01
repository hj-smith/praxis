import assert from "node:assert/strict";
import fs from "node:fs";
import { after, beforeEach, describe, it, type TestContext } from "node:test";
import { LEDGER_FILES, PATHS, POSITIONS_FILE, SOURCES_FILE } from "../config.ts";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";
import {
	canonicalChainKey,
	deriveEpistemicMap,
	detectPotentialContradictions,
	diffGraphBetween,
	reconstructGraphAtTime,
	type ArenaEpistemicLedgerRow,
	type EpistemicRecord,
	type GraphMutationRecord,
} from "../src/core/graph-mutations.ts";
import {
	BUILTIN_MENTAL_MODELS,
	findStructuralIsomorphisms,
	matchBuiltinMentalModels,
} from "../src/core/graph-isomorphism.ts";
import { propagatePerturbation } from "../src/core/graph-counterfactual.ts";
import { getGraph, graphSnapshot, mergeFindings, type GraphDeps } from "../src/core/graph.ts";
import {
	deleteGraphNode as deleteNodeCore,
	deleteSessionFromGraph,
} from "../src/core/graph-deletion.ts";
import { filterGraphAtTime } from "../src/core/graph-terrain.ts";
import { chatStore } from "../src/store/chats.ts";
import { graphStore } from "../src/store/graph.ts";
import { settingsStore } from "../src/store/settings.ts";
import { createArenaService } from "../src/server/arena.ts";
import { counterfactualResponse, createHypergraphIntelService, isomorphismResponse } from "../src/server/hypergraph-intel.ts";
import {
	GET as getNodeEpistemicRoute,
	POST as postNodeEpistemicRoute,
} from "../app/api/graph/nodes/[id]/epistemic/route.ts";
import {
	GET as getIsomorphismRoute,
	POST as postIsomorphismRoute,
} from "../app/api/graph/isomorphism/route.ts";
import {
	GET as getCounterfactualRoute,
	POST as postCounterfactualRoute,
} from "../app/api/graph/counterfactual/route.ts";

it("shares the canonical chain key without mutating the premises or collapsing multiplicity", () => {
	const premises = ["n_2", "n_10", "n_2"];
	assert.equal(canonicalChainKey(premises, "n_target"), "n_10+n_2+n_2>n_target");
	assert.equal(canonicalChainKey(["n_2", "n_2", "n_10"], "n_target"), canonicalChainKey(premises, "n_target"));
	assert.deepEqual(premises, ["n_2", "n_10", "n_2"]);
});

// ─── Ledger Isolation ───────────────────────────────────────────────────────

const MANAGED_FILES = [...Object.values(LEDGER_FILES), SOURCES_FILE, POSITIONS_FILE];
const backups: Array<{ file: string; bak: string }> = [];
const createdChats: string[] = [];

fs.mkdirSync(PATHS.graph, { recursive: true });
for (const file of MANAGED_FILES) {
	if (fs.existsSync(file)) {
		const bak = `${file}.stream2.bak`;
		fs.renameSync(file, bak);
		backups.push({ file, bak });
	}
}

function resetGraphFiles(): void {
	for (const file of MANAGED_FILES) {
		try {
			fs.unlinkSync(file);
		} catch {
			/* absent */
		}
	}
}

after(() => {
	resetGraphFiles();
	for (const { file, bak } of backups) {
		fs.renameSync(bak, file);
	}
	for (const id of createdChats) {
		try {
			fs.unlinkSync(`${PATHS.chats}/${id}.json`);
		} catch {
			/* already gone */
		}
	}
});

const graphDeps: GraphDeps = { chatStore, graphStore };

function makeNode(
	id: string,
	name: string,
	statement: string,
	chatId = "chat_teach_1",
	createdAt = "2026-11-01T10:00:00.000Z",
): GraphNode {
	return {
		id,
		name,
		statement,
		aliases: [],
		createdAt,
		provenance: chatId ? [{ chatId, messageId: "m1" }] : [],
	};
}

function makeChain(
	id: string,
	premises: string[],
	conclusion: string,
	chatId = "chat_teach_1",
	createdAt = "2026-11-01T10:00:00.000Z",
): GraphChain {
	return {
		id,
		premises,
		conclusion,
		createdAt,
		provenance: chatId ? [{ chatId, messageId: "" }] : [],
	};
}

// ─── 1. mtimeMs + size Ledger Cache ─────────────────────────────────────────

describe("mtimeMs + size ledger memoization in graphStore", () => {
	beforeEach(() => resetGraphFiles());

	it("memoizes repeated reads, clones returned objects, and invalidates on append, rewrite, and external writes", (t: TestContext) => {
		const n1 = makeNode("n_cache_1", "Cache One", "First cached proposition");
		graphStore.appendNode(n1);

		// Prime the cache
		const firstRead = graphStore.readNodes();
		assert.equal(firstRead.length, 1);

		// Mutate the returned object in caller space — must NEVER pollute cached copy
		firstRead[0]!.aliases.push("MUTATED_IN_CALLER");
		firstRead[0]!.provenance.push({ chatId: "rogue", messageId: "m99" });

		let readSyncCalls = 0;
		const origReadFileSync = fs.readFileSync;
		t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
			if (String(args[0]) === LEDGER_FILES.nodes) readSyncCalls++;
			return Reflect.apply(origReadFileSync, fs, args);
		});

		const secondRead = graphStore.readNodes();
		const thirdRead = graphStore.readNodes();
		assert.equal(readSyncCalls, 0, "unchanged mtimeMs + size hits memory cache without fs.readFileSync");
		assert.deepEqual(secondRead[0]!.aliases, [], "cached record was protected from caller mutation");
		assert.equal(thirdRead[0]!.provenance.length, 1);

		// appendNode invalidates immediately
		graphStore.appendNode(makeNode("n_cache_2", "Cache Two", "Second cached proposition"));
		const afterAppend = graphStore.readNodes();
		assert.equal(afterAppend.length, 2);
		assert.equal(readSyncCalls, 1, "append invalidated cache once");

		// External fs.appendFileSync changes byte size (even within same ms tick) -> invalidates via statSync
		const n3 = makeNode("n_cache_3", "Cache Three", "Externally appended proposition");
		fs.appendFileSync(LEDGER_FILES.nodes, `${JSON.stringify(n3)}\n`, "utf-8");
		const afterExternal = graphStore.readNodes();
		assert.equal(afterExternal.length, 3);
		assert.equal(readSyncCalls, 2, "external file size change triggered fresh read");

		// rewriteLedgers invalidates immediately
		graphStore.rewriteLedgers({ nodes: [n1] });
		const afterRewrite = graphStore.readNodes();
		assert.equal(afterRewrite.length, 1);
		assert.equal(readSyncCalls, 3, "rewriteLedgers invalidated cache");
	});
});

// ─── 2. Mutation Ledger, Reconstruction & Diff ──────────────────────────────

describe("append-only mutation ledger, time-travel reconstruction & diffGraphBetween", () => {
	beforeEach(() => resetGraphFiles());

	it("records merge, simplify, delete-node, and delete-session mutations and reconstructs historical states", () => {
		const chatA = chatStore.createChat("Polymer Lesson");
		const chatB = chatStore.createChat("Followup Lesson");
		createdChats.push(chatA.id, chatB.id);

		// Step 1: Merge initial graph with a redundant [p1,p2]->p3 alongside p1->p2 and p2->p3 so simplifyChains fires
		const stats1 = mergeFindings(
			chatA.id,
			{
				propositions: [
					{ id: "p1", name: "Monomer Ratio", statement: "Excess crosslinker raises functionality.", aliases: [] },
					{ id: "p2", name: "Branching Factor", statement: "Branching factor exceeds percolation threshold.", aliases: [] },
					{ id: "p3", name: "Macroscopic Gel", statement: "Infinite polymer network forms macroscopic gel.", aliases: [] },
				],
				chains: [
					{ premises: ["p1"], conclusion: "p2" },
					{ premises: ["p2"], conclusion: "p3" },
					{ premises: ["p1", "p2"], conclusion: "p3" }, // redundant via ancestry-cover!
				],
			},
			{ links: [] },
			graphDeps,
			{ foldedAt: "2026-11-01T12:00:00.000Z" },
		);

		assert.equal(stats1.nodes, 3);
		assert.equal(stats1.droppedChains, 1, "redundant chain simplified away");

		const mutsAfterMerge = graphStore.readMutations!();
		assert.ok(mutsAfterMerge.some((m) => m.kind === "merge" && m.addedNodeIds?.length === 3));
		const simplifyMut = mutsAfterMerge.find((m) => m.kind === "simplify");
		assert.ok(simplifyMut, "simplify mutation recorded");
		assert.equal(simplifyMut!.deletedChains?.length, 1);

		// Step 2: Merge a second session node + delete a node via deleteNodeCore
		mergeFindings(
			chatB.id,
			{
				propositions: [
					{ id: "q1", name: "Sol Fraction", statement: "Soluble oligomers leach out after swelling.", aliases: [] },
				],
				chains: [],
			},
			{ links: [] },
			graphDeps,
			{ foldedAt: "2026-11-01T12:05:00.000Z" },
		);
		const q1Node = getGraph(graphStore).nodes.find((n) => n.name === "Sol Fraction")!;
		deleteNodeCore(graphStore, q1Node.id);

		const deleteNodeMut = graphStore.readMutations!().find((m) => m.kind === "delete-node");
		assert.ok(deleteNodeMut);
		assert.equal(deleteNodeMut!.deletedNodes?.[0]?.id, q1Node.id);

		// Step 3: Delete session chatA via deleteSessionFromGraph
		const delSessionStats = deleteSessionFromGraph(graphStore, chatA.id, "delete-nodes");
		assert.equal(delSessionStats.nodesRemoved, 3);
		const deleteSessionMut = graphStore.readMutations!().find((m) => m.kind === "delete-session");
		assert.ok(deleteSessionMut);
		assert.equal(deleteSessionMut!.deletedNodes?.length, 3);
		assert.equal(deleteSessionMut!.deletedChains?.length, 2);

		// Controlled deterministic timeline test for reconstructGraphAtTime & diffGraphBetween
		const t1 = Date.parse("2026-11-02T00:00:00.000Z");
		const t2 = Date.parse("2026-11-02T01:00:00.000Z");
		const t3 = Date.parse("2026-11-02T02:00:00.000Z");
		const t4 = Date.parse("2026-11-02T03:00:00.000Z");

		const nodeA = makeNode("n_t_a", "Node A", "Foundation A holds", "src_1", new Date(t1).toISOString());
		const nodeB = makeNode("n_t_b", "Node B", "Intermediate B holds", "src_1", new Date(t1).toISOString());
		const nodeC = makeNode("n_t_c", "Node C", "Added at t2, deleted at t3", "chat_1", new Date(t2).toISOString());
		const nodeD = makeNode("n_t_d", "Node D", "Added at t4", "chat_1", new Date(t4).toISOString());

		const chainAB = makeChain("arg_t_ab", ["n_t_a"], "n_t_b", "src_1", new Date(t1).toISOString());
		const chainBC = makeChain("arg_t_bc", ["n_t_b"], "n_t_c", "chat_1", new Date(t2).toISOString());

		// Current live state at t4: nodeC and chainBC were deleted at t3; nodeD exists
		const currentNodes = [nodeA, nodeB, nodeD];
		const currentChains = [chainAB];
		const historyMutations: GraphMutationRecord[] = [
			{
				id: "mut_t1",
				kind: "merge",
				at: new Date(t1).toISOString(),
				addedNodeIds: ["n_t_a", "n_t_b"],
				addedChainIds: ["arg_t_ab"],
			},
			{
				id: "mut_t2",
				kind: "merge",
				at: new Date(t2).toISOString(),
				addedNodeIds: ["n_t_c"],
				addedChainIds: ["arg_t_bc"],
			},
			{
				id: "mut_t3_del",
				kind: "delete-node",
				at: new Date(t3).toISOString(),
				deletedNodes: [nodeC],
				deletedChains: [chainBC],
			},
			{
				id: "mut_t4",
				kind: "merge",
				at: new Date(t4).toISOString(),
				addedNodeIds: ["n_t_d"],
			},
		];

		// Reconstruct at t2 + 1000ms (after C added, BEFORE C deleted at t3, BEFORE D added at t4!)
		const atT2 = reconstructGraphAtTime(currentNodes, currentChains, historyMutations, t2 + 1000);
		assert.deepEqual(
			atT2.nodes.map((n) => n.id).sort(),
			["n_t_a", "n_t_b", "n_t_c"],
			"deleted nodeC is restored at t2 while future nodeD is excluded",
		);
		assert.deepEqual(
			atT2.chains.map((c) => c.id).sort(),
			["arg_t_ab", "arg_t_bc"],
			"deleted chainBC is restored at t2",
		);
		// filterGraphAtTime delegates to reconstructGraphAtTime when mutations are passed
		assert.deepEqual(
			filterGraphAtTime(currentNodes, currentChains, t2 + 1000, historyMutations).nodes.map((n) => n.id).sort(),
			["n_t_a", "n_t_b", "n_t_c"],
		);

		// Reconstruct at t3 + 1000ms (after C deleted, before D added)
		const atT3 = reconstructGraphAtTime(currentNodes, currentChains, historyMutations, t3 + 1000);
		assert.deepEqual(atT3.nodes.map((n) => n.id).sort(), ["n_t_a", "n_t_b"]);
		assert.deepEqual(atT3.chains.map((c) => c.id), ["arg_t_ab"]);

		// Diff between t2 and t4: C + chainBC removed, D added, plus epistemic promotion of n_t_a
		const epistemicLines: EpistemicRecord[] = [
			{
				nodeId: "n_t_a",
				status: "verified",
				scopeConditions: ["Dilute regime"],
				verifiedBy: "user",
				updatedAt: new Date(t3).toISOString(),
			},
		];
		const diff = diffGraphBetween(
			currentNodes,
			currentChains,
			historyMutations,
			epistemicLines,
			t2,
			t4,
		);
		assert.deepEqual(diff.addedNodes.map((n) => n.id), ["n_t_d"]);
		assert.deepEqual(diff.removedNodes.map((n) => n.id), ["n_t_c"]);
		assert.deepEqual(diff.removedChains.map((c) => c.id), ["arg_t_bc"]);
		const epChangeA = diff.epistemicChanges.find((c) => c.nodeId === "n_t_a");
		assert.ok(epChangeA);
		assert.equal(epChangeA!.beforeStatus, "unverified");
		assert.equal(epChangeA!.afterStatus, "verified");
	});
});

// ─── 3. Epistemic Derivation, Contradiction Detector & Arena Interop ────────

describe("epistemic trust derivation, contradiction detector & Arena ledger compatibility", () => {
	beforeEach(() => resetGraphFiles());

	it("applies provenance defaults, detects contradictions, maintains symmetric conflictWith, and normalizes Arena verdicts", async () => {
		const nSrc = makeNode("n_src_only", "Notes Claim", "Imported catalyst claim from PDF", "src_pdf_1");
		const nTeach = makeNode("n_teach", "Taught Law", "Conservation of mass holds in closed reactors", "chat_lesson_1");
		const nMixed = {
			...makeNode("n_mixed", "Mixed Claim", "Arrhenius rate rises with temperature", "src_pdf_1"),
			provenance: [
				{ chatId: "src_pdf_1", messageId: "" },
				{ chatId: "chat_lesson_1", messageId: "m2" },
			],
		};

		// Contradicting pair (English opposite polarity on shared mechanism)
		const nInc = makeNode(
			"n_inc",
			"Pressure Solubility +",
			"Higher pressure increases carbon dioxide solubility in water",
			"src_a",
			"2026-11-01T10:00:00.000Z",
		);
		const nDec = makeNode(
			"n_dec",
			"Pressure Solubility -",
			"Higher pressure decreases carbon dioxide solubility in water",
			"src_b",
			"2026-11-01T10:05:00.000Z",
		);

		const allNodes = [nSrc, nTeach, nMixed, nInc, nDec];
		const contradictions = detectPotentialContradictions(allNodes, []);
		assert.equal(contradictions.length, 1);
		assert.deepEqual([contradictions[0]!.nodeA, contradictions[0]!.nodeB], ["n_dec", "n_inc"]);

		// Baseline epistemic map
		const baseline = deriveEpistemicMap(allNodes, [], []);
		assert.equal(baseline["n_src_only"]!.status, "unverified");
		assert.equal(baseline["n_teach"]!.status, "verified");
		assert.equal(baseline["n_mixed"]!.status, "verified", "teaching link upgrades src_* node");
		assert.equal(baseline["n_inc"]!.status, "disputed");
		assert.deepEqual(baseline["n_inc"]!.conflictWith, ["n_dec"]);
		assert.equal(baseline["n_dec"]!.status, "disputed");
		assert.deepEqual(baseline["n_dec"]!.conflictWith, ["n_inc"]);

		// Symmetric manual dispute + Arena conditional & refuted verdicts
		const arenaConditional: ArenaEpistemicLedgerRow = {
			id: "ep_arena_1",
			arenaSessionId: "arena_sess_1",
			targetNodeId: "n_src_only",
			verdict: "conditional",
			refinedStatement: "Imported catalyst claim holds below 450 K",
			scopeConditions: ["T < 450 K", "Absence of sulfur poisoning"],
			rejectedFallacies: ["Unbounded thermal stability"],
			createdAt: "2026-11-01T11:00:00.000Z",
		};
		const arenaRefuted: ArenaEpistemicLedgerRow = {
			id: "ep_arena_2",
			arenaSessionId: "arena_sess_2",
			targetNodeId: "n_teach",
			verdict: "refuted",
			refinedStatement: "Fails in open nuclear system",
			scopeConditions: [],
			rejectedFallacies: ["Applied closed-reactor conservation to open relativistic plasma"],
			createdAt: "2026-11-01T11:10:00.000Z",
		};
		const resolveInc: EpistemicRecord = {
			nodeId: "n_inc",
			status: "verified",
			scopeConditions: ["Henry's law dilute gas regime"],
			verifiedBy: "user",
			updatedAt: "2026-11-01T11:20:00.000Z",
		};

		const updated = deriveEpistemicMap(
			allNodes,
			[arenaConditional, arenaRefuted, resolveInc],
			[],
		);
		assert.equal(updated["n_src_only"]!.status, "verified", "Arena conditional -> verified");
		assert.deepEqual(updated["n_src_only"]!.scopeConditions, ["T < 450 K", "Absence of sulfur poisoning"]);
		assert.equal(updated["n_teach"]!.status, "disputed", "Arena refuted -> disputed");
		assert.equal(updated["n_inc"]!.status, "verified", "later resolution overrides detector dispute");
		assert.equal(updated["n_inc"]!.conflictWith, undefined);
		assert.equal(updated["n_dec"]!.conflictWith, undefined, "symmetric peer conflict link cleared");

		// End-to-end: Arena service writes directly to LEDGER_FILES.epistemic and graphSnapshot() picks it up!
		graphStore.appendNode(nSrc);
		const arena = createArenaService({
			graphStore,
			settingsStore,
			llm: { openingClash: async () => ({ advocateOpening: "Inert purge supports the claim.", criticOpening: "Check the oxygen boundary." }) },
			recallFn: async () => [],
		});
		const started = await arena.start({ action: "start", nodeId: "n_src_only", locale: "en" });
		await arena.verdict({
			action: "verdict",
			sessionId: started.session.id,
			verdict: {
				verdict: "conditional",
				refinedStatement: "Catalyst claim holds strictly under inert N2 purge",
				scopeConditions: ["Inert N2 purge"],
				rejectedFallacies: ["Ambient oxygen extrapolation"],
			},
		});

		const snap = graphSnapshot(graphDeps);
		assert.ok(snap.epistemic);
		assert.equal(snap.epistemic!["n_src_only"]!.status, "verified");
		assert.deepEqual(snap.epistemic!["n_src_only"]!.scopeConditions, ["Inert N2 purge"]);
		assert.equal(snap.epistemic!["n_src_only"]!.verifiedBy, "arena");
		assert.ok(
			snap.timeline?.events.some((e) => e.subkind === "epistemic" && e.nodeIds.includes("n_src_only")),
			"epistemic event included in graph timeline",
		);
	});
});

// ─── 4. Leap #4 — Cross-Domain Structural Isomorphism + 4 Archetypes ────────

describe("Leap #4: Cross-Domain Structural Isomorphism & Built-in Mental Models", () => {
	it("discovers exact 1-WL hypergraph isomorphism across low-Jaccard domains and aligns node roles", () => {
		// Domain 1: Polymer Chemistry (`chat_polymer`) — Y-shaped 4-node sub-cone:
		// c_init -> c_rad, [c_rad, c_visc] => c_autoaccel
		const chemNodes: GraphNode[] = [
			makeNode("c_init", "Initiator Decomposition", "Thermal peroxide cleavage generates primary free radicals", "chat_polymer"),
			makeNode("c_rad", "Growing Macroradicals", "Propagating radical chains accumulate in bulk monomer", "chat_polymer"),
			makeNode("c_visc", "Diffusional Viscosity Cage", "High medium viscosity entangles long chains and hinders termination", "chat_polymer"),
			makeNode("c_autoaccel", "Trommsdorff Gel Autoacceleration", "Runaway polymerization rate spike occurs as termination stalls", "chat_polymer"),
		];
		const chemChains: GraphChain[] = [
			makeChain("arg_c1", ["c_init"], "c_rad", "chat_polymer"),
			makeChain("arg_c2", ["c_rad", "c_visc"], "c_autoaccel", "chat_polymer"),
		];

		// Domain 2: Financial Market Microstructure (`src_finance`) — identical Y-shaped 4-node topology, zero shared jargon:
		// f_shock -> f_margin, [f_margin, f_illig] => f_spiral
		const finNodes: GraphNode[] = [
			makeNode("f_shock", "Sovereign Yield Shock", "Unexpected bond auction tail reprices collateral haircuts", "src_finance"),
			makeNode("f_margin", "Leveraged Margin Calls", "Broker-dealers demand immediate variation margin from funds", "src_finance"),
			makeNode("f_illig", "Orderbook Depth Evaporation", "Market-makers widen bid-ask spreads and pull limit quotes", "src_finance"),
			makeNode("f_spiral", "Illiquidity Liquidation Spiral", "Forced fire-sales trigger self-reinforcing price cascade", "src_finance"),
		];
		const finChains: GraphChain[] = [
			makeChain("arg_f1", ["f_shock"], "f_margin", "src_finance"),
			makeChain("arg_f2", ["f_margin", "f_illig"], "f_spiral", "src_finance"),
		];

		const matches = findStructuralIsomorphisms(
			[...chemNodes, ...finNodes],
			[...chemChains, ...finChains],
		);

		assert.equal(matches.length, 1);
		const top = matches[0]!;
		assert.equal(top.exactWlMatch, true);
		assert.equal(top.structuralScore, 1);
		assert.ok(top.lexicalJaccard < 0.25, `expected low lexical Jaccard < 0.25, got ${top.lexicalJaccard}`);
		assert.equal(top.distinctSources, true);
		assert.equal(top.alignments.length, 4);

		// Verify exact role-by-role bijection:
		// c_init <-> f_shock, c_rad <-> f_margin, c_visc <-> f_illig, c_autoaccel <-> f_spiral
		const mapAtoB = new Map(
			top.alignments.map((a) =>
				top.coneA.sinkNodeId === "c_autoaccel"
					? [a.nodeAId, a.nodeBId]
					: [a.nodeBId, a.nodeAId],
			),
		);
		assert.equal(mapAtoB.get("c_init"), "f_shock");
		assert.equal(mapAtoB.get("c_rad"), "f_margin");
		assert.equal(mapAtoB.get("c_visc"), "f_illig");
		assert.equal(mapAtoB.get("c_autoaccel"), "f_spiral");

		// High-Jaccard paraphrase cone must be rejected
		const paraphraseNodes: GraphNode[] = [
			makeNode("p_init", "Initiator Cleavage", "Thermal peroxide decomposition generates primary free radicals", "chat_other"),
			makeNode("p_rad", "Macroradical Growth", "Propagating radical chains accumulate in bulk monomer", "chat_other"),
			makeNode("p_visc", "Viscosity Cage", "High medium viscosity entangles long chains and hinders termination", "chat_other"),
			makeNode("p_autoaccel", "Trommsdorff Autoacceleration", "Runaway polymerization rate spike occurs as termination stalls", "chat_other"),
		];
		const paraphraseChains: GraphChain[] = [
			makeChain("arg_p1", ["p_init"], "p_rad", "chat_other"),
			makeChain("arg_p2", ["p_rad", "p_visc"], "p_autoaccel", "chat_other"),
		];
		const paraMatches = findStructuralIsomorphisms(
			[...chemNodes, ...paraphraseNodes],
			[...chemChains, ...paraphraseChains],
		);
		assert.equal(paraMatches.length, 0, "high lexical Jaccard paraphrase is filtered out");
	});

	it("surfaces all 4 built-in cross-disciplinary archetypes on single-topic learner graphs", () => {
		assert.equal(BUILTIN_MENTAL_MODELS.length, 4);

		// Single-topic graph containing a 3-premise bottleneck + competing lock-in + homeostatic shift
		const nodes: GraphNode[] = [
			makeNode("s_1", "Catalyst Site", "Active Pd(0) coordination site available"),
			makeNode("s_2", "Base Equivalence", "Stoichiometric alkoxide base deprotonates intermediate"),
			makeNode("s_3", "Inert Atmosphere", "Degassed solvent prevents phosphine oxidation"),
			makeNode("s_yield", "Cross-Coupling Turnover", "High-yield catalytic cycle completes turnover"),
			makeNode("s_heat", "Exothermic Heat Release", "Rapid turnover releases reaction enthalpy"),
			makeNode("s_cool", "Jacket Cooling Limit", "Reactor wall heat-transfer coefficient saturates"),
			makeNode("s_runaway", "Thermal Lock-in", "Adiabatic temperature excursion locks side-product phase"),
		];
		const chains: GraphChain[] = [
			makeChain("arg_s1", ["s_1", "s_2", "s_3"], "s_yield"),
			makeChain("arg_s2", ["s_yield"], "s_heat"),
			makeChain("arg_s3", ["s_heat", "s_cool"], "s_runaway"),
		];

		const matches = matchBuiltinMentalModels(nodes, chains, { minScore: 0.5 });
		assert.ok(matches.length >= 3);
		const matchedIds = new Set(matches.map((m) => m.archetype.id));
		assert.ok(matchedIds.has("conjunctive_bottleneck"), "matched Conjunctive Bottleneck");
		assert.ok(
			matchedIds.has("homeostatic_shift") || matchedIds.has("prior_likelihood_gate") || matchedIds.has("threshold_lock_in"),
			"matched multi-step archetypes",
		);
		for (const m of matches) {
			assert.ok(m.roleBindings.length >= 3);
			assert.ok(m.transferQuestion.length > 10);
		}
	});
});

// ─── 5. Leap #5 — Counterfactual Perturbation Engine ────────────────────────

describe("Leap #5: Counterfactual 'What-If' Graph Perturbation Engine", () => {
	it("propagates inverted -> destabilized & reconfigured waves with intactCoPremises and global fixpoint accuracy", () => {
		const nodes: GraphNode[] = [
			makeNode("n_temp", "Cryogenic Cooling", "Substrate is held at 77 K cryogenic temperature"),
			makeNode("n_diff", "Suppressed Surface Diffusion", "Adatom thermal hopping across terraces is frozen"),
			makeNode("n_flux", "Collimated Molecular Beam", "Incident vapor arrives at normal incidence angle"),
			makeNode("n_island", "Kinetic Nanocolumn Array", "Isolated vertical nanocolumns grow via shadowing"),
			makeNode("n_opt", "Anisotropic Birefringence", "Film exhibits strong form birefringence"),
			makeNode("n_also_hit", "Secondary Cryo Trap", "Residual water vapor condenses on cold shroud"),
			makeNode("n_both_broken", "Ultra-High Vacuum Purity", "Zero oxygen incorporation requires both suppressed diffusion and cryo trap"),
			makeNode("n_unrelated", "Quartz Crystal Microbalance", "Piezoelectric frequency shift tracks areal mass density"),
		];
		const chains: GraphChain[] = [
			// Single-premise: n_temp -> n_diff (wave 1: destabilized)
			makeChain("arg_1", ["n_temp"], "n_diff"),
			// Multi-premise with surviving co-premise n_flux: [n_diff, n_flux] => n_island (wave 2: reconfigured!)
			makeChain("arg_2", ["n_diff", "n_flux"], "n_island"),
			// Downstream single-premise: n_island -> n_opt (wave 3: destabilized)
			makeChain("arg_3", ["n_island"], "n_opt"),
			// Global fixpoint check: n_temp -> n_also_hit (wave 1: destabilized), and [n_diff, n_also_hit] => n_both_broken
			// BOTH premises of n_both_broken are perturbed, so n_both_broken MUST be "destabilized" (0 intact co-premises)!
			makeChain("arg_4", ["n_temp"], "n_also_hit"),
			makeChain("arg_5", ["n_diff", "n_also_hit"], "n_both_broken"),
		];

		const res = propagatePerturbation(
			"n_temp",
			"Substrate heated to 900 K annealing regime",
			nodes,
			chains,
		);

		assert.equal(res.invertedNode?.nodeId, "n_temp");
		assert.equal(res.nodeStates["n_temp"], "inverted");
		assert.equal(res.nodeStates["n_diff"], "destabilized");
		assert.equal(res.nodeStates["n_also_hit"], "destabilized");
		assert.equal(res.nodeStates["n_island"], "reconfigured");
		assert.equal(res.nodeStates["n_opt"], "destabilized");
		assert.equal(
			res.nodeStates["n_both_broken"],
			"destabilized",
			"when all co-premises are perturbed across branches, conclusion is destabilized rather than falsely reconfigured",
		);
		assert.equal(res.nodeStates["n_flux"], "unaffected");
		assert.equal(res.nodeStates["n_unrelated"], "unaffected");
		assert.equal(res.unaffectedCount, 2);

		const islandImpact = res.impacts.find((i) => i.nodeId === "n_island")!;
		assert.equal(islandImpact.wave, 2);
		assert.deepEqual(islandImpact.intactCoPremises, ["n_flux"]);
		assert.deepEqual(islandImpact.perturbedPremises, ["n_diff"]);

		assert.equal(res.inventionOpportunities.length, 1);
		assert.equal(res.inventionOpportunities[0]!.nodeId, "n_island");
		assert.deepEqual(res.inventionOpportunities[0]!.intactCoPremises, ["n_flux"]);
		assert.ok(res.suggestedPrompts.length >= 3);
	});
});

// ─── 6. Server Services & Next.js Route Handlers ────────────────────────────

describe("hypergraph-intel server services & API routes", () => {
	beforeEach(() => resetGraphFiles());

	it("handles GET/POST /api/graph/nodes/[id]/epistemic, /api/graph/isomorphism, and /api/graph/counterfactual cleanly offline and with injected strong-slot LLM", async () => {
		// Seed live graph store with two cross-domain sub-cones + multi-premise chain
		const seededNodes: GraphNode[] = [
			makeNode("e_a1", "Enzyme Substrate", "Substrate binds catalytic pocket", "chat_bio"),
			makeNode("e_a2", "Allosteric Inhibitor", "Inhibitor stabilizes tense conformation", "chat_bio"),
			makeNode("e_a3", "Conformational Lock", "Active site geometry closes", "chat_bio"),
			makeNode("e_a4", "Flux Attenuation", "Metabolic pathway flux drops sharply", "chat_bio"),

			makeNode("t_b1", "Packet Arrival Burst", "Ingress queue receives microburst", "src_net"),
			makeNode("t_b2", "ECN Congestion Mark", "Router marks explicit congestion bit", "src_net"),
			makeNode("t_b3", "CWND Halving Gate", "Sender halves congestion window", "src_net"),
			makeNode("t_b4", "Throughput Throttle", "Link transmission rate throttles down", "src_net"),
		];
		const seededChains: GraphChain[] = [
			makeChain("arg_ea1", ["e_a1", "e_a2"], "e_a3", "chat_bio"),
			makeChain("arg_ea2", ["e_a3"], "e_a4", "chat_bio"),

			makeChain("arg_tb1", ["t_b1", "t_b2"], "t_b3", "src_net"),
			makeChain("arg_tb2", ["t_b3"], "t_b4", "src_net"),
		];

		for (const n of seededNodes) graphStore.appendNode(n);
		for (const c of seededChains) graphStore.appendChain(c);

		// 1. Epistemic route: 404 on unknown node, GET default ("unverified" for src_net), POST dispute with conflictWith
		const missingRes = await getNodeEpistemicRoute(
			new Request("http://localhost/api/graph/nodes/n_ghost/epistemic", { method: "GET" }),
			{ params: Promise.resolve({ id: "n_ghost" }) },
		);
		assert.equal(missingRes.status, 404);

		const getEpRes = await getNodeEpistemicRoute(
			new Request("http://localhost/api/graph/nodes/t_b1/epistemic", { method: "GET" }),
			{ params: Promise.resolve({ id: "t_b1" }) },
		);
		assert.equal(getEpRes.status, 200);
		const getEpJson = (await getEpRes.json()) as { record: EpistemicRecord };
		assert.equal(getEpJson.record.status, "unverified");

		const badStatusRes = await postNodeEpistemicRoute(
			new Request("http://localhost/api/graph/nodes/t_b1/epistemic", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ status: "bogus" }),
			}),
			{ params: Promise.resolve({ id: "t_b1" }) },
		);
		assert.equal(badStatusRes.status, 400);

		const postEpRes = await postNodeEpistemicRoute(
			new Request("http://localhost/api/graph/nodes/t_b1/epistemic", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					status: "disputed",
					conflictWith: ["t_b2"],
					reason: "Competing queue discipline assumption",
				}),
			}),
			{ params: Promise.resolve({ id: "t_b1" }) },
		);
		assert.equal(postEpRes.status, 200);
		const postEpJson = (await postEpRes.json()) as {
			record: EpistemicRecord;
			epistemic: Record<string, EpistemicRecord>;
		};
		assert.equal(postEpJson.record.status, "disputed");
		assert.deepEqual(postEpJson.epistemic["t_b2"]!.conflictWith, ["t_b1"]);

		// 2. Use explicit graph-only mode for offline structural matching.
		const isoGetRes = await getIsomorphismRoute(
			new Request("http://localhost/api/graph/isomorphism?synthesize=false", { method: "GET" }),
		);
		assert.equal(isoGetRes.status, 200);
		const isoJson = (await isoGetRes.json()) as {
			ok: boolean;
			isomorphisms: unknown[];
			mentalModels: unknown[];
			synthesizedByModel: boolean;
			synthesis: string;
		};
		assert.equal(isoJson.ok, true);
		assert.equal(isoJson.isomorphisms.length, 1);
		assert.ok(isoJson.mentalModels.length >= 1);
		assert.equal(isoJson.synthesizedByModel, false);
		assert.ok(isoJson.synthesis.length > 10);

		const isoPostRes = await postIsomorphismRoute(
			new Request("http://localhost/api/graph/isomorphism", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ focusNodeId: "e_a4", synthesize: false }),
			}),
		);
		assert.equal(isoPostRes.status, 200);

		// 3. Counterfactual route with validation and explicit graph-only mode.
		const cfBadRes = await postCounterfactualRoute(
			new Request("http://localhost/api/graph/counterfactual", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ targetNodeId: "e_a1" }),
			}),
		);
		assert.equal(cfBadRes.status, 400);

		const cfPostRes = await postCounterfactualRoute(
			new Request("http://localhost/api/graph/counterfactual", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					targetNodeId: "e_a2",
					assumptionText: "Allosteric site permanently locked in relaxed R-state",
					synthesize: false,
				}),
			}),
		);
		assert.equal(cfPostRes.status, 200);
		const cfJson = (await cfPostRes.json()) as {
			ok: boolean;
			nodeStates: Record<string, string>;
			synthesizedByModel: boolean;
			narrative: string;
		};
		assert.equal(cfJson.ok, true);
		assert.equal(cfJson.nodeStates["e_a2"], "inverted");
		assert.equal(cfJson.nodeStates["e_a3"], "reconfigured");
		assert.equal(cfJson.nodeStates["e_a4"], "destabilized");
		assert.equal(cfJson.synthesizedByModel, false);
		assert.ok(cfJson.narrative.includes("Allosteric site"));

		const cfGetRes = await getCounterfactualRoute(
			new Request(
				"http://localhost/api/graph/counterfactual?nodeId=e_a2&assumption=Relaxed%20state&synthesize=false",
				{ method: "GET" },
			),
		);
		assert.equal(cfGetRes.status, 200);

		const failingService = createHypergraphIntelService({
			graphStore, settingsStore, llm: {
				synthesizeIsomorphism: async () => { throw Object.assign(new Error("429 rate limit"), { status: 429 }); },
				synthesizeCounterfactual: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1"); },
			},
		});
		const failedIso = await isomorphismResponse(new Request("http://localhost/api/graph/isomorphism"), failingService);
		assert.equal(failedIso.status, 429);
		assert.deepEqual(await failedIso.json(), { error: "429 rate limit" });
		const failedCf = await counterfactualResponse(new Request("http://localhost/api/graph/counterfactual?nodeId=e_a2&assumption=Relaxed%20state"), failingService);
		assert.equal(failedCf.status, 500);
		assert.deepEqual(await failedCf.json(), { error: "connect ECONNREFUSED 127.0.0.1" });

		// 4. Verify optional strong-slot LLM synthesis hook via createHypergraphIntelService
		const customService = createHypergraphIntelService({
			graphStore,
			settingsStore,
			llm: {
				synthesizeIsomorphism: async () => ({
					synthesis: "Both systems implement negative-feedback gating over saturating flux channels.",
				}),
				synthesizeCounterfactual: async () => ({
					narrative: "Removing allosteric inhibition unblocks catalytic turnover while substrate binding remains intact.",
					suggestedPrompts: ["What happens at saturating substrate concentration?"],
				}),
			},
		});
		const enrichedIso = await customService.analyzeIsomorphisms();
		assert.equal(enrichedIso.synthesizedByModel, true);
		assert.match(enrichedIso.synthesis, /negative-feedback gating/);

		const enrichedCf = await customService.analyzeCounterfactual({
			targetNodeId: "e_a2",
			assumptionText: "No allosteric inhibitor present",
		});
		assert.equal(enrichedCf.synthesizedByModel, true);
		assert.deepEqual(enrichedCf.suggestedPrompts, [
			"What happens at saturating substrate concentration?",
		]);
	});
});
