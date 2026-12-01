import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	chunkSource, cosine, searchRecall, tokenize,
	type Embedder, type RecallDocument, type RecallFeedback, type RecallIndex,
} from "../src/core/recall.ts";

function document(id: string, text: string, extra: Partial<RecallDocument> = {}): RecallDocument {
	return { id, kind: "proposition", title: id, text, ...extra };
}

function index(...documents: RecallDocument[]): RecallIndex {
	return { documents, chains: [] };
}

it("preserves the original cosine scores bit for bit for Recall and Inbox Organizer", () => {
	const vectors = [
		[[0.25, -0.4, 0.02], [-0.2, 0.32, 0.03]],
		[[1, 0], [0, 1]],
		[[0, 0], [0.1, 0.8]],
		[[0], [1e200]],
		[[1e-100], [1e-100]],
		[Array.from({ length: 1024 }, (_, i) => Math.sin(i)), Array.from({ length: 1024 }, (_, i) => Math.cos(i))],
	] as const;
	for (const [a, b] of vectors) {
		const dot = a.reduce<number>((sum, value, i) => sum + value * b[i]!, 0);
		const magnitude = Math.sqrt(a.reduce<number>((sum, value) => sum + value * value, 0)
			* b.reduce<number>((sum, value) => sum + value * value, 0));
		const aa = a.reduce<number>((sum, value) => sum + value ** 2, 0);
		const bb = b.reduce<number>((sum, value) => sum + value ** 2, 0);
		assert.equal(cosine(a, b), magnitude === 0 ? 0 : dot / magnitude);
		assert.equal(cosine(a, b, "component"), aa && bb ? dot / Math.sqrt(aa * bb) : 0);
	}
});

describe("recall tokenization", () => {
	it("handles mixed CJK, Latin, abbreviations, numbers and quantities", () => {
		assert.deepEqual(tokenize("交联收缩 Tg CROSSLINKED 80 °C 12MPa 42"),
			["交联", "联收", "收缩", "tg", "crosslink", "80°c", "12mpa", "42"]);
	});

	it("stems common Latin suffixes without changing short scientific terms", () => {
		assert.deepEqual(tokenize("crosslinks crosslinking crosslinked boxes running jumped Tg gas stress"),
			["crosslink", "crosslink", "crosslink", "box", "run", "jump", "tg", "gas", "stress"]);
	});

	it("keeps scientific quantities and normalizes fullwidth input", () => {
		assert.deepEqual(tokenize("３.５ g/cm³ 0.5 μm -20℃ 1e-3 mol/L 25%"),
			["3.5g/cm3", "0.5μm", "-20°c", "1e-3mol/l", "25%"]);
	});

	it("retains quantities immediately adjacent to Chinese text", () => {
		assert.deepEqual(tokenize("80℃固化，12MPa拉伸"), ["80°c", "固化", "12mpa", "拉伸"]);
	});

	it("uses Unicode characters for CJK bigrams and retains single characters", () => {
		assert.deepEqual(tokenize("𠀀交联 中 日本語 한글"), ["𠀀交", "交联", "中", "日本", "本語", "한글"]);
		assert.deepEqual(tokenize(" /,。！？ \n"), []);
	});
});

