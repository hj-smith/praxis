import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import React, { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { createCanvas } from "@napi-rs/canvas";

import { PATHS } from "../config.ts";
import type { ArtifactPartProps, IllustrateItem } from "../src/core";
import { createIllustrateTool } from "../src/agent/tools/illustrate.ts";
import {
	cachedVisualAid,
	condenseVisualAidContext,
	illustrationAssetResponse,
	generateEducationalImage,
	generateVisualAid,
	illustrateResponse,
	searchEducationalFigures,
} from "../src/server/illustrate.ts";
import { POST as illustratePost } from "../app/api/illustrate/route.ts";
import { GET as illustrateAssetGet } from "../app/api/illustrate/[id]/route.ts";
import { I18nProvider } from "../lib/i18n/provider.tsx";
import { IllustrateArtifactCard } from "../components/artifacts/illustrate-card.tsx";
import { clearVisualAidCacheForTests, VisualAidControls } from "../components/visual-aid-panel.tsx";
import { QuestionDock } from "../components/question-dock.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";

(globalThis as Record<string, unknown>).React = React;

// 1x1 valid transparent PNG bytes
const TINY_PNG_BYTES = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
const TINY_PNG_B64 = TINY_PNG_BYTES.toString("base64");

describe("Server: Magpie Image Generation, Fallback, & Asset Route", () => {
	it("accepts one-character prompt and caption through the illustration API", async () => {
		const response = await illustrateResponse(new Request("http://fixture/api/illustrate", {
			method: "POST", body: JSON.stringify({ mode: "generate", promptOrQuery: "画", caption: "图" }),
		}), {
			magpieBaseUrl: "http://127.0.0.1:3425/v1",
			fetchImpl: async (input, init) => {
				if (String(input).endsWith("/models")) {
					return Response.json({ data: [{ id: "codex/gpt-image-2", modalities: { output: ["image"] } }] });
				}
				assert.equal(JSON.parse(String(init?.body)).prompt, "画");
				return Response.json({ model: "codex/gpt-image-2", data: [{ b64_json: TINY_PNG_B64, mime_type: "image/png" }] });
			},
		});
		assert.equal(response.status, 200);
		assert.equal((await response.json()).items[0].caption, "图");
	});

	it("discovers image model from /models, persists atomically to PATHS.illustrations, and serves binary via GET /api/illustrate/[id]", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/models")) {
				return Response.json({ data: [{ id: "codex/gpt-image-2", modalities: { output: ["image"] } }] });
			}
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, body });
			return Response.json({
				model: "codex/gpt-image-2",
				data: [
					{
						b64_json: TINY_PNG_B64,
						mime_type: "image/png",
					},
				],
			});
		};

		const item = await generateEducationalImage(
			{
				prompt: "Clean schematic diagram of epoxide ring opening with primary amine",
				caption: "环氧基与伯胺开环加成示意图",
			},
			{
				fetchImpl: mockFetch,
				magpieBaseUrl: "http://127.0.0.1:3425/v1",
			},
		);

		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, "http://127.0.0.1:3425/v1/images/generations");
		assert.equal(calls[0]!.body.model, "codex/gpt-image-2");
		assert.equal(item.mode, "generate");
		assert.equal(item.modelUsed, "codex/gpt-image-2");
		assert.equal(item.sourceLabel, "GPT Image 2");
		assert.equal(item.imageUrl, `/api/illustrate/${item.id}`);

		assert.ok(existsSync(path.join(PATHS.illustrations, `${item.id}.png`)));
		assert.ok(existsSync(path.join(PATHS.illustrations, `${item.id}.json`)));

		const assetRes = await illustrateAssetGet(new Request(`http://localhost/api/illustrate/${item.id}`), {
			params: Promise.resolve({ id: item.id }),
		});
		assert.equal(assetRes.status, 200);
		assert.equal(assetRes.headers.get("Content-Type"), "image/png");
		assert.equal(assetRes.headers.get("X-Content-Type-Options"), "nosniff");
		const servedBytes = Buffer.from(await assetRes.arrayBuffer());
		assert.deepEqual(servedBytes, TINY_PNG_BYTES);

		const traversalRes = await illustrateAssetGet(new Request("http://localhost/api/illustrate/..%2Fsecret"), {
			params: Promise.resolve({ id: "../secret" }),
		});
		assert.equal(traversalRes.status, 404);
	});

	it("uses the configured model-services OpenAI-compatible gateway in auto mode when env is absent and drops removed fallback models", async () => {
		const prevEnv = process.env.LH_MAGPIE_BASE_URL;
		const prevDefault = process.env.LH_DEFAULT_GATEWAY_URL;
		delete process.env.LH_MAGPIE_BASE_URL;
		delete process.env.LH_DEFAULT_GATEWAY_URL;
		try {
			const calls: Array<{ url: string; model: string }> = [];
			const mockFetch: typeof fetch = async (input, init) => {
				if (String(input).endsWith("/models")) {
					return Response.json({ data: [{ id: "codex/gpt-image-2", modalities: { output: ["image"] } }] });
				}
				const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
				calls.push({ url: String(input), model: body.model });
				return Response.json({
					model: body.model,
					data: [{ b64_json: TINY_PNG_B64, mime_type: "image/png" }],
				});
			};
			const item = await generateEducationalImage(
				{ prompt: "Carnot cycle PV diagram", caption: "Carnot cycle pressure-volume schematic" },
				{
					fetchImpl: mockFetch,
					readSettings: () => ({
						version: 1,
						customProvider: { baseUrl: "http://127.0.0.1:3425/v1", authMode: "keyless" },
					}),
				},
			);
			assert.deepEqual(calls, [{ url: "http://127.0.0.1:3425/v1/images/generations", model: "codex/gpt-image-2" }]);
			assert.equal(item.modelUsed, "codex/gpt-image-2");
			assert.ok(existsSync(path.join(PATHS.illustrations, `${item.id}.png`)));

			// Removed ai-studio/gemini-3.1-flash-image fallback must not be retried on failure
			const failedModels: string[] = [];
			await assert.rejects(
				generateEducationalImage(
					{ prompt: "Carnot cycle", caption: "Carnot" },
					{
						fetchImpl: async (input, init) => {
							if (String(input).endsWith("/models")) {
								return Response.json({ data: [{ id: "codex/gpt-image-2", modalities: { output: ["image"] } }] });
							}
							const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
							failedModels.push(body.model);
							return new Response("upstream timeout", { status: 504 });
						},
						magpieBaseUrl: "http://127.0.0.1:39117/v1",
					},
				),
			);
			assert.deepEqual(failedModels, ["codex/gpt-image-2"]);
		} finally {
			if (prevEnv !== undefined) process.env.LH_MAGPIE_BASE_URL = prevEnv;
			if (prevDefault !== undefined) process.env.LH_DEFAULT_GATEWAY_URL = prevDefault;
		}
	});

	it("condenses long lesson context for visual-aid generation while preserving the question", () => {
		const longHistory = Array.from({ length: 12 }, (_, i) => `第${i + 1}段历史：${"详细推导过程".repeat(80)}`).join("\n\n");
		const raw = `简述卡诺循环的四个可逆过程。\n\n\`\`\`python\nprint("huge code block")\n\`\`\`\n\n${longHistory}`;
		const condensed = condenseVisualAidContext(raw);
		assert.ok(condensed.startsWith("简述卡诺循环的四个可逆过程。"));
		assert.ok(!condensed.includes("huge code block"));
		assert.ok(condensed.length <= 1800, `condensed length ${condensed.length} should stay <= 1800`);
	});
});

