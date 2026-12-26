import assert from "node:assert/strict";
import { test } from "node:test";
import type { GraphAnalogyBridge, GraphChain, GraphNode } from "../src/core/contracts.ts";
import { deriveView, getGraph, mergeFindings } from "../src/core/graph.ts";
import {
	buildGraphRegions,
	continentByNodeId,
	filterValidAnalogies,
	LARGE_SOURCE_THRESHOLD,
	regionHierarchyForLayout,
	representativePropositionFallback,
	sanitizeRegionLabel,
} from "../src/core/graph-regions.ts";
import { CONTINENT_GAP, hierarchicalRegionLayout, PLATE_GAP } from "../src/core/layout.ts";
import { reorganizeRegionLayout } from "../src/core/layout-settle.ts";
import type { GraphStore } from "../src/core/ports.ts";
import { deriveGraphRegions } from "../src/server/graph-regions.ts";

function makeNode(id: string, name: string, statement: string, sourceId: string): GraphNode {
	return {
		id,
		name,
		statement,
		aliases: [],
		createdAt: "2026-12-08T00:00:00.000Z",
		provenance: [{ chatId: sourceId, messageId: "" }],
	};
}

test("the server reuses an unchanged partition and refreshes it when a source is renamed", () => {
	const graph = { nodes: [makeNode("n_source", "恒星核聚变", "恒星把氢聚变成氦", "chat_source")], chains: [] };
	const locale = { locale: "zh-CN" } as const;
	const first = deriveGraphRegions(graph, [], { chat_source: "恒星课" }, {}, undefined, locale);
	const repeated = deriveGraphRegions(structuredClone(graph), [], { chat_source: "恒星课" }, {}, undefined, locale);
	const renamed = deriveGraphRegions(graph, [], { chat_source: "天文学课" }, {}, undefined, locale);
	assert.equal(repeated, first);
	assert.equal(renamed.fingerprint, first.fingerprint);
	assert.equal(first.sources[0]?.label, "恒星课");
	assert.equal(renamed.sources[0]?.label, "天文学课");
});