describe("recall BM25 and result contract", () => {
	it("matches the BM25 formula with document length normalization and term frequency", () => {
		const corpus = index(document("a", "resin resin", { title: "" }), document("b", "resin filler", { title: "" }));
		const results = searchRecall(corpus, "resin");
		const idf = Math.log(1 + 0.5 / 2.5);
		assert.equal(results[0]!.id, "a");
		assert.ok(Math.abs(results[0]!.score - idf * 2 * 2.2 / 3.2) < 1e-12);
		assert.ok(Math.abs(results[1]!.score - idf) < 1e-12);
		assert.deepEqual(results[0]!.reasons, [{ code: "match", detail: "Matched: resin" }]);
	});

	it("rewards rarer terms and avoids counting repeated query words twice", () => {
		const corpus = index(document("a", "resin filler"), document("b", "resin water"), document("c", "resin water"));
		const results = searchRecall(corpus, "resin filler");
		assert.equal(results[0]!.id, "a");
		assert.deepEqual(searchRecall(corpus, "resin resin"), searchRecall(corpus, "resin"));
	});

	it("prefers a concise document over a long document containing the same hit", () => {
		const results = searchRecall(index(document("long", `resin ${"filler ".repeat(300)}`), document("short", "resin")), "resin");
		assert.equal(results[0]!.id, "short");
	});

	it("returns query-centered snippets, locations and merged unique results", () => {
		const location = { filePath: "G:/notes/resin.md", page: 3, heading: "Cure / Tg" };
		const corpus = index(document("source", `${"背景".repeat(300)} 交联导致收缩。${"后文".repeat(300)}`, {
			kind: "source", title: "环氧树脂", location,
		}));
		const [result] = searchRecall(corpus, "交联 收缩");
		assert.equal(result!.kind, "source");
		assert.deepEqual(result!.location, location);
		assert.match(result!.snippet, /交联导致收缩/);
		assert.ok(result!.snippet.length <= 242);
		assert.ok(result!.snippet.startsWith("…"));
		assert.match(result!.reasons[0]!.detail, /交联.*收缩/);
		assert.equal("text" in result!, false);
	});

	it("returns no irrelevant documents, supports empty indexes and applies the default limit", () => {
		assert.deepEqual(searchRecall(index(), "resin"), []);
		assert.deepEqual(searchRecall(index(document("a", "resin")), "invisible"), []);
		assert.deepEqual(searchRecall(index(document("a", "resin")), "  "), []);
		const corpus = index(...Array.from({ length: 8 }, (_, i) => document(`p${i}`, "resin")));
		assert.equal(searchRecall(corpus, "resin").length, 6);
		assert.equal(searchRecall(corpus, "resin", 2).length, 2);
		assert.equal(searchRecall(corpus, "resin", 0).length, 0);
		assert.deepEqual(searchRecall(corpus, "resin").map((result) => result.id), ["p0", "p1", "p2", "p3", "p4", "p5"]);
	});
});

describe("recall graph and co-occurrence", () => {
	it("expands exactly one hop in both directions with readable chain reasons", () => {
		const corpus = index(...["p0", "p1", "hit", "p3", "p4"].map((id) => document(id, id === "hit" ? "gelpoint" : "other")));
		corpus.chains = [
			{ id: "c0", premises: ["p0"], conclusion: "p1" },
			{ id: "c1", premises: ["p1"], conclusion: "hit" },
			{ id: "c2", premises: ["hit"], conclusion: "p3" },
			{ id: "c3", premises: ["p3"], conclusion: "p4" },
		];
		const results = searchRecall(corpus, "gelpoint");
		assert.deepEqual(results.map((result) => result.id), ["hit", "p1", "p3"]);
		assert.equal(results[1]!.score, results[0]!.score * 0.45);
		assert.equal(results[2]!.score, results[0]!.score * 0.35);
		assert.match(results[1]!.reasons[0]!.detail, /hit.*c1/);
		assert.equal(results[1]!.reasons[0]!.code, "prerequisite");
		assert.equal(results[2]!.reasons[0]!.code, "consequence");
	});

	it("expands all joint premises and merges overlapping chain routes", () => {
		const corpus = index(document("p1", "base"), document("p2", "base"), document("hit", "gelpoint"));
		corpus.chains = [
			{ id: "joint", premises: ["p1", "p2"], conclusion: "hit" },
			{ id: "duplicate", premises: ["p1"], conclusion: "hit" },
		];
		const results = searchRecall(corpus, "gelpoint");
		assert.deepEqual(results.map((result) => result.id), ["hit", "p1", "p2"]);
		assert.equal(results[1]!.reasons.length, 1);
		assert.equal(results[1]!.score, results[2]!.score);
	});

	it("boosts same-group content without leaking into other groups or another chain hop", () => {
		const corpus = index(
			document("hit", "gelpoint", { kind: "teaching", groupId: "chat-1" }),
			document("neighbor", "viscosity", { groupId: "chat-1" }),
			document("other-group", "unrelated", { groupId: "chat-2" }),
			document("unassigned", "unrelated"), document("next", "modulus"),
		);
		corpus.chains = [{ id: "not-a-seed", premises: ["neighbor"], conclusion: "next" }];
		const results = searchRecall(corpus, "gelpoint");
		assert.deepEqual(results.map((result) => result.id), ["hit", "neighbor"]);
		assert.equal(results[1]!.score, results[0]!.score * 0.15);
		assert.equal(results[1]!.reasons[0]!.code, "cooccur");
		assert.match(results[1]!.reasons[0]!.detail, /hit.*chat-1/);
	});

	it("merges lexical, structural and co-occurrence evidence on a single result", () => {
		const corpus = index(document("a", "resin", { groupId: "source-1" }), document("b", "resin", { groupId: "source-1" }));
		corpus.chains = [{ id: "c", premises: ["a"], conclusion: "b" }];
		const results = searchRecall(corpus, "resin");
		assert.equal(results.length, 2);
		assert.deepEqual(results.find((result) => result.id === "a")!.reasons.map((reason) => reason.code),
			["match", "prerequisite", "cooccur"]);
		assert.deepEqual(results.find((result) => result.id === "b")!.reasons.map((reason) => reason.code),
			["match", "consequence", "cooccur"]);
	});
});

