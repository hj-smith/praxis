import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, test } from "node:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { piModels } from "../src/agent/models.ts";
import { createClaudeCodeProvider } from "../src/agent/claude-code/provider.ts";
import { createClaudeCodeStreamFunction } from "../src/agent/claude-code/stream.ts";
import { parseHTML } from "linkedom";
import { I18nProvider, type Locale } from "../lib/i18n/index.ts";
import {
	MissionStudio,
	type MissionStudioProps,
} from "../components/mission-studio.tsx";
import {
	analyzeDeliverableGrounding,
	exportGroundedDeliverableMarkdown,
	pruneMissionFrontier,
	type GraphChain,
	type GraphNode,
	type MissionFrontierItem,
	type MissionOverviewData,
	type MissionRecord,
	type MissionSourceRef,
	type ReviewItem,
} from "../src/core/index.ts";
import { createMissionStore } from "../src/store/missions.ts";
import { stores } from "../src/server/stores.ts";
import * as missionsRoute from "../app/api/missions/route.ts";
import * as missionIdRoute from "../app/api/missions/[id]/route.ts";
import * as missionPruneRoute from "../app/api/missions/[id]/prune/route.ts";
import * as missionRestoreRoute from "../app/api/missions/[id]/restore/route.ts";

const NOW_MS = Date.parse("2026-11-10T12:00:00.000Z");
const FUTURE_DUE = "2026-11-25T12:00:00.000Z";
const PAST_DUE = "2026-11-01T12:00:00.000Z";

function makeNode(
	id: string,
	name: string,
	statement: string,
	chatId = "chat_cure_1",
): GraphNode {
	return {
		id,
		name,
		statement,
		aliases: [],
		createdAt: "2026-11-01T00:00:00.000Z",
		provenance: [{ chatId, messageId: "msg_1" }],
	};
}

function makeChain(id: string, premises: string[], conclusion: string): GraphChain {
	return {
		id,
		premises,
		conclusion,
		createdAt: "2026-11-01T01:00:00.000Z",
		provenance: [{ chatId: "chat_cure_1", messageId: "msg_2" }],
	};
}

let cleanupDom: (() => Promise<void>) | undefined;
afterEach(async () => {
	if (cleanupDom) {
		await cleanupDom();
		cleanupDom = undefined;
	}
});

async function mountStudio(
	props: MissionStudioProps,
	locale: Locale = "zh-CN",
) {
	const { document: doc, window: win } = parseHTML(
		"<!doctype html><html><body><div id='root'></div></body></html>",
	);
	let activeEl: Element = doc.body;
	Object.defineProperty(doc, "activeElement", {
		configurable: true,
		get: () => activeEl,
	});
	Object.assign(doc, { oninput: null });
	win.HTMLElement.prototype.focus = function () {
		activeEl = this;
	};

	const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
	const patchGlobals: Record<string, unknown> = {
		window: win,
		self: win,
		document: doc,
		Node: win.Node,
		Element: win.Element,
		HTMLElement: win.HTMLElement,
		HTMLInputElement: win.HTMLInputElement,
		HTMLTextAreaElement: win.HTMLTextAreaElement,
		HTMLSelectElement: win.HTMLSelectElement,
		Event: win.Event,
		KeyboardEvent: win.KeyboardEvent ?? win.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
	};

	for (const [key, value] of Object.entries(patchGlobals)) {
		previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			configurable: true,
			writable: true,
			value,
		});
	}

	const { createRoot } = await import("react-dom/client");
	const host = doc.getElementById("root")!;
	const root = createRoot(host);

	await act(async () => {
		root.render(
			React.createElement(I18nProvider, {
				initialLocale: locale,
				children: React.createElement(MissionStudio, props),
			}),
		);
	});

	cleanupDom = async () => {
		await act(async () => {
			root.unmount();
		});
		for (const [key, descriptor] of previousGlobals) {
			if (descriptor) {
				Object.defineProperty(globalThis, key, descriptor);
			} else {
				delete (globalThis as Record<string, unknown>)[key];
			}
		}
	};

	return {
		doc,
		win,
		host,
		async click(el: HTMLElement) {
			await act(async () => {
				el.click();
			});
		},
		async setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
			const proto =
				el.tagName === "TEXTAREA"
					? win.HTMLTextAreaElement.prototype
					: win.HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			if (setter) {
				setter.call(el, value);
			} else {
				el.value = value;
			}
			await act(async () => {
				el.dispatchEvent(new win.Event("input", { bubbles: true }));
				el.dispatchEvent(new win.Event("change", { bubbles: true }));
			});
		},
	};
}

