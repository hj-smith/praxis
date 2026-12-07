import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import {
	buildSourceSignatures,
	CANDIDATE_PAGE_SIZE,
	candidateSource,
	createPropositionCandidateSearch,
	propositionCandidateBatch,
	type CandidateProposition,
} from "../src/core/proposition-candidates.ts";

function node(id: string, name: string, statement: string, aliases: string[] = []): GraphNode {
	return { id, name, statement, aliases, createdAt: "2026-01-01T00:00:00Z", provenance: [{ chatId: "source", messageId: "" }] };
}
function proposition(id: string, statement: string, name = ""): CandidateProposition {
	return { id, name, statement, aliases: [] };
}

describe("proposition candidate retrieval", () => {
	it("ranks word overlap regardless of phrase order, with no glob or regex syntax", () => {
		const search = createPropositionCandidateSearch([
			node("specific", "Metric", "Distances obey the triangle inequality."),
			node("generic", "Triangle", "A triangle has three corners."),
		]);
		assert.deepEqual(search(proposition("p", "inequality * triangle [metric]")).map((hit) => hit.node.id), ["specific", "generic"]);
	});

	it("matches full words rather than noisy substrings", () => {
		const search = createPropositionCandidateSearch([
			node("yes", "Form", "A form consumes vectors."),
			node("no", "Information", "Transformation preserves information."),
		]);
		assert.deepEqual(search(proposition("p", "form")).map((hit) => hit.node.id), ["yes"]);
	});

	it("normalizes Unicode and case while retaining non-Latin words", () => {
		const search = createPropositionCandidateSearch([node("n", "ＡＬＰＨＡ", "Σχήμα αβγ")]);
		assert.equal(search(proposition("p", "alpha ΑΒΓ"))[0]!.node.id, "n");
	});

	it("shows a relevant alias with the complete canonical statement", () => {
		const nodes = [node("n", "Legacy label", "The original assertion remains canonical.", ["An amber canoe travels upstream."])];
		const proposed = [proposition("p", "An amber canoe travels upstream.")];
		const out = propositionCandidateBatch(createPropositionCandidateSearch(nodes), proposed, [{ id: "p" }]);
		assert.equal(out.candidates[0]!.statement, nodes[0]!.statement);
		assert.deepEqual(out.candidates[0]!.matchedAliases, nodes[0]!.aliases);
		assert.deepEqual(out.candidates[0]!.sessions, ["source"]);
	});

	it("hints add vocabulary without replacing the proposition", () => {
		const search = createPropositionCandidateSearch([
			node("base", "Amber", "Canoe"), node("hint", "Violet", "Kayak"),
		]);
		assert.deepEqual(new Set(search(proposition("p", "amber"), ["violet"]).map((hit) => hit.node.id)), new Set(["base", "hint"]));
	});

	it("searches the finding's aliases automatically", () => {
		const proposed = { ...proposition("p", "Other words"), aliases: ["amber canoe"] };
		const hits = createPropositionCandidateSearch([node("n", "Amber", "Canoe")])(proposed);
		assert.equal(hits[0]!.node.id, "n");
	});

	it("deduplicates candidate bodies within a batch while preserving per-finding references", () => {
		const nodes = [node("n", "Legacy", "Original wording.", ["Amber canoe", "Violet kayak"])];
		const out = propositionCandidateBatch(createPropositionCandidateSearch(nodes), [proposition("p1", "amber canoe"), proposition("p2", "violet kayak")], [{ id: "p1" }, { id: "p2" }]);
		assert.deepEqual(out.matches.map((match) => match.candidateIds), [["n"], ["n"]]);
		assert.equal(out.candidates.length, 1);
		assert.deepEqual(out.candidates[0]!.matchedAliases, ["Amber canoe", "Violet kayak"]);
	});

	it("returns eight initially and exposes deterministic, non-overlapping additional pages", () => {
		const nodes = Array.from({ length: 18 }, (_, i) => node(`n${String(i).padStart(2, "0")}`, "Amber", "Canoe"));
		const search = createPropositionCandidateSearch(nodes);
		const proposed = [proposition("p", "amber")];
		const first = propositionCandidateBatch(search, proposed, [{ id: "p" }]);
		assert.equal(CANDIDATE_PAGE_SIZE, 8);
		assert.deepEqual(first.matches[0], { propositionId: "p", candidateIds: ["n00", "n01", "n02", "n03", "n04", "n05", "n06", "n07"], offset: 0, totalCandidates: 18, hasMore: true, nextOffset: 8 });
		const second = propositionCandidateBatch(search, proposed, [{ id: "p", offset: first.matches[0]!.nextOffset! }]);
		assert.deepEqual(second.matches[0]!.candidateIds, ["n08", "n09", "n10", "n11", "n12", "n13", "n14", "n15"]);
		const third = propositionCandidateBatch(search, proposed, [{ id: "p", offset: second.matches[0]!.nextOffset! }]);
		assert.deepEqual(third.matches[0]!.candidateIds, ["n16", "n17"]);
		assert.equal(third.matches[0]!.hasMore, false);
		assert.equal(third.matches[0]!.nextOffset, null);
	});

	it("matches overlapping Chinese terms and gives the same source a 40 percent bonus", () => {
		const same = node("z", "隧穿", "低温下需考虑量子隧穿修正。");
		const other = { ...same, id: "a", provenance: [{ chatId: "other", messageId: "" }] };
		const hits = createPropositionCandidateSearch([other, same], "source")(proposition("p", "低温反应速率的隧穿修正"));
		assert.deepEqual(hits.map(({ node }) => node.id), ["z", "a"]);
		assert.equal(hits[0]!.score, hits[1]!.score * 1.4);
	});

	it("retains same-source and cross-subject equivalences while filtering low-similarity cross-source noise", () => {
		const proposed = proposition("p", "央行调控流动性的机制。", "央行流动性");
		const incoming = [
			proposed,
			proposition("p2", "商业银行发放贷款时同步创造活期存款并扩大资产负债表。", "存款创造"),
			proposition("p3", "固定票息债券的现值等于各期现金流按贴现率折现之和。", "债券定价"),
		];
		const same = node("same", "央行流动性", "央行能调控银行间流动性。");
		const fromSource = (chatId: string, id: string, name: string, statement: string): GraphNode => ({
			...node(id, name, statement),
			provenance: [{ chatId, messageId: "" }],
		});
		const analogy = fromSource("history", "analogy", "漕运运河调控机制", "朝廷修筑运河并设立常平仓以调控粮食流动性。");
		const historyContext = [
			fromSource("history", "h1", "均田制与授田原则", "唐代按丁男分配口分田与永业田以维持自耕农税基。"),
			fromSource("history", "h2", "租庸调制", "丁男按户籍缴纳谷物绢帛并服徭役或输庸代役。"),
			fromSource("history", "h3", "两税法改革", "安史之乱后改为按资产和田亩分夏秋两季征收税赋。"),
			fromSource("history", "h4", "府兵制瓦解", "土地兼并破坏兵农合一基础，促成募兵制与藩镇兴起。"),
		];
		const equivalent = fromSource("geography", "equivalent", "流动性", proposed.statement);
		const geoContext = [
			fromSource("geography", "geo1", "季风气候成因", "海陆热力性质差异与气压带风带季节移动共同驱动东亚季风。"),
			fromSource("geography", "geo2", "喀斯特地貌", "可溶性石灰岩受地下水溶蚀与淀积形成溶洞和峰林。"),
			fromSource("geography", "geo3", "板块俯冲带", "大洋板块俯冲至大陆板块下方诱发海沟与火山弧。"),
			fromSource("geography", "geo4", "洋流热盐环流", "海水温度与盐度梯度驱动深层温盐环流调节全球气候。"),
			fromSource("geography", "geo5", "冲积扇沉积", "河流出山口流速骤降搬运能力减弱形成扇状碎屑堆积。"),
			fromSource("geography", "geo6", "断层地垒地堑", "地壳张裂或挤压沿断裂面错动塑造块状山地与裂谷盆地。"),
		];
		const sources = new Map([
			["source", candidateSource("第 8 步复习")],
			["history", candidateSource("唐代财政与赋税制度演进")],
			["geography", candidateSource("自然地理地貌与气候")],
		]);
		const corpus = [analogy, equivalent, same, ...historyContext, ...geoContext];
		const { topics } = buildSourceSignatures(corpus, sources, "source", incoming);
		assert.ok(topics.get("history")?.some((term) => ["均田制", "两税法", "唐代", "租庸调制"].includes(term)));
		assert.ok(topics.get("source")?.some((term) => ["央行", "流动性", "现金流", "银行"].includes(term)));
		const hits = createPropositionCandidateSearch(corpus, "source", sources, incoming)(proposed);
		assert.deepEqual(hits.map(({ node }) => node.id), ["same", "equivalent"]);
	});

	it("works generically across arbitrary domains such as guitar theory without hardcoded dictionaries", () => {
		const fromGuitar = (id: string, name: string, statement: string): GraphNode => ({
			...node(id, name, statement),
			provenance: [{ chatId: "guitar1", messageId: "" }],
		});
		const fromCooking = (id: string, name: string, statement: string): GraphNode => ({
			...node(id, name, statement),
			provenance: [{ chatId: "cooking", messageId: "" }],
		});
		const graph = [
			fromGuitar("g1", "大三和弦构成", "大三和弦由根音、大三度和纯五度三个音程叠置构成，指板上可跨弦移动把位。"),
			fromGuitar("g2", "五度圈调号规律", "沿五度圈顺时针每升高纯五度增加一个升号，用于快速推导大调音阶与和弦级数。"),
			fromGuitar("g3", "属七和弦解决", "属七和弦包含三全音张力，导音上行半音解决到主音，七音下行解决到三音。"),
			fromCooking("c1", "焦糖化反应", "蔗糖加热超过熔点后发生脱水裂解，产生坚果风味与琥珀色泽，注意火候和张力控制。"),
			fromCooking("c2", "美拉德反应", "还原糖与氨基酸在高温干热下褐变，生成烘烤香气化合物。"),
			fromCooking("c3", "乳化体系稳定", "蛋黄卵磷脂分子包裹油滴使油水混合酱汁维持稳定乳化状态。"),
		];
		const incoming = [
			proposition("q1", "吉他伴奏中的属七和弦凭借三全音张力向主和弦解决。", "属七解决"),
			proposition("q2", "利用五度圈可迅速判断任意大调音阶的升号数量与顺阶和弦。", "五度圈顺阶和弦"),
		];
		const search = createPropositionCandidateSearch(graph, "guitar2", new Map([
			["guitar1", candidateSource("吉他指板与和声基础")],
			["guitar2", candidateSource("流行吉他编配进阶")],
			["cooking", candidateSource("厨房风味化学")],
		]), incoming);
		const hits = search(incoming[0]!);
		assert.equal(hits[0]?.node.id, "g3");
		assert.ok(!hits.some(({ node }) => node.id === "c1"), "unrelated cooking source sharing one word ('张力') should not leak in");
	});

	it("repeating a request never silently suppresses previously shown candidates", () => {
		const search = createPropositionCandidateSearch([node("n", "Amber", "Canoe")]);
		const proposed = [proposition("p", "amber")];
		assert.deepEqual(propositionCandidateBatch(search, proposed, [{ id: "p" }]), propositionCandidateBatch(search, proposed, [{ id: "p" }]));
	});

	it("distinguishes no lexical matches from an exhausted page", () => {
		const search = createPropositionCandidateSearch([node("n", "Amber", "Canoe")]);
		const proposed = [proposition("p", "violet")];
		assert.equal(propositionCandidateBatch(search, proposed, [{ id: "p" }]).matches[0]!.totalCandidates, 0);
		const beyond = propositionCandidateBatch(search, proposed, [{ id: "p", hints: ["amber"], offset: 10 }]);
		assert.equal(beyond.matches[0]!.totalCandidates, 1);
		assert.equal(beyond.matches[0]!.hasMore, false);
		assert.deepEqual(beyond.candidates, []);
	});

	it("handles an empty graph and function-word-only queries honestly", () => {
		assert.deepEqual(createPropositionCandidateSearch([])(proposition("p", "amber")), []);
		assert.deepEqual(createPropositionCandidateSearch([node("n", "Amber", "Canoe")])(proposition("p", "the and of")), []);
	});

	it("conflicting duplicate ids in FINDINGS search the FIRST occurrence, as the merger does", () => {
		const search = createPropositionCandidateSearch([
			node("canoe", "Amber", "Canoe"), node("kayak", "Violet", "Kayak"),
		]);
		const proposed = [proposition("p1", "Amber canoe"), proposition("p1", "Violet kayak")];
		const out = propositionCandidateBatch(search, proposed, [{ id: "p1" }]);
		assert.deepEqual(out.matches[0]!.candidateIds, ["canoe"]);
		assert.deepEqual(out.candidates.map((candidate) => candidate.id), ["canoe"]);
	});

	it("rejects unknown ids, repeated ids, and unsafe offsets before returning a batch", () => {
		const search = createPropositionCandidateSearch([]);
		const proposed = [proposition("p", "amber")];
		assert.throws(() => propositionCandidateBatch(search, proposed, [{ id: "invented" }]), /Unknown proposition id/);
		assert.throws(() => propositionCandidateBatch(search, proposed, [{ id: "p" }, { id: "p" }]), /Repeated proposition id/);
		for (const offset of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
			assert.throws(() => propositionCandidateBatch(search, proposed, [{ id: "p", offset }]), /nonnegative safe integer/);
		}
	});

	it("does not mutate inputs or inflate scores with duplicate aliases", () => {
		const nodes = [node("n", "Legacy", "Canonical", ["Amber canoe", "Amber canoe"])];
		const proposed = proposition("p", "amber canoe");
		const before = JSON.stringify({ nodes, proposed });
		const repeated = createPropositionCandidateSearch(nodes)(proposed);
		const single = createPropositionCandidateSearch([{ ...nodes[0]!, aliases: ["Amber canoe"] }])(proposed);
		assert.equal(repeated[0]!.score, single[0]!.score);
		assert.equal(JSON.stringify({ nodes, proposed }), before);
	});
});