describe("recall feedback", () => {
	it("excludes dismissed content and reduces the score of similar content", () => {
		const corpus = index(document("dismissed", "resin crosslink", { title: "" }),
			document("similar", "resin crosslink", { title: "" }), document("different", "resin viscosity", { title: "" }));
		const feedback: RecallFeedback[] = [{ id: "dismissed", at: "2026-11-10T12:00:00Z", tokens: tokenize("resin crosslink") }];
		const before = searchRecall(corpus, "resin");
		const after = searchRecall(corpus, "resin", 6, feedback);
		assert.deepEqual(after.map((result) => result.id), ["different", "similar"]);
		assert.ok(Math.abs(after[1]!.score - before.find((result) => result.id === "similar")!.score * 0.2) < 1e-12);
		assert.ok(after[0]!.score > after[1]!.score);
	});

	it("does not use dismissed anchors to revive their group or graph neighbors", () => {
		const corpus = index(document("dismissed", "resin", { groupId: "s" }), document("neighbor", "other", { groupId: "s" }));
		corpus.chains = [{ id: "c", premises: ["neighbor"], conclusion: "dismissed" }];
		assert.deepEqual(searchRecall(corpus, "resin", 6, [{ id: "dismissed", at: "2026-11-10", tokens: ["resin"] }]), []);
	});

	it("does not compound duplicated feedback or mutate any input", () => {
		const corpus = index(document("a", "resin", { groupId: "s" }), document("b", "resin", { groupId: "s" }));
		const rejected = { id: "old", at: "2026-11-10", tokens: ["resin"] };
		const original = JSON.stringify(corpus);
		assert.deepEqual(searchRecall(corpus, "resin", 6, [rejected]), searchRecall(corpus, "resin", 6, [rejected, rejected]));
		assert.equal(JSON.stringify(corpus), original);
		assert.deepEqual(rejected.tokens, ["resin"]);
	});
});