describe("MissionStore atomic persistence in isolated directory", () => {
	test("saves, reads, orders by updatedAt, cleans temp files, and guards invalid IDs", () => {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mission-store-"));
		try {
			const store = createMissionStore(scratch);
			assert.deepEqual(store.listMissions(), []);

			const first: MissionRecord = {
				id: "msn_alpha",
				title: "Alpha Cure Memo",
				objective: "Minimize cure shrinkage stress",
				deliverableType: "technical_memo",
				createdAt: "2026-11-10T08:00:00.000Z",
				updatedAt: "2026-11-10T08:00:00.000Z",
				sourceIds: ["src_paper1"],
				frontier: [
					{
						id: "n_gel",
						nodeId: "n_gel",
						title: "Gel point",
						statement: "Gelation marks infinite network formation.",
						depth: 0,
						dependsOn: [],
						readiness: "verified",
					},
				],
				draftMarkdown: "# Alpha\n\n- Gelation marks network formation [#n_gel].\n",
				prunedOutCount: 5,
			};

			const second: MissionRecord = {
				...first,
				id: "msn_beta",
				title: "Beta Experiment Plan",
				deliverableType: "experiment_plan",
				updatedAt: "2026-11-10T10:00:00.000Z",
			};

			store.saveMission(first);
			store.saveMission(second);

			// Simulate a crash leftover temp file and corrupt sibling file
			fs.writeFileSync(path.join(scratch, "msn_alpha.json.tmp-leftover"), "{partial", "utf-8");
			fs.writeFileSync(path.join(scratch, "corrupt.json"), "{not-valid-json", "utf-8");

			const listed = store.listMissions();
			assert.equal(listed.length, 3);
			assert.match(listed[2]!.title, /无法读取/);
			assert.deepEqual(
				listed.map((m) => m.id),
				["msn_beta", "msn_alpha", "corrupt"],
				"newest updatedAt appears first, and a damaged record has a visible row",
			);

			const loadedAlpha = store.getMission("msn_alpha");
			assert.ok(loadedAlpha);
			assert.equal(loadedAlpha.title, "Alpha Cure Memo");
			assert.equal(loadedAlpha.prunedOutCount, 5);
			assert.equal(loadedAlpha.frontier[0]?.id, "n_gel");

			// Path traversal IDs are rejected
			assert.equal(store.getMission("../escape"), null);
			assert.throws(() =>
				store.saveMission({ ...first, id: "../escape" }),
			);

			const alphaFile = path.join(scratch, "msn_alpha.json");
			const { version: _version, ...legacy } = { ...loadedAlpha, progress: { checked: 1 } };
			fs.writeFileSync(alphaFile, JSON.stringify(legacy), "utf-8");
			assert.equal(store.deleteMission("msn_alpha"), true);
			const { trashedAt, ...trashedOnDisk } = JSON.parse(fs.readFileSync(alphaFile, "utf-8"));
			assert.equal(new Date(trashedAt).toISOString(), trashedAt);
			assert.deepEqual(trashedOnDisk, legacy);
			assert.deepEqual(store.listMissions().map((m) => m.id), ["msn_beta", "corrupt"]);
			assert.deepEqual(store.listMissions({ trashed: true }), [{ ...legacy, version: loadedAlpha.version, trashedAt }]);
			assert.deepEqual(store.restoreMission("msn_alpha"), { ...legacy, version: loadedAlpha.version });
			assert.deepEqual(store.listMissions().map((mission) => mission.id), listed.map((mission) => mission.id));
			assert.deepEqual(store.listMissions({ trashed: true }), []);
			assert.deepEqual(JSON.parse(fs.readFileSync(alphaFile, "utf-8")), legacy);

			assert.equal(store.deleteMission("msn_alpha"), true);
			assert.equal(store.purgeMission("msn_alpha"), true);
			assert.equal(store.getMission("msn_alpha"), null);
			assert.equal(fs.existsSync(alphaFile), false);
			assert.equal(
				fs.existsSync(path.join(scratch, "msn_alpha.json.tmp-leftover")),
				false,
				"removeLeftoverTemps cleans up leftover atomic write temp files on purge",
			);
			assert.equal(store.deleteMission("msn_alpha"), false);
		} finally {
			fs.rmSync(scratch, { recursive: true, force: true });
		}
	});
});