describe("Server: Multi-source Scientific Figure Search & Visual-Aid Endpoint", () => {
	it("ranks Commons, Wikipedia and open-access paper figures, then only serves selected images locally", async () => {
		const requests: URL[] = [];
		const downloads: string[] = [];
		const searchPng = createCanvas(640, 480).toBuffer("image/png");
		let visualCalls = 0;
		const file = (pageid: number, title: string, mime = "image/png") => {
			const url = "https://upload.wikimedia.org/" + title;
			return { pageid, title: "File:" + title, imageinfo: [{
				url, thumburl: url + "?thumb=1", mime,
				descriptionurl: "https://commons.wikimedia.org/wiki/File:" + title,
				extmetadata: {
					ImageDescription: { value: "<p>Epoxide ring opening reaction</p>" },
					Categories: { value: "Mechanisms|Epoxides" },
					Artist: { value: "Example author" },
					LicenseShortName: { value: "CC BY-SA 4.0" },
				},
			}] };
		};
		const mockFetch: typeof fetch = async (input, init) => {
			const url = new URL(String(input));
			requests.push(url);
			assert.match(new Headers(init?.headers).get("User-Agent") ?? "", /^Praxis\//);
			if (url.hostname === "commons.wikimedia.org") {
				return Response.json({ query: { pages: [file(101, "Epoxide_ring_opening.png"), file(102, "Lecture_slides.pdf", "application/pdf")] } });
			}
			if (url.hostname === "zh.wikipedia.org") return Response.json({ query: { pages: [] } });
			if (url.hostname === "en.wikipedia.org") {
				if (url.pathname.includes("/media-list/")) return Response.json({ items: [{
					type: "image", title: "File:Epoxide_article_diagram.png", showInGallery: true,
					caption: { text: "Epoxide is a three-membered cyclic ether" },
				}] });
				const pages = url.searchParams.has("titles")
					? [file(-1, "Epoxide_article_diagram.png")]
					: [{ pageid: 412, title: "Epoxide" }];
				return Response.json({ query: { pages } });
			}
			if (url.pathname.endsWith("/search")) {
				assert.equal(url.searchParams.get("query"), 'CAPTION:"epoxide ring opening" AND OPEN_ACCESS:y');
				return Response.json({ resultList: { result: [{ pmcid: "PMC123", title: "Ring opening in practice" }] } });
			}
			if (url.pathname.endsWith("/PMC123.1.xml")) return new Response(
				'<article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta><permissions>' +
				'<license xlink:href="https://creativecommons.org/licenses/by/4.0/"/></permissions></article-meta></front>' +
				'<body><fig id="f1"><label>Figure 1</label><caption><p>Epoxide ring opening</p></caption>' +
				'<graphic xlink:href="paper-f1.png"/></fig><fig id="f2"><label>Figure 2</label>' +
				'<caption><p>Control solvent blank</p></caption><graphic xlink:href="paper-f2.png"/></fig></body></article>',
			);
			if (url.searchParams.has("list-type")) return new Response(
				"<ListBucketResult><Contents><Key>PMC123.1/paper-f1.png</Key></Contents>" +
				"<Contents><Key>PMC123.1/PMC123.1.xml</Key></Contents></ListBucketResult>",
			);
			if (url.hostname === "export.arxiv.org") return new Response(
				'<feed><entry><id>https://arxiv.org/abs/2501.01234v1</id><title>Epoxide reaction study</title>' +
				'<author><name>Example researcher</name></author></entry></feed>',
			);
			if (url.hostname === "arxiv.org" && url.pathname === "/html/2501.01234v1") return new Response(
				'<html><figure id="f3"><figcaption>Epoxide ring opening</figcaption>' +
				'<img src="2501.01234v1/diagram.png" width="640" height="480" /></figure></html>',
			);
			if (url.hostname === "oaipmh.arxiv.org") return new Response(
				"<record><license>https://creativecommons.org/licenses/by/4.0/</license></record>",
			);
			downloads.push(url.hostname);
			return new Response(new Uint8Array(searchPng), { headers: { "Content-Type": "image/png" } });
		};

		const results = await searchEducationalFigures({ query: "epoxide ring opening", caption: "环氧基开环参考图" }, {
			fetchImpl: mockFetch,
			diagramModelRunner: async ({ userPrompt, image }) => {
				if (!image) return JSON.stringify({
					coreEntity: "epoxide", mechanismOrContext: "ring opening reaction", queryType: "mechanism", queries: ["epoxide ring opening"],
				});
				visualCalls += 1;
				assert.equal(image.mimeType, "image/png");
				const bytes = Buffer.from(image.data, "base64");
				assert.equal(bytes.readUInt32BE(16), 1200);
				assert.equal(bytes.readUInt32BE(20), 800);
				assert.match(userPrompt, /three-membered cyclic ether/);
				assert.match(userPrompt, /Figure 1 · Ring opening in practice/);
				assert.doesNotMatch(userPrompt, /Control solvent blank|Lecture slides/);
				const testScores: Record<string, number[]> = {
					"Europe PMC": [40, 25, 20, 15],
					"Wikimedia Commons": [38, 25, 20, 9],
					"维基百科（英文）": [24, 19, 16, 10],
					arXiv: [39, 25, 0, 12],
				};
				const payload = JSON.parse(userPrompt) as { figures: { id: number; source: string }[] };
				assert.equal(payload.figures.length, 4);
				return JSON.stringify({ scores: payload.figures.map(({ id, source }) => {
					const [accuracy, fit, clarity, sourceScore] = testScores[source]!;
					return { id, accuracy, fit, clarity, source: sourceScore };
				}) });
			},
		});

		const commons = requests.find((url) => url.hostname === "commons.wikimedia.org");
		assert.equal(commons?.searchParams.get("gsrnamespace"), "6");
		assert.equal(commons?.searchParams.get("gsrlimit"), "10");
		assert.deepEqual(results.map(({ sourceLabel }) => sourceLabel), ["Europe PMC", "Wikimedia Commons"]);
		assert.equal(downloads.length, 4);
		assert.equal(visualCalls, 1);
		assert.equal(results[1]!.imageUrl, "/api/illustrate/wiki_101");
		assert.equal(results[1]!.attributionUrl, "https://commons.wikimedia.org/wiki/File:Epoxide_ring_opening.png");
		assert.match(results[1]!.caption, /Epoxide ring opening/i);
		for (const item of results) {
			const asset = illustrationAssetResponse(item.id);
			assert.equal(asset.status, 200);
			assert.deepEqual(Buffer.from(await asset.arrayBuffer()), searchPng);
		}
		const meta = JSON.parse(readFileSync(path.join(PATHS.illustrations, "wiki_101.json"), "utf8"));
		assert.equal(meta.author, "Example author");
		assert.equal(meta.license, "CC BY-SA 4.0");
	});

	it("shares prefetch and click and renders a model-planned computed plot when search yields no reference", async () => {
		let planned = 0;
		const req = { kind: "search", text: "How does damped harmonic oscillator amplitude decay with time?", locale: "en" } as const;
		const opts = { fetchImpl: async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			if (url.hostname === "export.arxiv.org") return new Response("<feed/>");
			if (url.hostname === "www.ebi.ac.uk") return Response.json({ resultList: { result: [] } });
			return Response.json({ query: { pages: [] } });
		}, diagramModelRunner: async () => {
			planned += 1;
			return JSON.stringify({
				coreEntity: "damped harmonic oscillator",
				mechanismOrContext: "exponential envelope decay",
				queryType: "data",
				queries: [],
				fallback: {
					kind: "plot",
					caption: "Damped oscillation and exponential envelope.",
					plot: {
						x: { label: "Time t (s)", min: 0, max: 10 },
						y: { label: "Displacement x(t)" },
						series: [{ label: "Damped oscillation", expr: "exp(-g*x)*cos(w*x)", params: { g: 0.25, w: 3.14159 } }],
					},
				},
			});
		} };
		const prefetch = cachedVisualAid(req, opts);
		assert.equal(cachedVisualAid(req, opts), prefetch);
		const first = await prefetch;
		assert.equal(first.items?.length, 1);
		assert.equal(first.items?.[0]?.sourceLabel, "Computed plot");
		assert.equal(first.fallbackUsed, true);
		const image = illustrationAssetResponse(first.items![0]!.id);
		assert.equal(image.status, 200);
		assert.equal(image.headers.get("Content-Type"), "image/png");
		assert.ok((await image.arrayBuffer()).byteLength > 1000);
		assert.deepEqual(await cachedVisualAid(req, opts), first);
		assert.equal(planned, 1);
		const events = readFileSync(path.join(PATHS.illustrations, "search-log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(events.filter((row) => row.question === req.text.slice(0, 80)).length, 1);
	});

	it("renders model-planned SMILES structures and reuses the concept SVG diagram generator for non-plot questions", async () => {
		const emptyFetch: typeof fetch = async (input) => {
			const url = new URL(String(input));
			if (url.hostname === "export.arxiv.org") return new Response("<feed/>");
			if (url.hostname === "www.ebi.ac.uk") return Response.json({ resultList: { result: [] } });
			return Response.json({ query: { pages: [] } });
		};
		const chemRes = await generateVisualAid(
			{ action: "visual-aid", kind: "search", text: "比较阿司匹林与水杨酸的官能团差异。", locale: "zh-CN", isUnansweredQuestion: true },
			{
				fetchImpl: emptyFetch,
				diagramModelRunner: async () => JSON.stringify({
					coreEntity: "aspirin",
					mechanismOrContext: "esterification of salicylic acid",
					queryType: "mechanism",
					queries: [],
					fallback: {
						kind: "chem",
						caption: "水杨酸与阿司匹林的分子结构对比。",
						chem: "O=C(O)c1ccccc1O | 水杨酸\nCC(=O)Oc1ccccc1C(=O)O | 阿司匹林",
					},
				}),
			},
		);
		assert.equal(chemRes.items?.[0]?.sourceLabel, "化学结构绘图");
		assert.equal(chemRes.fallbackUsed, true);

		let calls = 0;
		const diagramRes = await generateVisualAid(
			{ action: "visual-aid", kind: "search", text: "比较二叉树的前序遍历与层序遍历访问顺序。", locale: "zh-CN", isUnansweredQuestion: true },
			{
				fetchImpl: emptyFetch,
				diagramModelRunner: async () => {
					calls += 1;
					if (calls === 1) {
						return JSON.stringify({
							coreEntity: "tree traversal",
							mechanismOrContext: "preorder vs breadth-first order",
							queryType: "mechanism",
							queries: [],
							fallback: {
								kind: "diagram",
								caption: "二叉树遍历顺序示意。",
								panels: [{ title: "前序", labels: ["根→左→右"] }, { title: "层序", labels: ["逐层访问"] }],
							},
						});
					}
					return [
						"```svg",
						'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 380"><rect width="600" height="380" fill="#ffffff"/><circle cx="300" cy="80" r="24" fill="#e3eff7" stroke="#2a7ab0"/><text x="300" y="87" text-anchor="middle" font-size="20">A</text></svg>',
						"```",
						"观察深度优先与逐层推进的区别。",
					].join("\n");
				},
			},
		);
		assert.equal(calls, 2);
		assert.equal(diagramRes.items?.[0]?.sourceLabel, "原理示意图");
		assert.equal(diagramRes.items?.[0]?.caption, "观察深度优先与逐层推进的区别。");
	});
	it("keeps the unanswered-question spoiler rule, sanitizes SVG, and fails instead of drawing a template", async () => {
		let capturedSystemPrompt = "";
		const llmDiagram = await generateVisualAid(
			{
				action: "visual-aid",
				kind: "diagram",
				text: "双酚A型环氧树脂（DGEBA）与伯胺发生固化开环反应时，哪一步决定初期速率？",
				locale: "zh-CN",
				isUnansweredQuestion: true,
			},
			{
				diagramModelRunner: async ({ systemPrompt }) => {
					capturedSystemPrompt = systemPrompt;
					return [
						"```svg",
						'<svg viewBox="0 0 600 380"><script>alert(1)</script><rect x="10" y="10" width="200" height="80" fill="#ffffff" stroke="#1f2a1f"/><text x="40" y="55">DGEBA + R-NH2</text></svg>',
						"```",
						"注意开环前后的键。",
					].join("\n");
				},
			},
		);

		assert.match(capturedSystemPrompt, /never the computed result, the final number, or which option is correct/);
		assert.ok(llmDiagram.markdown?.includes("```svg"));
		assert.ok(!llmDiagram.markdown?.includes("<script>"), "Inline SVG must strip script tags");

		await assert.rejects(generateVisualAid(
			{ action: "visual-aid", kind: "diagram", text: "双酚A型环氧树脂与伯胺反应机理分析", locale: "zh-CN", isUnansweredQuestion: true },
			{ readSettings: () => ({ version: 1, models: { strong: { model: { provider: "claude-code", id: "claude-sonnet-4-5" } } } }) },
		));
	});

	it("plans the AI figure prompt and figure search with the light model, and validates POST /api/illustrate", async () => {
		const plan = JSON.stringify({
			idea: "Field lines run straight between the plates.",
			imagePrompt: "Clean modern textbook illustration of two parallel metal plates with uniform electric field lines between them, white background.",
			searchQueries: ["parallel plate capacitor field"],
		});
		const prompts: string[] = [];
		const image = await generateVisualAid(
			{ action: "visual-aid", kind: "image", text: "Sketch the electric field between two parallel plates.", locale: "en", isUnansweredQuestion: true },
			{
				diagramModelRunner: async () => plan,
				magpieBaseUrl: "http://127.0.0.1:39117/v1",
				fetchImpl: async (url, init) => {
					if (String(url).endsWith("/models")) {
						return Response.json({ data: [{ id: "codex/gpt-image-2", modalities: { output: ["image"] } }] });
					}
					prompts.push(String(init?.body ?? ""));
					return Response.json({ model: "codex/gpt-image-2", data: [{ b64_json: TINY_PNG_B64, mime_type: "image/png" }] });
				},
			},
		);
		assert.equal(image.items?.length, 1);
		assert.equal(image.items?.[0]!.sourceLabel, "GPT Image 2");
		assert.match(prompts[0]!, /uniform electric field lines/);

		const badRes = await illustrateResponse(
			new Request("http://localhost/api/illustrate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "visual-aid", kind: "invalid", text: "" }),
			}),
		);
		assert.equal(badRes.status, 400);
	});
});

describe("Agent Tool: createIllustrateTool", () => {
	it("stays pure of server/fs, heals encoded arguments, validates inputs, and returns IllustrateToolDetails", async () => {
		const seenInputs: unknown[] = [];
		const tool = createIllustrateTool(async (input) => {
			seenInputs.push(input);
			return [
				{
					id: "ill_demo_1",
					imageUrl: "/api/illustrate/ill_demo_1",
					caption: input.caption,
					mode: input.mode,
					sourceLabel: "GPT Image 2",
					modelUsed: "codex/gpt-image-2",
				},
			];
		});

		assert.ok(tool.prepareArguments, "Tool must be wrapped with withArgumentHeal");
		const healed = tool.prepareArguments!({
			mode: '"generate"',
			promptOrQuery: "  Clean diagram of Sn2 backside attack  ",
			caption: "  SN2 背面进攻示意图  ",
		});
		const result = await tool.execute("call_ill_1", healed as never, undefined, undefined);
		assert.equal(seenInputs.length, 1);
		assert.equal((result.details as { kind: string }).kind, "illustrate");
		assert.equal((result.details as { items: IllustrateItem[] }).items.length, 1);
		assert.equal((result.details as { items: IllustrateItem[] }).items[0]!.caption, "SN2 背面进攻示意图");

		const short = await tool.execute("call_ill_short", { mode: "generate", promptOrQuery: "画", caption: "图" }, undefined, undefined);
		assert.equal(short.isError, undefined);
		assert.deepEqual(seenInputs[1], { mode: "generate", promptOrQuery: "画", caption: "图" });

		const invalid = await tool.execute(
			"call_ill_bad",
			{ mode: "generate", promptOrQuery: "  ", caption: "" } as never,
			undefined,
			undefined,
		);
		assert.equal(invalid.isError, true);
	});
});

describe("UI: IllustrateArtifactCard & VisualAidControls in QuestionDock / PracticeDock", () => {
	const dom = parseHTML("<html><body></body></html>");
	const globals = globalThis as Record<string, unknown>;
	const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
	let createRoot: typeof import("react-dom/client").createRoot;
	let root: Root | undefined;
	let host: HTMLDivElement | undefined;
	const originalFetch = globalThis.fetch;

	before(async () => {
		const storageMap = new Map<string, string>();
		const mockSessionStorage = {
			get length() {
				return storageMap.size;
			},
			key: (idx: number) => Array.from(storageMap.keys())[idx] ?? null,
			getItem: (k: string) => storageMap.get(k) ?? null,
			setItem: (k: string, v: string) => {
				storageMap.set(k, String(v));
			},
			removeItem: (k: string) => {
				storageMap.delete(k);
			},
			clear: () => {
				storageMap.clear();
			},
		};
		Object.defineProperty(dom.window, "sessionStorage", {
			configurable: true,
			writable: true,
			value: mockSessionStorage,
		});

		Object.assign(dom.document, { oninput: null, onchange: null });
		for (const [key, value] of Object.entries({
			window: dom.window,
			document: dom.document,
			navigator: globals.navigator ?? { userAgent: "", language: "zh-CN" },
			Node: dom.window.Node,
			Element: dom.window.Element,
			HTMLElement: dom.window.HTMLElement,
			SVGElement: dom.window.SVGElement,
			HTMLInputElement: dom.window.HTMLInputElement,
			Event: dom.window.Event,
			CustomEvent: dom.window.CustomEvent,
			KeyboardEvent: dom.window.KeyboardEvent,
			IS_REACT_ACT_ENVIRONMENT: true,
		})) {
			savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		({ createRoot } = await import("react-dom/client"));
	});

	after(() => {
		globalThis.fetch = originalFetch;
		for (const [key, desc] of savedDescriptors) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else delete globals[key];
		}
	});

	afterEach(async () => {
		globalThis.fetch = originalFetch;
		clearVisualAidCacheForTests();
		if (root) {
			await act(async () => {
				root?.unmount();
			});
		}
		host?.remove();
		root = undefined;
		host = undefined;
	});

	async function clickEl(el: Element) {
		await act(async () => {
			el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
			await new Promise((resolve) => setTimeout(resolve, 25));
		});
	}

	it("renders IllustrateArtifactCard with source badges, Wikimedia links, and click-to-zoom lightbox", async () => {
		host = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(host);
		root = createRoot(host);

		const part: ArtifactPartProps["part"] = {
			type: "tool-illustrate",
			state: "output-available",
			toolCallId: "call_ill_ui",
			output: {
				kind: "illustrate",
				items: [
					{
						id: "ill_gen_1",
						imageUrl: "/api/illustrate/ill_gen_1",
						caption: "DGEBA 环氧树脂交联网络示意图",
						mode: "generate",
						sourceLabel: "GPT Image 2",
						modelUsed: "codex/gpt-image-2",
					},
					{
						id: "wiki_202",
						imageUrl: "https://upload.wikimedia.org/example.png",
						caption: "Epoxide structure",
						mode: "search",
						sourceLabel: "Wikimedia Commons",
						attributionUrl: "https://commons.wikimedia.org/wiki/File:Epoxide.svg",
					},
				],
			},
		};

		await act(async () => {
			root!.render(
				createElement(I18nProvider, {
					initialLocale: "zh-CN",
					children: createElement(IllustrateArtifactCard, { part }),
				}),
			);
		});

		assert.ok(host.querySelector('[data-testid="illustrate-artifact-card"]'));
		assert.equal(host.querySelectorAll('[data-testid="illustrate-figure"]').length, 2);
		assert.equal(host.querySelector('[data-testid="illustrate-source-badge"]')?.textContent, "GPT Image 2");
		const wikiLink = host.querySelector<HTMLAnchorElement>('[data-testid="illustrate-source-link"]');
		assert.ok(wikiLink);
		assert.equal(wikiLink!.getAttribute("href"), "https://commons.wikimedia.org/wiki/File:Epoxide.svg");

		// Open click-to-zoom lightbox
		assert.equal(host.querySelector('[data-testid="illustrate-lightbox"]'), null);
		const zoomTrigger = host.querySelector('[data-testid="illustrate-zoom-trigger-ill_gen_1"]');
		assert.ok(zoomTrigger);
		await clickEl(zoomTrigger!);
		assert.ok(host.querySelector('[data-testid="illustrate-lightbox"]'), "Lightbox must open on click");

		// Close lightbox via close button
		await clickEl(host.querySelector('[data-testid="illustrate-lightbox-close"]')!);
		assert.equal(host.querySelector('[data-testid="illustrate-lightbox"]'), null, "Lightbox must close cleanly");
	});

	it("prefetches all three visual-aid kinds on mount and shows explicit drawing progress copy while loading", async () => {
		const requestedKinds: string[] = [];
		const resolvers: Array<() => void> = [];
		globalThis.fetch = async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { kind?: string };
			if (body.kind) requestedKinds.push(body.kind);
			await new Promise<void>((resolve) => { resolvers.push(resolve); });
			return Response.json({ ok: true, markdown: "```svg\n<svg viewBox='0 0 10 10'></svg>\n```", items: [] });
		};

		host = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				createElement(I18nProvider, {
					initialLocale: "zh-CN",
					children: createElement(VisualAidControls, {
						subjectId: "q_prefetch_progress",
						text: "卡诺循环效率与高低热源温度有何关系？",
						isUnansweredQuestion: true,
					}),
				}),
			);
		});

		assert.deepEqual([...requestedKinds].sort(), ["diagram", "image", "search"]);
		const imageBtn = host.querySelector('[data-testid="visual-aid-btn-image"]');
		assert.ok(imageBtn);
		await clickEl(imageBtn!);
		assert.match(imageBtn!.textContent ?? "", /正在画，约半分钟/);
		const loading = host.querySelector('[data-testid="visual-aid-loading"]');
		assert.ok(loading);
		assert.match(loading!.textContent ?? "", /正在画，约半分钟/);

		await act(async () => {
			while (resolvers.length) resolvers.pop()!();
			await new Promise((resolve) => setTimeout(resolve, 25));
		});
	});
});