describe("recall source proposition bridges", () => {
	it("keeps same-source co-occurrence and bridges to a different source via a named proposition", () => {
		const corpus = index(
			document("anchor", "gelpoint crosslink network", { kind: "source", groupId: "a" }),
			document("nearby", "crosslink network", { kind: "source", groupId: "a" }),
			document("other", "crosslink network stiffness", { kind: "source", groupId: "b" }),
			document("p", "crosslink network", { title: "Crosslink network" }),
		);
		const results = searchRecall(corpus, "gelpoint");
		const nearby = results.find((result) => result.id === "nearby")!;
		const other = results.find((result) => result.id === "other")!;
		assert.deepEqual(nearby.reasons.map((reason) => reason.code), ["cooccur"]);
		assert.deepEqual(other.reasons.map((reason) => reason.code), ["bridge"]);
		assert.match(other.reasons[0]!.detail, /Via proposition “Crosslink network” from “anchor”/);
		assert.equal(other.score, results.find((result) => result.id === "anchor")!.score * 0.2);
	});

	it("uses original hits only and never repeats source -> proposition -> source", () => {
		const corpus = index(
			document("anchor", "gelpoint crosslink network", { kind: "source" }),
			document("middle", "crosslink network viscosity entanglement", { kind: "source" }),
			document("distant", "viscosity entanglement elasticity", { kind: "source" }),
			document("p1", "crosslink network", { title: "Crosslink network" }),
			document("p2", "viscosity entanglement", { title: "Viscosity entanglement" }),
		);
		const results = searchRecall(corpus, "gelpoint");
		assert.deepEqual(results.map((result) => result.id), ["anchor", "middle"]);
	});

	it("uses existing pairwise vectors even when neither document shares proposition words", () => {
		const corpus = index(document("anchor", "gelpoint", { kind: "source" }),
			document("target", "volume contraction", { kind: "source" }), document("p", "网络密度", { title: "网络密度" }));
		const results = searchRecall(corpus, "gelpoint", 6, [], {
			queryVector: [1, 0, 0], documentVectors: { anchor: [0.6, 0.8, 0], p: [0, 1, 0], target: [0, 0.8, 0.6] },
		});
		const target = results.find((result) => result.id === "target")!;
		assert.equal(target.reasons[0]!.code, "bridge");
		assert.match(target.reasons[0]!.detail, /网络密度/);
		assert.ok(Math.abs(target.score - results[0]!.score * 0.2 * 0.8 * 0.8) < 1e-12);
	});

	it("limits fan-out and excludes rejected source anchors, targets and propositions", () => {
		const corpus = index(document("anchor", "gelpoint crosslink", { kind: "source" }),
			document("p", "crosslink", { title: "Crosslink" }),
			...Array.from({ length: 8 }, (_, i) => document(`t${i}`, "crosslink", { kind: "source" })));
		const results = searchRecall(corpus, "gelpoint", 20);
		assert.equal(results.filter((result) => result.reasons.some((reason) => reason.code === "bridge")).length, 3);
		for (const id of ["anchor", "p"]) {
			const excluded = searchRecall(corpus, "gelpoint", 20, [{ id, at: "2026-11-10", tokens: [] }]);
			assert.equal(excluded.filter((result) => result.reasons.some((reason) => reason.code === "bridge")).length, 0);
		}
		const excluded = searchRecall(corpus, "gelpoint", 20, [{ id: "t0", at: "2026-11-10", tokens: [] }]);
		assert.equal(excluded.some((result) => result.id === "t0"), false);
	});

	it("recognizes the same source path without groupId", () => {
		const corpus = index(
			document("anchor", "gelpoint crosslink", { kind: "source", location: { filePath: "G:/notes/a.md" } }),
			document("same", "crosslink", { kind: "source", location: { filePath: "G:/notes/a.md" } }),
			document("different", "crosslink", { kind: "source", location: { filePath: "G:/notes/b.md" } }),
			document("p", "crosslink", { title: "Crosslink" }),
		);
		assert.deepEqual(searchRecall(corpus, "gelpoint").map((result) => result.id), ["anchor", "different"]);
	});
});