describe("Reverse Prerequisite Frontier Pruner (pruneMissionFrontier)", () => {
	test("walks strictly backward from goal conclusions and filters out unrelated clusters, sibling branches, and downstream extensions", () => {
		const nodes: GraphNode[] = [
			makeNode("n_monomer", "环氧基开环收缩", "环氧开环反应伴随摩尔体积净收缩。"),
			makeNode("n_gel", "凝胶点网络锁死", "到达凝胶点后三维交联网络形成，宏观流动停止。", "src_handbook"),
			makeNode("n_stress", "阶梯固化降低残余热应力", "在凝胶点前低温慢速反应可释放体积收缩，显著降低残余热应力。"),
			// Sibling conclusion sharing n_gel but unrelated to stress protocol
			makeNode("n_optical", "高交联折射率漂移", "过早凝胶会导致光学透镜双折射漂移。"),
			// Downstream extension beyond n_stress not asked in objective
			makeNode("n_satellite", "深空热真空寿命认证", "残余热应力决定卫星复合材料十万次冷热循环认证。"),
			// Completely unrelated Bayesian cluster
			makeNode("n_prior", "先验分布归一化", "先验概率密度积分等于一。"),
			makeNode("n_posterior", "贝叶斯后验更新", "后验正比于似然乘以先验。"),
		];

		const chains: GraphChain[] = [
			makeChain("arg_1", ["n_monomer"], "n_gel"),
			makeChain("arg_2", ["n_monomer", "n_gel"], "n_stress"),
			makeChain("arg_3", ["n_gel"], "n_optical"),
			makeChain("arg_4", ["n_stress"], "n_satellite"),
			makeChain("arg_5", ["n_prior"], "n_posterior"),
		];

		const reviewItems: ReviewItem[] = [
			{
				id: "n_monomer",
				name: "环氧基开环收缩",
				statement: nodes[0]!.statement,
				state: "review",
				due: FUTURE_DUE,
				reps: 4,
				lapses: 0,
				stability: 18,
				retrievability: 0.94,
			},
			{
				id: "n_stress",
				name: "阶梯固化降低残余热应力",
				statement: nodes[2]!.statement,
				state: "relearning",
				due: PAST_DUE,
				reps: 2,
				lapses: 1,
				stability: 0.8,
				retrievability: 0.55,
			},
		];

		const result = pruneMissionFrontier({
			objective: "设计一套降低环氧树脂残余热应力的阶梯固化工艺方案",
			nodes,
			chains,
			reviewItems,
			fileSources: { src_handbook: "G:\\materials\\epoxy-cure-handbook.pdf" },
			nowMs: NOW_MS,
		});

		assert.deepEqual(result.matchedGoalNodeIds, ["n_stress"]);
		assert.equal(result.totalGraphNodeCount, 7);
		assert.equal(result.prunedOutCount, 4, "4 unrelated/sibling/downstream nodes pruned out");
		assert.deepEqual(
			result.frontier.map((f) => f.id),
			["n_monomer", "n_gel", "n_stress"],
			"ordered topologically from foundational depth 0 to conclusion depth 2",
		);

		const byId = new Map(result.frontier.map((f) => [f.id, f]));
		assert.equal(byId.get("n_monomer")?.depth, 0);
		assert.equal(byId.get("n_monomer")?.readiness, "verified");

		assert.equal(byId.get("n_gel")?.depth, 1);
		assert.deepEqual(byId.get("n_gel")?.dependsOn, ["n_monomer"]);
		assert.equal(
			byId.get("n_gel")?.readiness,
			"unverified_source",
			"src_* only provenance stays marked unverified_source",
		);
		assert.equal(byId.get("n_gel")?.sourceRef?.label, "epoxy-cure-handbook");

		assert.equal(byId.get("n_stress")?.depth, 2);
		assert.equal(
			byId.get("n_stress")?.readiness,
			"due_or_weak",
			"past-due relearning FSRS card is flagged due_or_weak",
		);
	});

	test("produces deterministic missing_gap checkpoints when objective has zero graph matches", () => {
		const unrelatedNodes = [makeNode("n_sql", "B-Tree Index", "B-Tree keeps leaf pages balanced.")];
		const res = pruneMissionFrontier({
			objective: "推导高分子粘弹性松弛模量；建立冷却速率热应力积分边界",
			nodes: unrelatedNodes,
			chains: [],
			nowMs: NOW_MS,
		});
		assert.equal(res.prunedOutCount, 1);
		assert.equal(res.matchedGoalNodeIds.length, 0);
		assert.equal(res.frontier.length, 2);
		assert.equal(res.frontier[0]?.readiness, "missing_gap");
		assert.equal(res.frontier[1]?.dependsOn[0], res.frontier[0]?.id);
	});
});

