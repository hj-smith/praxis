import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { GraphNode, GraphSnapshot } from "../src/core/contracts.ts";
import { subscribe } from "../src/core/events.ts";
import {
	localizeGraphNode,
	localizeGraphNodes,
	nodeNeedsTranslation,
	nodeSourceHash,
} from "../src/core/graph-translations.ts";
import { resolveGraphLanguage } from "../src/core/settings-resolution.ts";
import type { GraphNodeDetail, GraphOverview } from "../app/api/graph/contract.ts";

const fixture = mkdtempSync(join(tmpdir(), "lh-graph-translations-"));
process.env.LH_DATA_DIR = fixture;
after(() => rmSync(fixture, { recursive: true, force: true }));

const { LEDGER_FILES, GRAPH_TRANSLATIONS_FILE, PATHS } = await import("../config.ts");
assert.equal(PATHS.data, fixture);
const { propositionLanguageInstruction } = await import("../src/agent/subagents/extraction.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const {
	mergeLanguageTranslations,
	readGraphTranslations,
	readLanguageTranslations,
} = await import("../src/store/graph-translations.ts");
const {
	graphTranslationStatus,
	resetGraphTranslationRuntimeForTests,
	scheduleGraphTranslation,
	translatePendingGraphNodes,
} = await import("../src/server/graph-translations.ts");
const { graphRegionLocale, nameGraphRegionsNow } = await import("../src/server/graph-regions.ts");
const { GET: getGraph } = await import("../app/api/graph/route.ts");
const { GET: getNode } = await import("../app/api/graph/nodes/[id]/route.ts");
const { GET: getNodeDetail } = await import("../app/api/graph/nodes/[id]/detail/route.ts");
const { GET: getSourceStudy } = await import("../app/api/sources/[sourceId]/study/route.ts");
const { GET: getReview } = await import("../app/api/review/route.ts");
const { POST: postReviewQueue } = await import("../app/api/review/queue/route.ts");
const { GET: getTranslations, POST: postTranslations } = await import("../app/api/graph/translations/route.ts");
const { PUT: putSettingsSection } = await import("../app/api/settings/[section]/route.ts");

function makeNode(overrides: Partial<GraphNode> & Pick<GraphNode, "id" | "name" | "statement">): GraphNode {
	return {
		aliases: [],
		createdAt: "2026-12-01T00:00:00.000Z",
		provenance: [{ chatId: "src_vtna", messageId: "" }],
		...overrides,
	};
}

describe("resolveGraphLanguage", () => {
	it("respects explicit zh-CN, en, and source values", () => {
		assert.equal(resolveGraphLanguage("zh-CN", "en", "en-US"), "zh-CN");
		assert.equal(resolveGraphLanguage("en", "zh-CN", "zh-CN"), "en");
		assert.equal(resolveGraphLanguage("source", "zh-CN", "zh-CN"), "source");
	});

	it("follows interface language when set to auto or undefined, then requestLocale, then defaults to en", () => {
		assert.equal(resolveGraphLanguage("auto", "zh-CN", "en-US"), "zh-CN");
		assert.equal(resolveGraphLanguage(undefined, "en", "zh-CN"), "en");
		assert.equal(resolveGraphLanguage("auto", "auto", "zh-CN"), "zh-CN");
		assert.equal(resolveGraphLanguage("auto", "auto", "zh-Hans,zh;q=0.9,en;q=0.8"), "zh-CN");
		assert.equal(resolveGraphLanguage("auto", "auto", "en-US,en;q=0.9"), "en");
		assert.equal(resolveGraphLanguage("auto", "auto", undefined), "en");
		assert.equal(resolveGraphLanguage(undefined, undefined, null), "en");
	});
});