describe("recall semantic fourth route", () => {
	it("uses a fake embedder to recall content without a lexical match", async () => {
		const fake: Embedder = { async embed() { return [[1, 0], [3, 0], [0, 2]]; } };
		const vectors = await fake.embed(["交联 收缩", "network contraction", "unrelated"]);
		const corpus = index(document("a", "network contraction"), document("b", "unrelated"));
		assert.deepEqual(searchRecall(corpus, "交联 收缩"), []);
		const results = searchRecall(corpus, "交联 收缩", 6, [], {
			queryVector: vectors[0]!, documentVectors: { a: vectors[1]!, b: vectors[2]! },
		});
		assert.deepEqual(results.map((result) => result.id), ["a"]);
		assert.equal(results[0]!.score, 0.5);
		assert.deepEqual(results[0]!.reasons, [{ code: "semantic", detail: "Semantic similarity: 1.000" }]);
	});

	it("adds weighted cosine to BM25 and ignores absent, zero or negative vectors", () => {
		const corpus = index(document("a", "resin"), document("b", "other"), document("c", "other"), document("d", "other"));
		const lexical = searchRecall(corpus, "resin")[0]!.score;
		const results = searchRecall(corpus, "resin", 6, [], {
			queryVector: [1, 0], documentVectors: { a: [0.6, 0.8], b: [0, 0], c: [-1, 0] },
		});
		assert.deepEqual(results.map((result) => result.id), ["a"]);
		assert.ok(Math.abs(results[0]!.score - lexical - 0.3) < 1e-12);
		assert.deepEqual(results[0]!.reasons.map((reason) => reason.code), ["match", "semantic"]);
	});

	it("expands semantic proposition hits by one hop and still respects feedback", () => {
		const corpus = index(document("a", "network"), document("b", "density"));
		corpus.chains = [{ id: "c", premises: ["b"], conclusion: "a" }];
		const vectors = { queryVector: [1, 0], documentVectors: { a: [1, 0], b: [0, 1] } };
		assert.deepEqual(searchRecall(corpus, "交联", 6, [], vectors).map((result) => result.id), ["a", "b"]);
		assert.deepEqual(searchRecall(corpus, "交联", 6, [{ id: "a", at: "2026-11-10", tokens: [] }], vectors), []);
	});
});

describe("recall local query expansion", () => {
	it("recalls additional content using shared high-IDF terms with a low-weight reason", () => {
		const corpus = index(
			document("a", "resin polymer", { kind: "teaching" }),
			document("b", "resin polymer", { kind: "teaching" }),
			document("target", "polymer stiffness", { kind: "teaching" }),
			...Array.from({ length: 5 }, (_, i) => document(`f${i}`, "unrelated", { kind: "teaching" })),
		);
		const result = searchRecall(corpus, "resin").find((entry) => entry.id === "target")!;
		assert.deepEqual(result.reasons, [{ code: "expanded", detail: "Expanded with: polymer" }]);
		const direct = searchRecall(corpus, "polymer").find((entry) => entry.id === "target")!;
		assert.ok(Math.abs(result.score - direct.score * 0.2) < 1e-12);
		assert.equal(searchRecall(corpus, "resin", 6, [{ id: "target", at: "2026-11-10", tokens: [] }])
			.some((entry) => entry.id === "target"), false);
	});

	it("selects at most six terms by IDF, excluding query terms", () => {
		const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
		const corpus = index(
			document("a", `resin ${words.join(" ")}`, { kind: "teaching" }),
			document("b", `resin ${words.join(" ")}`, { kind: "teaching" }),
			...words.map((word) => document(word, word, { kind: "teaching" })),
		);
		const results = searchRecall(corpus, "resin", 20);
		const reason = results.find((entry) => entry.id === "a")!.reasons.find((entry) => entry.code === "expanded")!;
		assert.equal(reason.detail, "Expanded with: alpha, beta, delta, epsilon, eta, gamma");
		assert.equal(results.some((entry) => entry.id === "theta" || entry.id === "zeta"), false);
		assert.equal(reason.detail.includes("resin"), false);
	});

	it("uses only the first five results rather than every initial hit", () => {
		const corpus = index(...["a", "b", "c", "d", "e", "f"].map((id) => document(id,
			`resin ${id === "e" || id === "f" ? "polymer" : `unique${id}`}`, { kind: "teaching" })),
			document("target", "polymer", { kind: "teaching" }));
		const results = searchRecall(corpus, "resin", 20);
		assert.equal(results.length, 6);
		assert.equal(results.some((entry) => entry.id === "target"), false);
		assert.equal(results.some((entry) => entry.reasons.some((reason) => reason.code === "expanded")), false);
	});

	it("does exactly one lexical second pass without graph, co-occurrence or further expansion", () => {
		const corpus = index(
			document("a", "resin alpha", { kind: "teaching" }), document("b", "resin alpha", { kind: "teaching" }),
			document("middle", "alpha beta", { groupId: "later" }), document("distant", "beta gamma", { groupId: "later" }),
			document("more", "gamma", { kind: "teaching" }),
			...Array.from({ length: 3 }, (_, i) => document(`f${i}`, "unrelated", { kind: "teaching" })),
		);
		corpus.chains = [{ id: "no-second-hop", premises: ["middle"], conclusion: "distant" }];
		assert.deepEqual(searchRecall(corpus, "resin").map((entry) => entry.id), ["a", "b", "middle"]);
	});

	it("ignores ubiquitous terms and terms shared only through repeated words in one result", () => {
		const corpus = index(document("a", "resin common unique unique unique", { kind: "teaching" }),
			document("b", "resin common", { kind: "teaching" }),
			document("c", "common unique", { kind: "teaching" }), document("d", "common", { kind: "teaching" }));
		const results = searchRecall(corpus, "resin");
		assert.equal(results.length, 2);
		assert.equal(results.some((entry) => entry.reasons.some((reason) => reason.code === "expanded")), false);
	});

	it("expands CJK bigrams but does not expand quantities or lone CJK characters", () => {
		const corpus = index(
			document("a", "凝胶 交联 中 80℃", { kind: "teaching" }),
			document("b", "凝胶 交联 中 80℃", { kind: "teaching" }),
			document("target", "交联 收缩", { kind: "teaching" }),
			document("quantity", "中 80℃", { kind: "teaching" }),
			...Array.from({ length: 5 }, (_, i) => document(`f${i}`, "无关内容", { kind: "teaching" })),
		);
		const results = searchRecall(corpus, "凝胶");
		const target = results.find((entry) => entry.id === "target")!;
		assert.deepEqual(target.reasons, [{ code: "expanded", detail: "Expanded with: 交联" }]);
		assert.equal(results.some((entry) => entry.id === "quantity"), false);
	});
});