describe("Live Claim-to-Graph Grounding Analyzer & Markdown Exporter", () => {
	const frontier: MissionFrontierItem[] = [
		{
			id: "n_verified",
			nodeId: "n_verified",
			title: "开环体积收缩",
			statement: "环氧开环形成共价键时伴随净体积收缩。",
			depth: 0,
			dependsOn: [],
			readiness: "verified",
		},
		{
			id: "n_external",
			nodeId: "n_external",
			title: "升温速率经验上限",
			statement: "手册建议厚制件升温速率不超过 1.5 °C/min。",
			depth: 1,
			dependsOn: ["n_verified"],
			readiness: "unverified_source",
			sourceRef: {
				sourceId: "src_manual",
				filePath: "G:\\docs\\process-manual.pdf",
				page: 14,
				label: "process-manual · p.14",
			},
		},
		{
			id: "frontier_conflict",
			nodeId: "n_disputed",
			title: "高温骤冷增韧假说",
			statement: "骤冷可在界面形成残余压应力增韧。",
			depth: 1,
			dependsOn: ["n_verified"],
			readiness: "verified",
		},
	];

	const graphNodes: GraphNode[] = [
		makeNode("n_verified", "开环体积收缩", "环氧开环形成共价键时伴随净体积收缩。"),
		makeNode("n_external", "升温速率经验上限", "手册建议厚制件升温速率不超过 1.5 °C/min。", "src_manual"),
		makeNode("n_disputed", "高温骤冷增韧假说", "骤冷可在界面形成残余压应力增韧。"),
	];

	const draft = [
		"# 低应力阶梯固化技术备忘录",
		"",
		"## 1. 工艺依据",
		"- 凝胶前低温保温能够提前释放环氧基开环引起的摩尔体积收缩 [#n_verified]。",
		"- 厚截面层合板升温速率控制在 1.5 °C/min 以内以抑制温差梯度 [#n_external]。",
		"- 脱模阶段直接采用液氮骤冷可提升层间断裂韧性 35% [#frontier_conflict]。",
		"",
		"添加 12 wt% 纳米二氧化硅填料不会改变树脂体系在 80 °C 下的流变粘度窗口。",
		"",
		"是否需要补充 DSC 等温扫描？",
	].join("\n");

	test("classifies verified, unverified, disputed, and unanchored claims accurately while ignoring headings and questions", () => {
		const report = analyzeDeliverableGrounding(draft, frontier, graphNodes, {
			n_disputed: { status: "disputed", note: "Contradicted by micro-crack acoustic emission data." },
		});

		assert.equal(report.verifiedClaims, 1);
		assert.equal(report.unverifiedClaims, 1);
		assert.equal(report.disputedClaims, 1);
		assert.equal(report.unanchoredClaims, 1);
		assert.equal(report.totalClaims, 4);
		assert.equal(report.frontierTotalCount, 3);
		assert.equal(
			report.frontierClearedCount,
			1,
			"frontier_conflict is downgraded by disputed epistemic state, leaving 1 cleared",
		);

		assert.deepEqual(
			report.claims.map((c) => c.status),
			["verified", "unverified", "disputed", "unanchored"],
		);

		const exportedZh = exportGroundedDeliverableMarkdown(draft, frontier, {
			locale: "zh-CN",
			graphNodes,
			epistemicStates: { n_disputed: "disputed" },
		});
		assert.match(exportedZh, /## 溯源与核验附录 \(Provenance & Verification Appendix\)/);
		assert.match(exportedZh, /\| 1 \| `\[#n_verified\]` \|/);
		assert.match(exportedZh, /process-manual · p\.14/);
		assert.match(exportedZh, /存在冲突 \(Disputed\)/);
		assert.match(exportedZh, /纳米二氧化硅填料/);

		const exportedEn = exportGroundedDeliverableMarkdown(draft, frontier, {
			locale: "en",
			graphNodes,
			epistemicStates: { n_disputed: "disputed" },
		});
		assert.match(exportedEn, /## Provenance & Verification Appendix/);
		assert.match(exportedEn, /1 verified · 1 unverified source · 1 disputed · 1 unanchored/);
	});
});

describe("Server API routes (/api/missions, /api/missions/[id], /api/missions/[id]/prune)", () => {
	test("creates, lists, patches draft/frontier, re-prunes on graph growth, and deletes missions", async () => {
		// Seed isolated test LH_DATA_DIR graph store
		stores.graphStore.appendNode(
			makeNode("n_cure_a", "交联密度增长", "交联密度随转化率上升而提升玻璃化转变温度 Tg。"),
		);
		stores.graphStore.appendNode(
			makeNode("n_unrelated_lang", "法语连诵规则", "辅音词尾遇元音词首发生连诵。"),
		);

		const postRes = await missionsRoute.POST(
			new Request("http://localhost/api/missions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title: "Tg 与交联密度验证方案",
					objective: "验证环氧交联密度对玻璃化转变温度 Tg 的定量影响",
					deliverableType: "experiment_plan",
					synthesizeGaps: false,
				}),
			}),
		);
		assert.equal(postRes.status, 201);
		const createdBody = (await postRes.json()) as {
			mission: MissionRecord;
			prunedOutCount: number;
		};
		assert.equal(createdBody.mission.title, "Tg 与交联密度验证方案");
		assert.ok(createdBody.mission.frontier.some((f) => f.id === "n_cure_a"));
		assert.ok(
			!createdBody.mission.frontier.some((f) => f.id === "n_unrelated_lang"),
			"unrelated language node was pruned out",
		);
		assert.ok(createdBody.prunedOutCount >= 1);

		const missionId = createdBody.mission.id;

		// GET /api/missions
		const listRes = await missionsRoute.GET(new Request("http://localhost/api/missions"));
		assert.equal(listRes.status, 200);
		const listBody = (await listRes.json()) as MissionOverviewData;
		assert.ok(listBody.missions.some((m) => m.id === missionId));
		assert.ok(listBody.availableNodes.some((n) => n.id === "n_cure_a"));

		// PATCH /api/missions/[id]
		const patchRes = await missionIdRoute.PATCH(
			new Request(`http://localhost/api/missions/${missionId}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					draftMarkdown: "# 验证方案\n\n- 交联密度提高使链段受限从而抬升 Tg [#n_cure_a]。\n",
				}),
			}),
			{ params: Promise.resolve({ id: missionId }) },
		);
		assert.equal(patchRes.status, 200);
		const patchedBody = (await patchRes.json()) as { mission: MissionRecord };
		assert.match(patchedBody.mission.draftMarkdown, /\[#n_cure_a\]/);

		// Add an upstream premise to graph and POST /api/missions/[id]/prune
		stores.graphStore.appendNode(
			makeNode("n_free_vol", "自由体积分数收缩", "交联点增加压缩高分子链端自由体积。"),
		);
		stores.graphStore.appendChain(
			makeChain("arg_cure_chain", ["n_free_vol"], "n_cure_a"),
		);

		const pruneRes = await missionPruneRoute.POST(
			new Request(`http://localhost/api/missions/${missionId}/prune`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ synthesizeGaps: false }),
			}),
			{ params: Promise.resolve({ id: missionId }) },
		);
		assert.equal(pruneRes.status, 200);
		const prunedBody = (await pruneRes.json()) as { mission: MissionRecord };
		assert.deepEqual(
			prunedBody.mission.frontier.filter((f) => Boolean(f.nodeId)).map((f) => f.id),
			["n_free_vol", "n_cure_a"],
			"re-pruning discovers newly added upstream premise n_free_vol",
		);

		// DELETE /api/missions/[id]
		const delRes = await missionIdRoute.DELETE(
			new Request(`http://localhost/api/missions/${missionId}`, { method: "DELETE" }),
			{ params: Promise.resolve({ id: missionId }) },
		);
		assert.equal(delRes.status, 200);

		const getAfterDel = await missionIdRoute.GET(
			new Request(`http://localhost/api/missions/${missionId}`),
			{ params: Promise.resolve({ id: missionId }) },
		);
		assert.equal(getAfterDel.status, 404);
		const overview = await missionsRoute.GET(new Request("http://localhost/api/missions"));
		assert.equal((await overview.json() as MissionOverviewData).missions.some((m) => m.id === missionId), false);
		const trash = await missionsRoute.GET(new Request("http://localhost/api/missions?scope=trash"));
		assert.equal((await trash.json() as MissionOverviewData).missions.some((m) => m.id === missionId), true);
		const restored = await missionRestoreRoute.POST(
			new Request(`http://localhost/api/missions/${missionId}/restore`, { method: "POST" }),
			{ params: Promise.resolve({ id: missionId }) },
		);
		assert.equal(restored.status, 200);
		assert.deepEqual(await restored.json(), { mission: prunedBody.mission });
	});
});