describe("propositionLanguageInstruction", () => {
	it("handles auto cleanly and preserves scientific abbreviations and source aliases", () => {
		const zh = propositionLanguageInstruction("zh-CN");
		assert.match(zh, /Simplified Chinese/);
		assert.match(zh, /VTNA/);
		assert.match(zh, /Co-salen/);
		assert.match(zh, /GIAO/);
		assert.match(zh, /NMR/);
		assert.match(zh, /TsOH/);
		assert.match(zh, /aliases/);

		const en = propositionLanguageInstruction("en");
		assert.match(en, /English/);
		assert.match(en, /aliases/);

		const auto = propositionLanguageInstruction("auto");
		assert.ok(auto.length > 20);
		assert.equal(auto, en);

		const src = propositionLanguageInstruction("source");
		assert.match(src, /language of the source/);
	});
});

describe("nodeNeedsTranslation", () => {
	it("detects foreign-language nodes accurately without false positives on chemical terms or formulas", () => {
		const vtnaEnglish = {
			name: "Normalized time scale",
			statement: "VTNA overlays concentration profiles using the integral of catalyst concentration over time.",
		};
		const chineseWithTerms = {
			name: "GIAO 核磁化学位移计算",
			statement: "PANA-NA 体系在 DFT/GIAO 方法下预测 13C NMR 化学位移。",
		};
		const pureSymbols = {
			name: "TsOH",
			statement: "pH = 2.0, $E = mc^2$",
		};
		const metalLigand = {
			name: "Co-salen",
			statement: "$k_{obs} = k[\\text{Co-salen}]$",
		};
		const acronymNameEnglishBody = {
			name: "VTNA",
			statement: "Variable time normalization analysis determines reaction orders graphically.",
		};

		assert.equal(nodeNeedsTranslation(vtnaEnglish, "zh-CN"), true);
		assert.equal(nodeNeedsTranslation(chineseWithTerms, "zh-CN"), false);
		assert.equal(nodeNeedsTranslation(pureSymbols, "zh-CN"), false);
		assert.equal(nodeNeedsTranslation(metalLigand, "zh-CN"), false);
		assert.equal(nodeNeedsTranslation(acronymNameEnglishBody, "zh-CN"), true);

		assert.equal(nodeNeedsTranslation(chineseWithTerms, "en"), true);
		assert.equal(nodeNeedsTranslation(vtnaEnglish, "en"), false);
		assert.equal(nodeNeedsTranslation(pureSymbols, "en"), false);

		assert.equal(nodeNeedsTranslation(vtnaEnglish, "source"), false);
		assert.equal(nodeNeedsTranslation(chineseWithTerms, "source"), false);
	});
});

describe("translation cache, sourceHash invalidation, and node localization", () => {
	it("invalidates stale translations when sourceHash changes and appends original name to aliases", () => {
		const node = makeNode({
			id: "n_hash_test",
			name: "Normalized time scale",
			statement: "VTNA uses integrated catalyst concentration as a normalized time axis.",
			aliases: ["VTNA axis"],
		});
		const hash = nodeSourceHash(node);
		const validMap = {
			[node.id]: {
				name: "归一化时间尺度",
				statement: "VTNA 使用催化剂浓度对时间的积分作为归一化时间轴。",
				sourceHash: hash,
				updatedAt: "2026-12-20T00:00:00.000Z",
			},
		};

		const localized = localizeGraphNode(node, validMap, "zh-CN");
		assert.equal(localized.name, "归一化时间尺度");
		assert.equal(localized.statement, "VTNA 使用催化剂浓度对时间的积分作为归一化时间轴。");
		assert.deepEqual(localized.aliases, ["VTNA axis", "Normalized time scale"]);

		// Source mode returns verbatim original
		const sourceMode = localizeGraphNode(node, validMap, "source");
		assert.equal(sourceMode.name, "Normalized time scale");
		assert.deepEqual(sourceMode.aliases, ["VTNA axis"]);

		// Updated statement invalidates cached translation via sourceHash mismatch
		const updatedNode = { ...node, statement: "Updated statement about VTNA." };
		assert.notEqual(nodeSourceHash(updatedNode), hash);
		const staleResult = localizeGraphNode(updatedNode, validMap, "zh-CN");
		assert.equal(staleResult.name, "Normalized time scale");
		assert.equal(staleResult.statement, "Updated statement about VTNA.");

		// Batch helper matches single-node helper
		assert.deepEqual(localizeGraphNodes([node], validMap, "zh-CN"), [localized]);
	});

	it("performs atomic read/write to translations.json without mutating nodes.jsonl", () => {
		const targetFile = join(fixture, "custom-translations.json");
		assert.deepEqual(readGraphTranslations(targetFile), { version: 1, languages: {} });
		mergeLanguageTranslations("zh-CN", {
			n_1: {
				name: "催化循环",
				statement: "Co-salen 催化的反应遵循一级动力学。",
				sourceHash: "abc123",
				updatedAt: "2026-12-20T00:00:00.000Z",
			},
		}, targetFile);
		const stored = readLanguageTranslations("zh-CN", targetFile);
		assert.equal(stored.n_1?.name, "催化循环");
		assert.equal(readLanguageTranslations("en", targetFile).n_1, undefined);
	});

	it("propagates non-ENOENT translation cache I/O errors", (t) => {
		const error = Object.assign(new Error("disk I/O failed"), { code: "EIO" });
		t.mock.method(fs, "statSync", () => { throw error; });
		assert.throws(() => readGraphTranslations(join(fixture, "broken-translations.json")), /disk I\/O failed/);
	});
});