test("data-driven continents separate unrelated disciplines and group shared-vocabulary sources without hardcoded lists", () => {
	// Two arbitrary synthetic domains (astronomy vs baroque music) — zero overlap with any real project
	const astroA: GraphNode[] = [
		makeNode("a1", "恒星核聚变速率", "主序星核心氢聚变光度由中心温度与质子链截面共同决定", "src_astro_1"),
		makeNode("a2", "赫罗图主序带", "主序星表面有效温度与绝对星等满足质量光度标度律", "src_astro_1"),
		makeNode("a3", "流体静力学平衡", "恒星辐射压与热压梯度抵消自引力维持球对称稳定", "src_astro_1"),
		makeNode("a4", "红巨星壳层燃烧", "核心氢耗尽后氦核收缩引发外层氢壳层膨胀降温", "src_astro_1"),
	];
	const astroB: GraphNode[] = [
		makeNode("b1", "光谱型与表面温度", "恒星表面有效温度决定巴尔末吸收线强度并在赫罗图定位", "chat_astro_2"),
		makeNode("b2", "质子链核聚变光度", "主序星核心温度升高使氢聚变光度按高次幂迅速增长", "chat_astro_2"),
		makeNode("b3", "星等与辐射压平衡", "大质量主序星绝对星等极高且辐射压在流体静力学平衡占主导", "chat_astro_2"),
	];
	const music: GraphNode[] = [
		makeNode("m1", "对位法声部独立", "复调赋格各声部在节拍与旋律轮廓上保持相互独立", "chat_music_1"),
		makeNode("m2", "属七和弦解决", "导音上行半音至主音且七音下行级进形成完满终止", "chat_music_1"),
		makeNode("m3", "五度圈转调路径", "调号沿纯五度增减升降号实现近关系调平稳过渡", "chat_music_1"),
		makeNode("m4", "赋格答题守调变化", "属调答题在主音与属音跳进处做守调修正维持调性中心", "chat_music_1"),
	];
	const nodes = [...astroA, ...astroB, ...music];
	const chains: GraphChain[] = [
		{ id: "arg_1", premises: ["a1", "a3"], conclusion: "a2", provenance: [{ chatId: "src_astro_1", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
		{ id: "arg_2", premises: ["m2"], conclusion: "m3", provenance: [{ chatId: "chat_music_1", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
	];
	const view = deriveView({ nodes, chains });
	const regions = buildGraphRegions({
		propositions: nodes,
		chains,
		logicalEdges: view.logicalEdges,
		sessions: { chat_astro_2: "恒星光谱课", chat_music_1: "巴洛克对位法" },
		fileSources: { src_astro_1: "/notes/stellar-evolution.md" },
	});

	assert.equal(regions.continents.length, 2, "expected 2 automatically discovered continents");
	const contOf = continentByNodeId(regions);
	assert.equal(contOf.get("a1")?.id, contOf.get("b1")?.id, "related astronomy sources should share a continent");
	assert.notEqual(contOf.get("a1")?.id, contOf.get("m1")?.id, "music should be in a separate continent");
	assert.equal(regions.sources.length, 3, "source view preserves all 3 birth sources");
});

test("large source subdivides into 4..8 readable plates with orphans attached and zero layout overlap", () => {
	// Build a large synthetic source with 4 distinct topical clusters + isolated propositions
	const topicVocabs = [
		["卷积", "特征图", "步幅", "感受野", "池化", "滤波器"],
		["梯度", "反向传播", "动量", "学习率", "海森矩阵", "鞍点"],
		["注意力", "查询向量", "键值矩阵", "位置编码", "多头", "掩码"],
		["量化", "剪枝", "蒸馏", "稀疏张量", "低秩", "推理延迟"],
	];
	const nodes: GraphNode[] = [];
	const chains: GraphChain[] = [];
	const perGroup = 18; // 72 nodes > LARGE_SOURCE_THRESHOLD (45)
	assert.ok(perGroup * topicVocabs.length > LARGE_SOURCE_THRESHOLD);
	for (let g = 0; g < topicVocabs.length; g++) {
		const vocab = topicVocabs[g]!;
		for (let i = 0; i < perGroup; i++) {
			const id = `n_g${g}_${i}`;
			const w1 = vocab[i % vocab.length]!;
			const w2 = vocab[(i + 1) % vocab.length]!;
			const w3 = vocab[(i + 2) % vocab.length]!;
			nodes.push(makeNode(id, `${w1}${w2}原理${i}`, `关于${w1}与${w2}协同优化${w3}的推导命题${i}`, "src_big"));
			// Keep first 12 nodes connected in a local chain; last 6 are pure orphans
			if (i > 0 && i < 12) {
				chains.push({
					id: `arg_g${g}_${i}`,
					premises: [`n_g${g}_${i - 1}`],
					conclusion: id,
					provenance: [{ chatId: "src_big", messageId: "" }],
					createdAt: "2026-12-08T00:00:00.000Z",
				});
			}
		}
	}
	// Add a cross-plate multi-premise chain whose two premises sit in different groups (tie vote)
	// so we verify every arg_ junction is still assigned to a real plate and never stranded outside.
	chains.push({
		id: "arg_cross_tie",
		premises: ["n_g0_1", "n_g1_1"],
		conclusion: "n_g2_1",
		provenance: [{ chatId: "src_big", messageId: "" }],
		createdAt: "2026-12-08T00:00:00.000Z",
	});
	// Add a second unrelated continent
	const otherNodes = [
		makeNode("o1", "珊瑚礁钙化", "海水碳酸钙饱和度决定造礁珊瑚骨骼沉积速率", "chat_marine"),
		makeNode("o2", "虫黄藻共生", "海洋热浪导致珊瑚排出共生虫黄藻引发白化", "chat_marine"),
		makeNode("o3", "海洋酸化", "大气二氧化碳溶入表层海水降低碳酸根浓度", "chat_marine"),
	];
	const allNodes = [...nodes, ...otherNodes];
	const allChains = [
		...chains,
		{ id: "arg_o1", premises: ["o3"], conclusion: "o1", provenance: [{ chatId: "chat_marine", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
	];
	const view = deriveView({ nodes: allNodes, chains: allChains });
	const regions = buildGraphRegions({
		propositions: allNodes,
		chains: allChains,
		logicalEdges: view.logicalEdges,
		sessions: { chat_marine: "珊瑚礁生态" },
		fileSources: { src_big: "/notes/handbook.md" },
	});

	assert.equal(regions.continents.length, 2);
	const bigPlates = regions.plates.filter((p) => p.sourceId === "src_big");
	assert.ok(bigPlates.length >= 4 && bigPlates.length <= 8, `expected 4..8 plates, got ${bigPlates.length}`);
	assert.ok(bigPlates.every((p) => p.subdivided === true && p.label.length > 0));
	// Every proposition from src_big (including all 24 orphans) AND cross-plate arg_ tie junction must be placed in a plate
	const assignedBig = bigPlates.flatMap((p) => p.members.filter((id) => !id.startsWith("arg_")));
	assert.equal(new Set(assignedBig).size, nodes.length);
	const allPlateMembers = new Set(regions.plates.flatMap((p) => p.members));
	assert.ok(allPlateMembers.has("arg_cross_tie"), "cross-plate tied arg_ junction must be assigned to a plate");

	// Hierarchical layout keeps all plates disjoint and separates continents by >= CONTINENT_GAP
	const positions = hierarchicalRegionLayout(view.nodes, view.edges, regionHierarchyForLayout(regions), {
		logicalEdges: view.logicalEdges,
		impLinks: view.impLinks,
	});
	const bbox = (ids: readonly string[]) => {
		let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
		for (const id of ids) {
			if (id.startsWith("arg_")) continue;
			const pt = positions.get(id)!;
			minX = Math.min(minX, pt.x); maxX = Math.max(maxX, pt.x);
			minY = Math.min(minY, pt.y); maxY = Math.max(maxY, pt.y);
		}
		return { minX, maxX, minY, maxY };
	};
	for (let i = 0; i < regions.plates.length; i++) {
		const a = bbox(regions.plates[i]!.members);
		for (let j = i + 1; j < regions.plates.length; j++) {
			const b = bbox(regions.plates[j]!.members);
			const overlap = a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
			assert.equal(overlap, false, `plates ${regions.plates[i]!.id} and ${regions.plates[j]!.id} must not overlap`);
		}
	}
	const c0 = bbox(regions.continents[0]!.members);
	const c1 = bbox(regions.continents[1]!.members);
	const dx = Math.max(0, c0.minX - c1.maxX, c1.minX - c0.maxX);
	const dy = Math.max(0, c0.minY - c1.maxY, c1.minY - c0.maxY);
	assert.ok(Math.hypot(dx, dy) >= CONTINENT_GAP - 1, `continent gap ${Math.hypot(dx, dy)} should be >= ${CONTINENT_GAP}`);
	assert.ok(PLATE_GAP > 0);
	const crossPos = positions.get("arg_cross_tie")!;
	assert.ok(crossPos.x >= c0.minX - 50 && crossPos.x <= c0.maxX + 50, "cross-plate arg_ must stay inside its continent");
});

test("analogy bridges carry current continent IDs, never alter chains, and persist from audit verdicts", () => {
	const storedNodes: GraphNode[] = [
		makeNode("n_bio", "种群逻辑斯蒂增长", "有限资源环境下种群增速随接近承载力线性下降", "src_bio"),
		makeNode("n_bio2", "环境承载力上限", "资源供给与种内竞争决定生态位最大平衡种群规模", "src_bio"),
		makeNode("n_mkt", "市场渗透S曲线", "新产品采用速率受未采纳人群规模与口碑传染共同制约", "chat_mkt"),
	];
	const storedChains: GraphChain[] = [
		{ id: "arg_bio", premises: ["n_bio2"], conclusion: "n_bio", provenance: [{ chatId: "src_bio", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
	];
	let storedAnalogies: GraphAnalogyBridge[] = [];
	const graphStore: GraphStore = {
		appendNode: (n) => { storedNodes.push(n); },
		readNodes: () => [...storedNodes],
		appendChain: (c) => { storedChains.push(c); },
		readChains: () => [...storedChains],
		appendCheckpoint: () => {},
		readCheckpoints: () => [],
		appendCoverage: () => {},
		readCoverage: () => [],
		upsertSource: () => {},
		readSources: () => [{ id: "src_bio", filePath: "/bio.md", importedAt: "2026-12-08T00:00:00.000Z" }],
		deleteSources: () => 0,
		appendSourceUsage: () => {},
		readPositions: () => ({}),
		writePositions: () => {},
		readAnalogies: () => [...storedAnalogies],
		writeAnalogies: (next) => { storedAnalogies = [...next]; },
		rewriteLedgers: () => {},
	};

	const chainCountBefore = storedChains.length;
	mergeFindings(
		"chat_mkt",
		{
			propositions: [
				{ id: "p1", name: "市场饱和上限", statement: "潜在客户总量限定产品累计采纳规模的渐近上界", aliases: [] },
			],
			chains: [],
		},
		{
			links: [],
			analogies: [
				{
					from: "p1",
					to: "n_bio2",
					title: "市场饱和上限 ↔ 环境承载力上限",
					mapping: "两者均扮演逻辑斯蒂微分方程中的渐近上界 K，约束净增长率在接近上限时趋零。",
					evidence: "市场渗透 S 曲线 dN/dt = rN(1-N/K) 与种群逻辑斯蒂增长方程具有完全相同的二阶非线性阻尼结构。",
				},
			],
		},
		{ chatStore: { getChat: () => null, listChats: () => [] } as never, graphStore },
		{ foldedAt: "2026-12-08T00:00:00.000Z" },
	);

	// Chains ledger untouched — analogy bridge carries zero reasoning/layout spring coupling
	assert.equal(storedChains.length, chainCountBefore);
	assert.equal(storedAnalogies.length, 1);
	assert.equal(storedAnalogies[0]!.source, "audit");

	const graph = getGraph(graphStore);
	const view = deriveView(graph);
	const regions = buildGraphRegions({
		propositions: graph.nodes,
		chains: graph.chains,
		logicalEdges: view.logicalEdges,
		sessions: { chat_mkt: "市场扩散" },
		fileSources: { src_bio: "/bio.md" },
	});
	// Both records stay visible in lists and carry the current continent IDs for the canvas.
	const valid = filterValidAnalogies(
		[
			...storedAnalogies,
			{
				id: "br_same",
				from: "n_bio",
				to: "n_bio2",
				title: "同大陆类比桥",
				mapping: "同一大陆内",
				evidence: "在列表里保留",
				source: "user",
				createdAt: "2026-12-08T00:00:00.000Z",
			},
		],
		new Set(graph.nodes.map((n) => n.id)),
		regions,
	);
	assert.equal(valid.length, 2);
	assert.notEqual(valid[0]!.fromContinentId, valid[0]!.toContinentId);
	assert.equal(valid[1]!.fromContinentId, valid[1]!.toContinentId);

	// Reorganize layout does not alter nodes or chains
	const { positions } = reorganizeRegionLayout(graphStore);
	assert.equal(Object.keys(positions).length, view.nodes.length);
	assert.equal(storedChains.length, chainCountBefore);
});

test("region fallback uses representative proposition title (never word pairs) and cache reuses stable labels while refreshing major changes", () => {
	const nodes: GraphNode[] = [
		makeNode("p1", "行星轨道开普勒第二定律面积速度守恒", "行星与太阳连线在相等时间内扫过相等面积", "src_a"),
		makeNode("p2", "角动量守恒中心力场", "有心力场中质点角动量恒定不变", "src_a"),
		makeNode("p3", "引力势能与逃逸速度", "机械能为零时获得脱离天体引力束缚的最小初速度", "src_a"),
		makeNode("q1", "巴赫赋格主题呈示部", "复调乐曲主调与属调依次引入核心旋律主题", "chat_b"),
		makeNode("q2", "对位法声部独立进行", "各声部保持旋律轮廓与节奏的独立均衡", "chat_b"),
	];
	const chains: GraphChain[] = [
		{ id: "arg_1", premises: ["p2"], conclusion: "p1", provenance: [{ chatId: "src_a", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
		{ id: "arg_2", premises: ["p2"], conclusion: "p3", provenance: [{ chatId: "src_a", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
		{ id: "arg_3", premises: ["q1"], conclusion: "q2", provenance: [{ chatId: "chat_b", messageId: "" }], createdAt: "2026-12-08T00:00:00.000Z" },
	];
	const view = deriveView({ nodes, chains });

	// 1. Without cached model labels: NO continent or plate ever uses " · " word-pair concatenation
	const initial = buildGraphRegions({
		propositions: nodes,
		chains,
		logicalEdges: view.logicalEdges,
		sessions: { chat_b: "复调音乐课" },
		fileSources: { src_a: "/notes/celestial.md" },
	});
	for (const c of initial.continents) {
		assert.equal(c.namedBy, "auto");
		assert.ok(!c.label.includes("·"), `continent fallback must not use word pair: ${c.label}`);
		assert.ok(Array.from(c.label).length <= 10, `continent fallback should be concise: ${c.label}`);
	}
	for (const p of initial.plates) {
		assert.equal(p.namedBy, "auto", "all plates (including non-subdivided) request model naming when uncached");
		assert.ok(!p.label.includes("·"), `plate fallback must not use word pair: ${p.label}`);
		assert.ok(Array.from(p.label).length <= 10, `plate fallback should be concise: ${p.label}`);
	}
	// Hub node p2 (internal degree 2) should win as representative fallback for src_a's plate
	const plateA = initial.plates.find((p) => p.sourceId === "src_a")!;
	assert.equal(plateA.label, "角动量守恒中心力场");

	// sanitizeRegionLabel rejects word pairs and raw IDs, accepts clean Chinese names
	assert.equal(sanitizeRegionLabel("pana · na · mol"), "");
	assert.equal(sanitizeRegionLabel("cont_45d6ce99"), "");
	assert.equal(sanitizeRegionLabel("「天体力学」"), "天体力学");

	// Long proposition fallback truncates cleanly without word pairs
	const longFallback = representativePropositionFallback(
		["p1"],
		new Map(nodes.map((n) => [n.id, n])),
		[],
	);
	assert.ok(longFallback.endsWith("…") && Array.from(longFallback).length <= 10);

	// 2. Cached model labels are reused across minor edits (Jaccard >= 0.7) without re-naming
	const contA = initial.continents.find((c) => c.sourceIds.includes("src_a"))!;
	const contB = initial.continents.find((c) => c.sourceIds.includes("chat_b"))!;
	const plateB = initial.plates.find((p) => p.sourceId === "chat_b")!;
	const cached = {
		version: 1,
		continents: {
			[contA.id]: { label: "天体力学", namedBy: "model" as const, sourceIds: contA.sourceIds, members: ["p1", "p2", "p3"] },
			[contB.id]: { label: "西方音乐史", namedBy: "model" as const, sourceIds: contB.sourceIds, members: ["q1", "q2"] },
		},
		plates: {
			[plateA.id]: { label: "轨道动力学", namedBy: "model" as const, members: ["p1", "p2", "p3"] },
			[plateB.id]: { label: "巴洛克赋格", namedBy: "model" as const, members: ["q1", "q2"] },
		},
	};
	const withCache = buildGraphRegions({
		propositions: nodes,
		chains,
		logicalEdges: view.logicalEdges,
		sessions: { chat_b: "复调音乐课" },
		fileSources: { src_a: "/notes/celestial.md" },
		cachedLabels: cached,
	});
	assert.ok(withCache.continents.every((c) => c.namedBy === "model"));
	assert.ok(withCache.plates.every((p) => p.namedBy === "model"));
	assert.equal(withCache.plates.find((p) => p.sourceId === "chat_b")?.label, "巴洛克赋格");

	// 3. When a plate's membership grows drastically (Jaccard < 0.7), cache invalidates so model auto-renames it
	const expandedNodes: GraphNode[] = [
		...nodes,
		makeNode("q3", "十二音列技法", "勋伯格十二音序列避免调性中心", "chat_b"),
		makeNode("q4", "无调性音程集合", "音高集合原型与倒影逆行变换", "chat_b"),
		makeNode("q5", "微复调织体密度", "利盖蒂音块织体以密集声部营造连续音色变化", "chat_b"),
	];
	const expandedView = deriveView({ nodes: expandedNodes, chains });
	const expanded = buildGraphRegions({
		propositions: expandedNodes,
		chains,
		logicalEdges: expandedView.logicalEdges,
		sessions: { chat_b: "复调音乐课" },
		fileSources: { src_a: "/notes/celestial.md" },
		cachedLabels: cached,
	});
	// Stable src_a keeps cached model name (no wasted LLM call), drastically changed chat_b marks auto for re-naming
	assert.equal(expanded.plates.find((p) => p.sourceId === "src_a")?.namedBy, "model");
	assert.equal(expanded.plates.find((p) => p.sourceId === "src_a")?.label, "轨道动力学");
	assert.equal(expanded.plates.find((p) => p.sourceId === "chat_b")?.namedBy, "auto");
});

test("large unrelated documents sharing hundreds of generic prose terms stay in separate continents", () => {
	// Reproduce the production collapse mode: two large sources from orthogonal domains
	// (polymer kinetics vs personal reflection) sharing ~120 generic Chinese words once per few nodes,
	// plus a third finance source, must NOT collapse into one continent.
	const genericWords = [
		"环境", "学习", "校正", "连续", "事件", "属于", "修正", "稳定", "特定", "倾向",
		"结构", "控制", "完成", "留在", "校准", "真正", "难以", "尚未", "客观", "彻底",
		"累积", "周期", "观察", "构成", "描述", "缺乏", "触发", "边界", "判断", "效率",
		"背景", "阶段", "核心", "目标", "路径", "反馈", "记录", "假设", "验证", "解释",
		"约束", "比例", "顺序", "转换", "覆盖", "区分", "衡量", "评估", "预测", "收敛",
		"平衡", "延迟", "代价", "容量", "策略", "演进", "特征", "维度", "层面", "框架",
	];
	const chemTerms = ["碳正离子", "缩合动力学", "凝胶点", "数均分子量", "交联密度", "引发剂", "链增长", "苯胺单体", "核磁积分", "活化能"];
	const bookTerms = ["冥想觉察", "情绪惯性", "自我执念", "日常修心", "痛苦根源", "内在自由", "独处自省", "生活节律", "心智习气", "接纳当下"];
	const finTerms = ["银行挤兑", "存款保险", "流动性枯竭", "同业拆借", "金融传染", "资本充足率", "央行贴现", "资产抛售", "偿付能力", "信用冻结"];

	const nodes: GraphNode[] = [];
	const buildLarge = (srcId: string, prefix: string, count: number, domainTerms: readonly string[]) => {
		for (let i = 0; i < count; i++) {
			const d1 = domainTerms[i % domainTerms.length]!;
			const d2 = domainTerms[(i + 3) % domainTerms.length]!;
			const g1 = genericWords[i % genericWords.length]!;
			const g2 = genericWords[(i * 7 + 5) % genericWords.length]!;
			const g3 = genericWords[(i * 11 + 2) % genericWords.length]!;
			nodes.push(makeNode(
				`${prefix}_${i}`,
				`${d1}与${d2}规律${i}`,
				`在${g1}下通过${g2}与${g3}检验${d1}对${d2}的支配关系`,
				srcId,
			));
		}
	};
	buildLarge("src_chem_big", "nc", 180, chemTerms);
	buildLarge("src_book_big", "nb", 140, bookTerms);
	buildLarge("chat_fin_mid", "nf", 50, finTerms);

	const regions = buildGraphRegions({
		propositions: nodes,
		chains: [],
		logicalEdges: [],
		sessions: { chat_fin_mid: "银行危机专题" },
		fileSources: { src_chem_big: "/notes/polymer.md", src_book_big: "/notes/reflection.md" },
	});

	assert.equal(regions.continents.length, 3, "three orthogonal large sources must remain 3 distinct continents");
	const contOf = continentByNodeId(regions);
	assert.notEqual(contOf.get("nc_0")?.id, contOf.get("nb_0")?.id);
	assert.notEqual(contOf.get("nc_0")?.id, contOf.get("nf_0")?.id);
	assert.notEqual(contOf.get("nb_0")?.id, contOf.get("nf_0")?.id);
});