test("the Claude Code adapter supplies JSON prerequisites to the mission route and returns parse errors", async t => {
	const models = piModels(), previous = models.getProvider("claude-code")!;
	t.after(() => { models.setProvider(previous); });
	t.mock.method(stores.settingsStore, "readSettings", () => ({ models: { strong: { model: { provider: "claude-code", id: "haiku" } } } }));
	// Prerequisites are synthesized only when fewer than two graph propositions match the
	// objective. Earlier tests in this file leave propositions behind, and a machine with a
	// local embedding service would match them, so this test starts from an empty graph.
	t.mock.method(stores.graphStore, "readNodes", () => []);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mission-claude-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const scenario = path.join(dir, "scenario.jsonl");
	const fixture = fs.readFileSync(new URL("./fixtures/claude-code/text.jsonl", import.meta.url), "utf8");
	const executable = fileURLToPath(new URL("./fixtures/claude-code/fake-claude.mjs", import.meta.url));
	models.setProvider(createClaudeCodeProvider(createClaudeCodeStreamFunction((args, options) => spawn(process.execPath, [executable, ...args], {
		cwd: options.cwd,
		env: { ...options.env, FAKE_CLAUDE_SCENARIO: scenario },
		stdio: ["pipe", "pipe", "pipe", "ipc"],
	}) as ChildProcessWithoutNullStreams)));
	const create = (objective: string) => missionsRoute.POST(new Request("http://fixture/api/missions", { method: "POST", body: JSON.stringify({ objective }) }));
	const reply = (text: string) => fs.writeFileSync(scenario, fixture.replaceAll("hello there", () => JSON.stringify(text).slice(1, -1)));
	reply(JSON.stringify([{ title: "辨识维希响应系数", statement: "测量每个输入方向的独立响应系数。" }]));
	const response = await create("辨识维希样品的独立响应");
	assert.equal(response.status, 201);
	const saved = await response.json();
	assert.ok(saved.mission.frontier.some((entry: MissionFrontierItem) => entry.title === "辨识维希响应系数"), JSON.stringify(saved));
	reply("Invalid fixture JSON");
	const failed = await (await create("辨识湍流跃迁条件")).json();
	assert.ok(failed.analysisErrors?.some((message: string) => /JSON|Unexpected token/.test(message)), JSON.stringify(failed));
});