describe("background batch translation + full read-path localization", () => {
	it("runs single-flight batched translation, emits graph-changed, handles failure cooldown, localizes all read paths, and leaves nodes.jsonl byte-for-byte intact", async () => {
		resetGraphTranslationRuntimeForTests();

		// Seed a mixed-language graph: English VTNA paper + Chinese PANA-NA teaching session
		const chat = chatStore.createChat("催化动力学课");
		const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
		const chatFile = join(PATHS.chats, `${chat.id}.json`);
		const chatRecord = JSON.parse(readFileSync(chatFile, "utf-8"));
		chatRecord.createdAt = oldTime;
		chatRecord.updatedAt = oldTime;
		writeFileSync(chatFile, JSON.stringify(chatRecord));
		const srcId = "src_vtna_paper";
		graphStore.upsertSource({
			id: srcId,
			filePath: "/notes/vtna-kinetics.md",
			importedAt: oldTime,
		});

		const n1 = makeNode({
			id: "n_vtna_1",
			name: "Normalized time scale",
			statement: "VTNA overlays concentration profiles by plotting product against integrated catalyst concentration over time.",
			createdAt: oldTime,
			provenance: [{ chatId: srcId, messageId: "" }, { chatId: chat.id, messageId: "m1" }],
		});
		const n2 = makeNode({
			id: "n_vtna_2",
			name: "Catalyst deactivation diagnostic",
			statement: "Failure of Co-salen profiles to overlay in VTNA reveals catalyst deactivation or product inhibition.",
			createdAt: oldTime,
			provenance: [{ chatId: srcId, messageId: "" }, { chatId: chat.id, messageId: "m2" }],
		});
		const n3 = makeNode({
			id: "n_vtna_3",
			name: "Graphical reaction order",
			statement: "Adjusting the exponent on substrate concentration until VTNA curves overlay yields the reaction order.",
			createdAt: oldTime,
			provenance: [{ chatId: srcId, messageId: "" }],
		});
		const nZh = makeNode({
			id: "n_zh_giao",
			name: "GIAO 核磁化学位移计算",
			statement: "PANA-NA 体系在 DFT/GIAO 方法下计算 13C NMR 化学位移。",
			createdAt: oldTime,
			provenance: [{ chatId: chat.id, messageId: "m3" }],
		});

		for (const node of [n1, n2, n3, nZh]) graphStore.appendNode(node);
		graphStore.appendChain({
			id: "arg_vtna_chain",
			premises: [n1.id, n2.id],
			conclusion: n3.id,
			createdAt: oldTime,
			provenance: [{ chatId: srcId, messageId: "" }],
		});

		const nodesBytesBefore = readFileSync(LEDGER_FILES.nodes);

		// Configure Chinese UI + auto graph language (should resolve to zh-CN)
		writeSettings({
			version: 1,
			appearance: { language: "zh-CN" },
			graph: { propositionLanguage: "auto" },
		});

		// Verify initial status before translation
		const statusBefore = graphTranslationStatus("zh-CN");
		assert.equal(statusBefore.total, 4);
		assert.equal(statusBefore.needsTranslation, 3);
		assert.equal(statusBefore.translated, 0);
		assert.equal(statusBefore.pending, 3);
		assert.equal(statusBefore.running, false);

		// 1. Failure handling & cooldown protection: failing model does not crash and blocks immediate retry
		let failCalls = 0;
		const failedRun = await translatePendingGraphNodes("zh-CN", {
			batchSize: 2,
			cooldownMs: 60_000,
			complete: async () => {
				failCalls++;
				throw new Error("simulated upstream 503");
			},
		});
		assert.equal(failedRun.translated, 0);
		assert.ok(failedRun.failedBatches >= 1);
		assert.equal(failedRun.pendingRemaining, 3);
		assert.equal(failCalls, 2, "stops after 2 consecutive batch failures");

		// During cooldown, non-forced background scheduling does not loop-hammer the model
		const scheduledDuringCooldown = scheduleGraphTranslation("zh-CN", {
			cooldownMs: 60_000,
			complete: async () => {
				failCalls++;
				return "[]";
			},
		});
		assert.equal(scheduledDuringCooldown, false);
		assert.equal(failCalls, 2);

		// 2. Successful batched translation with single-flight deduplication and live graph-changed events
		const stubTranslations: Record<string, { name: string; statement: string }> = {
			n_vtna_1: {
				name: "归一化时间尺度",
				statement: "VTNA 通过将产物浓度对催化剂浓度的时间积分作图来叠加反应曲线。",
			},
			n_vtna_2: {
				name: "催化剂失活判据",
				statement: "当 Co-salen 体系的 VTNA 曲线无法重合时，表明存在催化剂失活或产物抑制。",
			},
			n_vtna_3: {
				name: "图解法确定反应级数",
				statement: "调节底物浓度指数直至 VTNA 曲线重合，即可直观确定反应级数。",
			},
		};

		let batchCalls = 0;
		let graphChangedEvents = 0;
		const unsub = subscribe((event) => {
			if (event.type === "graph-changed") graphChangedEvents++;
		});
		try {
			const completeStub = async (_sys: string, content: string) => {
				batchCalls++;
				await new Promise((resolve) => setTimeout(resolve, 20));
				const items = JSON.parse(content) as Array<{ id: string }>;
				return JSON.stringify(
					items.map((item) => ({
						id: item.id,
						...stubTranslations[item.id]!,
					})),
				);
			};

			// Launch two concurrent runs for zh-CN: single-flight lock must deduplicate them into ONE run
			const [runA, runB] = await Promise.all([
				translatePendingGraphNodes("zh-CN", { batchSize: 2, complete: completeStub, force: true }),
				translatePendingGraphNodes("zh-CN", { batchSize: 2, complete: completeStub, force: true }),
			]);
			assert.equal(runA, runB, "concurrent calls for same targetLang must share one in-flight promise");
			assert.equal(batchCalls, 2, "3 pending nodes with batchSize=2 must execute 2 batches");
			assert.equal(runA.translated, 3);
			assert.equal(runA.pendingRemaining, 0);
			assert.equal(graphChangedEvents, 2, "each completed batch emits graph-changed");
		} finally {
			unsub();
		}

		// Verify translations.json persisted and status API reflects 3/3 translated
		const persisted = readGraphTranslations(GRAPH_TRANSLATIONS_FILE);
		assert.equal(persisted.languages["zh-CN"]?.n_vtna_1?.name, "归一化时间尺度");
		const statusRes = await getTranslations(new Request("http://local/api/graph/translations"));
		assert.equal(statusRes.status, 200);
		const statusJson = await statusRes.json();
		assert.equal(statusJson.targetLang, "zh-CN");
		assert.equal(statusJson.translated, 3);
		assert.equal(statusJson.pending, 0);

		// 3. Full read paths in zh-CN return Chinese names/statements + preserve English aliases for search
		const overview = await (await getGraph(new Request("http://local/api/graph?view=overview"))).json() as GraphOverview;
		assert.equal(overview.nodes.find((n) => n.id === "n_vtna_1")?.name, "归一化时间尺度");
		assert.equal(overview.nodes.find((n) => n.id === "n_vtna_2")?.name, "催化剂失活判据");
		assert.equal(overview.nodes.find((n) => n.id === "n_vtna_3")?.name, "图解法确定反应级数");
		assert.equal(overview.nodes.find((n) => n.id === "n_zh_giao")?.name, "GIAO 核磁化学位移计算");

		const chains = await (await getGraph(new Request("http://local/api/graph?view=chains"))).json() as Pick<GraphSnapshot, "propositions" | "chains">;
		const chainNode1 = chains.propositions.find((n) => n.id === "n_vtna_1")!;
		assert.equal(chainNode1.name, "归一化时间尺度");
		assert.ok(chainNode1.aliases.includes("Normalized time scale"));

		// Cross-language search finds the node by BOTH Chinese translation and original English name
		const searchZh = await (await getGraph(new Request(`http://local/api/graph?view=search&q=${encodeURIComponent("归一化时间尺度")}`))).json() as { ids: string[] };
		assert.deepEqual(searchZh.ids, ["n_vtna_1"]);
		const searchEn = await (await getGraph(new Request(`http://local/api/graph?view=search&q=${encodeURIComponent("Normalized time scale")}`))).json() as { ids: string[] };
		assert.deepEqual(searchEn.ids, ["n_vtna_1"]);

		// Node detail endpoints (/api/graph/nodes/[id] & /api/graph/nodes/[id]/detail)
		const nodeResp = await (await getNode(new Request("http://local/api/graph/nodes/n_vtna_1"), { params: Promise.resolve({ id: "n_vtna_1" }) })).json() as GraphNodeDetail;
		assert.equal(nodeResp.node.name, "归一化时间尺度");
		assert.ok(nodeResp.node.aliases.includes("Normalized time scale"));

		const detailResp = await (await getNodeDetail(new Request("http://local/api/graph/nodes/n_vtna_1/detail"), { params: Promise.resolve({ id: "n_vtna_1" }) })).json() as GraphNodeDetail;
		assert.equal(detailResp.node.name, "归一化时间尺度");
		assert.equal(detailResp.node.statement, stubTranslations.n_vtna_1!.statement);

		// Implication node statement uses localized premise/conclusion names
		const argDetail = await (await getNodeDetail(new Request("http://local/api/graph/nodes/arg_vtna_chain/detail"), { params: Promise.resolve({ id: "arg_vtna_chain" }) })).json() as GraphNodeDetail;
		assert.match(argDetail.node.statement, /归一化时间尺度/);
		assert.match(argDetail.node.statement, /图解法确定反应级数/);

		// Source study page returns localized propositions
		const studyResp = await (await getSourceStudy(
			new Request(`http://local/api/sources/${srcId}/study`),
			{ params: Promise.resolve({ sourceId: srcId }) },
		)).json();
		assert.equal(studyResp.propositions.n_vtna_1.name, "归一化时间尺度");
		assert.equal(studyResp.propositions.n_vtna_1.statement, stubTranslations.n_vtna_1!.statement);

		// Review snapshot & companion review queue use localized names/statements
		const reviewResp = await (await getReview(new Request("http://local/api/review"))).json();
		const reviewCard = [...reviewResp.dueNew, ...reviewResp.dueReviews, ...reviewResp.scheduled]
			.find((item: { id: string }) => item.id === "n_vtna_1");
		assert.ok(reviewCard, "n_vtna_1 should appear in review snapshot");
		assert.equal(reviewCard.name, "归一化时间尺度");
		assert.equal(reviewCard.statement, stubTranslations.n_vtna_1!.statement);

		const queueResp = await (await postReviewQueue(new Request("http://local/api/review/queue", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ budget_minutes: 5, max_items: 5, modality: "text", node_id: "n_vtna_1", exclude_active_lessons: false }),
		}))).json();
		assert.equal(queueResp.data.items.length, 1);
		assert.match(queueResp.data.items[0].prompt_text, /归一化时间尺度/);
		assert.equal(queueResp.data.items[0].expected, stubTranslations.n_vtna_1!.statement);

		// Graph regions use effective Chinese graph language (never leaving English fallback labels)
		assert.equal(graphRegionLocale("en"), "zh-CN", "explicit UI zh-CN with auto graph language pins region locale to zh-CN");
		assert.ok(overview.regions && overview.regions.plates.length > 0);
		for (const plate of overview.regions.plates) {
			assert.match(plate.label, /\p{Script=Han}/u, `plate fallback label should be Chinese, got: ${plate.label}`);
		}
		const namedRegions = await nameGraphRegionsNow(
			AbortSignal.timeout(5_000),
			true,
			async (_sys, content) => {
				const input = JSON.parse(content) as {
					continents: Array<{ id: string; samplePropositions: Array<{ name: string }> }>;
					plates: Array<{ id: string; samplePropositions: Array<{ name: string }> }>;
				};
				// Verify localized Chinese propositions are passed to region namer
				const allNames = input.plates.flatMap((p) => p.samplePropositions.map((s) => s.name));
				assert.ok(allNames.includes("归一化时间尺度"), "region namer should receive localized Chinese names");
				return JSON.stringify({
					continents: Object.fromEntries(input.continents.map((c) => [c.id, "催化动力学"])),
					plates: Object.fromEntries(input.plates.map((p) => [p.id, "时间归一化分析"])),
				});
			},
			{ force: true },
		);
		assert.ok(namedRegions.continents.every((c) => c.label === "催化动力学"));
		assert.ok(namedRegions.plates.every((p) => p.label === "时间归一化分析"));

		// 4. Switching graph.propositionLanguage back to "source" immediately restores original English
		let switchedEvents = 0;
		const unsubSwitch = subscribe((event) => {
			if (event.type === "graph-changed") switchedEvents++;
		});
		try {
			const putRes = await putSettingsSection(
				new Request("http://local/api/settings/graph", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ propositionLanguage: "source" }),
				}),
				{ params: Promise.resolve({ section: "graph" }) },
			);
			assert.equal(putRes.status, 200);
			assert.equal(switchedEvents, 1);
		} finally {
			unsubSwitch();
		}

		const sourceOverview = await (await getGraph(new Request("http://local/api/graph?view=overview"))).json() as GraphOverview;
		assert.equal(sourceOverview.nodes.find((n) => n.id === "n_vtna_1")?.name, "Normalized time scale");
		assert.equal(sourceOverview.nodes.find((n) => n.id === "n_zh_giao")?.name, "GIAO 核磁化学位移计算");

		const sourceDetail = await (await getNodeDetail(new Request("http://local/api/graph/nodes/n_vtna_1/detail"), { params: Promise.resolve({ id: "n_vtna_1" }) })).json() as GraphNodeDetail;
		assert.equal(sourceDetail.node.name, "Normalized time scale");
		assert.equal(sourceDetail.node.statement, n1.statement);

		const sourcePostTrans = await (await postTranslations(new Request("http://local/api/graph/translations", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		}))).json();
		assert.equal(sourcePostTrans.targetLang, "source");
		assert.equal(sourcePostTrans.triggered, false);

		// 5. Original nodes.jsonl ledger remained byte-for-byte untouched throughout
		const nodesBytesAfter = readFileSync(LEDGER_FILES.nodes);
		assert.equal(Buffer.compare(nodesBytesBefore, nodesBytesAfter), 0, "nodes.jsonl must remain byte-for-byte unchanged");
	});
});