describe("recall source chunks", () => {
	it("keeps Markdown heading paths and resets them at siblings", () => {
		const chunks = chunkSource("# Resin\nOverview\n## Cure\nCrosslinks\n### Tg\nGlass transition\n## Mixing\nRatio");
		assert.deepEqual(chunks.map((chunk) => chunk.heading), ["Resin", "Resin / Cure", "Resin / Cure / Tg", "Resin / Mixing"]);
		assert.match(chunks[2]!.text, /Glass transition/);
	});

	it("understands the project's PDF page markers and never crosses page boundaries", () => {
		const chunks = chunkSource("--- Page 3 ---\n# Cure\n交联\n--- Page 4 ---\n收缩");
		assert.deepEqual(chunks, [
			{ text: "# Cure\n交联", heading: "Cure", page: 3 },
			{ text: "收缩", heading: "Cure", page: 4 },
		]);
		assert.deepEqual(chunkSource("first\fsecond").map((chunk) => chunk.page), [1, 2]);
	});

	it("splits long plain text without losing characters or breaking Unicode characters", () => {
		const text = "交联𠀀😀".repeat(530);
		const chunks = chunkSource(text);
		assert.equal(chunks.map((chunk) => chunk.text).join(""), text);
		assert.ok(chunks.every((chunk) => Array.from(chunk.text).length <= 800));
		assert.ok(chunks.every((chunk) => !/[\uD800-\uDBFF]$/.test(chunk.text)));
		assert.equal(chunks.length, 3);
	});

	it("prefers sentence or whitespace boundaries and ignores headings inside code fences", () => {
		const chunks = chunkSource("# Real\n```md\n# Example\n--- Page 9 ---\n```\nbody\n## Next\ntext");
		assert.equal(chunks.length, 2);
		assert.equal(chunks[0]!.heading, "Real");
		assert.equal(chunks[0]!.page, undefined);
		assert.match(chunks[0]!.text, /# Example/);
		assert.ok(chunkSource("One sentence. Another sentence. Last sentence.", 28)[0]!.text.endsWith("."));
		assert.deepEqual(chunkSource(" \n \r\n"), []);
	});
});