test("a damaged mastery ledger reaches the existing studio and all mission write routes without rewriting it", async t => {
	const created = await missionsRoute.POST(new Request("http://fixture/api/missions", {
		method: "POST", body: JSON.stringify({ objective: "保留以前的任务", synthesizeGaps: false }),
	}));
	assert.equal(created.status, 201);
	const existing = (await created.json()).mission as MissionRecord;
	const data = process.env.LH_DATA_DIR!;
	const file = path.join(data, "graph", "epistemic.jsonl");
	const previous = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
	t.after(() => { if (previous) fs.writeFileSync(file, previous); else fs.rmSync(file, { force: true }); });
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ id: "legacy-mastered-proposition", state: "verified" }) + "\n");
	const previousOverview = await (await missionsRoute.GET(new Request("http://fixture/api/missions"))).json();
	assert.equal(previousOverview.epistemicStates["legacy-mastered-proposition"].status, "verified");
	const damaged = '{"broken":';
	fs.writeFileSync(file, damaged);
	const response = await missionsRoute.GET(new Request("http://fixture/api/missions"));
	assert.equal(response.status, 200);
	const overview = await response.json();
	assert.match(overview.epistemicError, /epistemic\.jsonl.*Line 1/i);
	assert.ok(overview.missions.some((mission: MissionRecord) => mission.id === existing.id));
	const params = { params: Promise.resolve({ id: existing.id }) };
	const url = `http://fixture/api/missions/${existing.id}`;
	for (const attempt of [
		missionsRoute.POST(new Request("http://fixture/api/missions", { method: "POST", body: JSON.stringify({ objective: "新任务" }) })),
		missionIdRoute.PATCH(new Request(url, { method: "PATCH", body: JSON.stringify({ draftMarkdown: "不能覆盖原稿" }) }), params),
		missionPruneRoute.POST(new Request(`${url}/prune`, { method: "POST", body: "{}" }), params),
	]) {
		const failure = await attempt;
		assert.equal(failure.status, 500);
		assert.deepEqual(await failure.json(), { error: overview.epistemicError });
	}
	assert.equal(fs.readFileSync(file, "utf8"), damaged);
	const detail = await (await missionIdRoute.GET(new Request(url), params)).json();
	assert.deepEqual(detail.mission, existing);
	assert.equal(detail.epistemicError, overview.epistemicError);
	const ui = await mountStudio({ initialData: overview, initialMissionId: existing.id,
		fetcher: async () => Response.json({ missions: [] }),
	});
	assert.match(ui.host.querySelector('[role="alert"]')?.textContent ?? "", /掌握记录读取失败：.*epistemic\.jsonl/);
	assert.ok(ui.host.querySelector('[data-testid="deliverable-markdown-editor"]'));
	assert.equal(ui.host.querySelector('[data-testid="grounding-audit-strip"]'), null);
});

