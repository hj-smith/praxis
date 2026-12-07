import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import React, { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";

import { PATHS } from "../config.ts";
import type { ArtifactPartProps, IllustrateItem } from "../src/core";
import { createIllustrateTool } from "../src/agent/tools/illustrate.ts";
import {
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
			fetchImpl: async (_input, init) => {
				assert.equal(JSON.parse(String(init?.body)).prompt, "画");
				return Response.json({ model: "codex/gpt-image-2", data: [{ b64_json: TINY_PNG_B64, mime_type: "image/png" }] });
			},
		});
		assert.equal(response.status, 200);
		assert.equal((await response.json()).items[0].caption, "图");
	});

	it("generates via codex/gpt-image-2, persists atomically to PATHS.illustrations, and serves binary via GET /api/illustrate/[id]", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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

	it("automatically falls back once from codex/gpt-image-2 to ai-studio/gemini-3.1-flash-image on failure or timeout", async () => {
		const modelsTried: string[] = [];
		const mockFetch: typeof fetch = async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
			modelsTried.push(body.model);
			if (body.model === "codex/gpt-image-2") {
				return new Response("upstream timeout", { status: 504 });
			}
			return Response.json({
				model: "ai-studio/gemini-3.1-flash-image",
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
				prompt: " Carnot cycle PV diagram ",
				caption: "Carnot cycle pressure-volume schematic",
			},
			{ fetchImpl: mockFetch, magpieBaseUrl: "http://127.0.0.1:39117/v1" },
		);

		assert.deepEqual(modelsTried, ["codex/gpt-image-2", "ai-studio/gemini-3.1-flash-image"]);
		assert.equal(item.modelUsed, "ai-studio/gemini-3.1-flash-image");
		assert.equal(item.sourceLabel, "Gemini 3.1 Flash Image");
		assert.ok(existsSync(path.join(PATHS.illustrations, `${item.id}.png`)));
	});
});

describe("Server: Wikimedia Commons Scientific Figure Search & Visual-Aid Endpoint", () => {
	it("queries Wikimedia Commons with User-Agent, filters allowed image MIMEs, and preserves attributionUrl", async () => {
		let requestedUrl = "";
		let userAgent = "";
		const mockFetch: typeof fetch = async (input, init) => {
			requestedUrl = String(input);
			const headers = new Headers(init?.headers);
			userAgent = headers.get("User-Agent") ?? "";
			return Response.json({
				query: {
					pages: {
						"101": {
							pageid: 101,
							index: 1,
							title: "File:Epoxide_ring_opening.svg",
							imageinfo: [
								{
									url: "https://upload.wikimedia.org/wikipedia/commons/1/11/Epoxide_ring_opening.svg",
									thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/1/11/Epoxide_ring_opening.svg/960px-Epoxide_ring_opening.svg.png",
									descriptionurl: "https://commons.wikimedia.org/wiki/File:Epoxide_ring_opening.svg",
									mime: "image/svg+xml",
								},
							],
						},
						"102": {
							pageid: 102,
							index: 2,
							title: "File:Lecture_slides.pdf",
							imageinfo: [
								{
									url: "https://upload.wikimedia.org/wikipedia/commons/2/22/Lecture_slides.pdf",
									descriptionurl: "https://commons.wikimedia.org/wiki/File:Lecture_slides.pdf",
									mime: "application/pdf",
								},
							],
						},
					},
				},
			});
		};

		const results = await searchEducationalFigures(
			{
				query: "epoxide ring opening",
				caption: "环氧基开环参考图",
			},
			{ fetchImpl: mockFetch },
		);

		assert.match(requestedUrl, /commons\.wikimedia\.org\/w\/api\.php/);
		assert.match(requestedUrl, /gsrnamespace=6&gsrlimit=4/);
		assert.equal(userAgent, "LearnHarness/1.0 (Educational Local App)");
		assert.equal(results.length, 1, "PDF result must be filtered out");
		assert.equal(
			results[0]!.imageUrl,
			"https://upload.wikimedia.org/wikipedia/commons/thumb/1/11/Epoxide_ring_opening.svg/960px-Epoxide_ring_opening.svg.png",
		);
		assert.equal(results[0]!.sourceLabel, "Wikimedia Commons");
		assert.equal(results[0]!.attributionUrl, "https://commons.wikimedia.org/wiki/File:Epoxide_ring_opening.svg");
		assert.match(results[0]!.caption, /Epoxide ring opening/i);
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
				fetchImpl: async (_url, init) => {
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
});