describe("MissionStudio 3-pane Orienteering UI (zh-CN & en)", () => {
	const sampleMission: MissionRecord = {
		id: "msn_ui_1",
		title: "环氧低应力阶梯固化备忘",
		objective: "建立凝胶前体积松弛与升温速率控制规范",
		deliverableType: "technical_memo",
		createdAt: "2026-11-10T08:00:00.000Z",
		updatedAt: "2026-11-10T09:00:00.000Z",
		sourceIds: ["src_book"],
		prunedOutCount: 9,
		frontier: [
			{
				id: "n_gel_ok",
				nodeId: "n_gel_ok",
				title: "凝胶点体积松弛",
				statement: "凝胶前体系保持粘流态，可通过流动松弛消解收缩应力。",
				depth: 0,
				dependsOn: [],
				readiness: "verified",
			},
			{
				id: "n_rate_ext",
				nodeId: "n_rate_ext",
				title: "升温梯度上限",
				statement: "厚壁浇注体升温速率不宜超过 2 °C/min。",
				depth: 1,
				dependsOn: ["n_gel_ok"],
				readiness: "unverified_source",
				sourceRef: {
					sourceId: "src_book",
					filePath: "G:\\library\\cure-handbook.pdf",
					page: 27,
					label: "cure-handbook · p.27",
				},
			},
		],
		draftMarkdown:
			"# 阶梯固化规范\n\n- 凝胶前粘流态可充分释放化学收缩应力 [#n_gel_ok]。\n",
	};

	const overviewData: MissionOverviewData = {
		missions: [sampleMission],
		availableNodes: [
			makeNode("n_gel_ok", "凝胶点体积松弛", "凝胶前体系保持粘流态，可通过流动松弛消解收缩应力。"),
			makeNode("n_rate_ext", "升温梯度上限", "厚壁浇注体升温速率不宜超过 2 °C/min。", "src_book"),
		],
		availableSources: [
			{
				id: "src_book",
				filePath: "G:\\library\\cure-handbook.pdf",
				label: "cure-handbook",
				origin: "library",
			},
		],
		epistemicStates: {
			n_gel_ok: { nodeId: "n_gel_ok", status: "verified", stable: true, verified: true },
			n_rate_ext: { nodeId: "n_rate_ext", status: "unverified_source", stable: false, verified: false },
		},
	};

	test("renders zh-CN 3-pane studio, inserts citations, updates live grounding counts, previews sources, and exports Markdown", async () => {
		const patchedPayloads: unknown[] = [];
		const previewedSources: MissionSourceRef[] = [];
		const exportedPayloads: string[] = [];

		const mockFetch: typeof fetch = async (_input, init) => {
			if (init?.method === "PATCH") {
				const parsed = JSON.parse(String(init.body));
				patchedPayloads.push(parsed);
				return new Response(
					JSON.stringify({
						mission: { ...sampleMission, ...parsed },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(JSON.stringify(overviewData), { status: 200 });
		};

		const ui = await mountStudio(
			{
				initialData: overviewData,
				fetcher: mockFetch,
				onPreviewSource: (ref) => previewedSources.push(ref),
				onExportMarkdown: (md) => exportedPayloads.push(md),
			},
			"zh-CN",
		);

		assert.match(ui.host.textContent ?? "", /目标拆解与写作/);
		assert.match(
			ui.host.querySelector('[data-testid="pruned-out-banner"]')?.textContent ?? "",
			/已跳过 9 个与当前目标无关的旁支知识点/,
		);
		assert.match(
			ui.host.querySelector('[data-testid="count-verified"]')?.textContent ?? "",
			/已确认 1/,
		);
		assert.match(
			ui.host.querySelector('[data-testid="count-unverified"]')?.textContent ?? "",
			/来自资料·待确认 0/,
		);

		// Trigger source preview button on checkpoint #2
		const previewBtn = ui.host.querySelector<HTMLButtonElement>(
			'[data-testid="preview-source-n_rate_ext"]',
		);
		assert.ok(previewBtn, "source preview button rendered");
		await ui.click(previewBtn);
		assert.equal(previewedSources.length, 1);
		assert.equal(previewedSources[0]?.page, 27);

		// Insert citation [#n_rate_ext] via 1-click frontier button
		const citeBtn = ui.host.querySelector<HTMLButtonElement>(
			'[data-testid="cite-frontier-n_rate_ext"]',
		);
		assert.ok(citeBtn);
		await ui.click(citeBtn);

		const editor = ui.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="deliverable-markdown-editor"]',
		)!;
		assert.match(editor.value, /\[#n_rate_ext\]/);
		assert.match(
			ui.host.querySelector('[data-testid="count-unverified"]')?.textContent ?? "",
			/来自资料·待确认 1/,
			"citing an unverified_source node immediately flags unverified claim count",
		);

		// Edit draft to add an unanchored assertion paragraph
		await ui.setInputValue(
			editor,
			`${editor.value}\n后固化阶段直接升温至 210 °C 保温四小时即可完全消除所有微裂纹隐患。\n`,
		);
		assert.match(
			ui.host.querySelector('[data-testid="count-unanchored"]')?.textContent ?? "",
			/未标依据 1/,
		);

		// Export grounded Markdown with provenance appendix
		const exportBtn = ui.host.querySelector<HTMLButtonElement>(
			'[data-testid="export-grounded-markdown-btn"]',
		)!;
		await ui.click(exportBtn);
		assert.equal(exportedPayloads.length, 1);
		assert.match(exportedPayloads[0]!, /溯源与核验附录/);
		assert.ok(ui.host.querySelector('[data-testid="exported-markdown-preview"]'));
	});

	test("renders English locale and delegates renderMicroLab / renderFeynman / renderArena workbench slots cleanly", async () => {
		const ui = await mountStudio(
			{
				initialData: overviewData,
				renderMicroLab: ({ item }) =>
					React.createElement("div", { "data-testid": "custom-microlab-slot" }, `Lab:${item.id}`),
				renderFeynman: ({ item }) =>
					React.createElement("div", { "data-testid": "custom-feynman-slot" }, `Feynman:${item.id}`),
				renderArena: ({ item }) =>
					React.createElement("div", { "data-testid": "custom-arena-slot" }, `Arena:${item.id}`),
			},
			"en",
		);

		assert.match(ui.host.textContent ?? "", /Mission Synthesis Studio/);
		assert.match(
			ui.host.querySelector('[data-testid="pruned-out-banner"]')?.textContent ?? "",
			/Filtered out 9 unrelated branch propositions/,
		);

		await ui.click(
			ui.host.querySelector<HTMLButtonElement>('[data-testid="workbench-mode-microlab"]')!,
		);
		assert.equal(
			ui.host.querySelector('[data-testid="custom-microlab-slot"]')?.textContent,
			"Lab:n_gel_ok",
		);

		await ui.click(
			ui.host.querySelector<HTMLButtonElement>('[data-testid="workbench-mode-feynman"]')!,
		);
		assert.equal(
			ui.host.querySelector('[data-testid="custom-feynman-slot"]')?.textContent,
			"Feynman:n_gel_ok",
		);

		await ui.click(
			ui.host.querySelector<HTMLButtonElement>('[data-testid="workbench-mode-arena"]')!,
		);
		assert.equal(
			ui.host.querySelector('[data-testid="custom-arena-slot"]')?.textContent,
			"Arena:n_gel_ok",
		);
	});

	test("renames a mission and restores or permanently deletes it from the recycle bin", async () => {
		let mission = sampleMission;
		let trashed = false;
		let purged = false;
		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("?scope=trash")) {
				return Response.json({ missions: trashed && !purged ? [mission] : [] });
			}
			if (init?.method === "PATCH") {
				mission = { ...mission, ...JSON.parse(String(init.body)) };
				return Response.json({ mission });
			}
			if (url.endsWith("/restore")) {
				trashed = false;
				return Response.json({ mission });
			}
			assert.equal(init?.method, "DELETE");
			trashed = true;
			purged = url.endsWith("?purge=1");
			return Response.json({ ok: true });
		};
		const ui = await mountStudio({ initialData: overviewData, fetcher: mockFetch });
		const confirmations: string[] = [];
		let confirmed = false;
		const previousConfirm = ui.win.confirm;
		ui.win.confirm = (message) => {
			confirmations.push(message ?? "");
			return confirmed;
		};
		try {
			const button = (text: string) => [...ui.host.querySelectorAll("button")].find((b) => b.textContent === text)!;
			const deleteButton = () => ui.host.querySelector<HTMLButtonElement>('button[aria-label="删除当前目标"]')!;
			const selector = () => ui.host.querySelector<HTMLSelectElement>('[data-testid="mission-selector"]');

			await ui.click(ui.host.querySelector<HTMLButtonElement>('button[aria-label="改名"]')!);
			const renameInput = ui.host.querySelector<HTMLInputElement>('input[aria-label="改名"]')!;
			await ui.setInputValue(renameInput, "更名后的目标");
			await act(async () => {
				renameInput.closest("form")!.dispatchEvent(new ui.win.Event("submit", { bubbles: true, cancelable: true }));
			});
			assert.match(selector()?.textContent ?? "", /更名后的目标/);

			const editor = ui.host.querySelector<HTMLTextAreaElement>('[data-testid="deliverable-markdown-editor"]')!;
			await ui.setInputValue(editor, "abc");
			await ui.click(deleteButton());
			assert.deepEqual(confirmations, []);
			assert.equal(selector(), null);
			await ui.click(button("回收站（1）"));
			assert.match(ui.host.textContent ?? "", /更名后的目标/);
			await ui.click(button("恢复"));
			assert.equal(selector()?.value, sampleMission.id);
			assert.equal(ui.host.querySelector<HTMLTextAreaElement>('[data-testid="deliverable-markdown-editor"]')?.value, "abc");
			assert.deepEqual(confirmations, []);

			await ui.click(deleteButton());
			await ui.click(button("回收站（1）"));
			await ui.click(button("彻底删除"));
			assert.deepEqual(confirmations, ["彻底删除这个目标？删了就找不回来了。"]);
			assert.equal(purged, false);
			confirmed = true;
			await ui.click(button("彻底删除"));
			assert.equal(confirmations.length, 2);
			assert.equal(purged, true);
			assert.match(ui.host.textContent ?? "", /回收站（0）/);
		} finally {
			ui.win.confirm = previousConfirm;
		}
	});

	test("supports inline New Mission creation flow and mobile tab switching", async () => {
		const createdMission: MissionRecord = {
			...sampleMission,
			id: "msn_created_inline",
			title: "",
			objective: "",
			deliverableType: "experiment_plan",
		};
		const mockFetch: typeof fetch = async (_input, init) => {
			if (init?.method === "POST") {
				assert.equal(JSON.parse(String(init.body)).objective, "");
				return new Response(
					JSON.stringify({ mission: createdMission, prunedOutCount: 2 }),
					{ status: 201, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ ...overviewData, missions: [] }), { status: 200 });
		};

		const ui = await mountStudio(
			{
				initialData: { ...overviewData, missions: [] },
				fetcher: mockFetch,
			},
			"en",
		);

		assert.ok(
			ui.host.querySelector('[data-testid="new-mission-composer"]'),
			"empty mission list opens inline composer automatically without modals",
		);

		const objTextarea = ui.host.querySelector<HTMLTextAreaElement>(
			'[data-testid="new-mission-objective"]',
		)!;
		assert.equal(objTextarea.hasAttribute("required"), false);

		const submitBtn = ui.host.querySelector<HTMLButtonElement>(
			'[data-testid="create-mission-submit"]',
		)!;
		assert.equal(submitBtn.disabled, false);
		await act(async () => {
			ui.host
				.querySelector("form")!
				.dispatchEvent(new ui.win.Event("submit", { bubbles: true, cancelable: true }));
		});

		assert.equal(
			ui.host.querySelector<HTMLSelectElement>('[data-testid="mission-selector"]')?.value,
			"msn_created_inline",
		);
		assert.match(ui.host.querySelector('[data-testid="mission-selector"]')?.textContent ?? "", /Untitled Mission/);

		// Mobile tab switching updates aria-selected cleanly
		const tabDeliverable = ui.host.querySelector<HTMLButtonElement>(
			'[data-testid="mobile-tab-deliverable"]',
		)!;
		await ui.click(tabDeliverable);
		assert.equal(tabDeliverable.getAttribute("aria-selected"), "true");
	});
});
