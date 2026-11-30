import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
	parseChemFence,
	resolveCommonChemSmiles,
	sanitizeInlineSvg,
} from "../src/core/index.ts";
import {
	chemCacheKey,
	createChemRouteHandler,
	looksLikeCompoundName,
	renderChemImage,
} from "../src/server/index.ts";
import { GET as chemRouteGet } from "../app/api/chem/route.ts";
import { MessageResponse, ToolContentResponse } from "../components/ai-elements/message.tsx";
import { ChemBlock } from "../components/chem-block.tsx";
import { SvgDiagramBlock } from "../components/svg-diagram-block.tsx";
import { SessionMermaidContext } from "../components/session-overlay.tsx";
import { I18nProvider } from "../lib/i18n/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

// Minimal valid 1x1 PNG binary fixture (starts with 89 50 4E 47 0D 0A 1A 0A)
const VALID_PNG_BYTES = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

function makeTempCacheDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "lh-chem-test-"));
}

describe("visual-blocks core — parseChemFence & resolveCommonChemSmiles", () => {
	it("resolves curated English and Chinese chemical aliases to canonical SMILES", () => {
		assert.deepEqual(resolveCommonChemSmiles("oxirane"), {
			smiles: "C1CO1",
			defaultLabel: "环氧基 / 环氧乙烷环 (Oxirane)",
		});
		const dgeba = resolveCommonChemSmiles("双酚A型环氧树脂");
		assert.equal(dgeba.smiles, "CC(C)(c1ccc(OCC2CO2)cc1)c3ccc(OCC4CO4)cc3");
		assert.ok(dgeba.defaultLabel?.includes("DGEBA"));
	});

	it("parses single molecules with pipe metadata and preserves ionic + charges", () => {
		const parsed = parseChemFence("CCO (乙醇) | Ethanol | Polar protic solvent");
		assert.equal(parsed.kind, "molecule");
		assert.equal(parsed.title, "Ethanol");
		assert.equal(parsed.note, "Polar protic solvent");
		assert.equal(parsed.reactants.length, 1);
		assert.equal(parsed.reactants[0]?.smiles, "CCO");
		assert.equal(parsed.reactants[0]?.label, "乙醇");
		assert.deepEqual(parsed.products, []);

		const ionic = parseChemFence("[NH4+] + [Cl-] >> [NH4+].[Cl-]");
		assert.equal(ionic.kind, "reaction");
		assert.equal(ionic.reactants.length, 2);
		assert.equal(ionic.reactants[0]?.smiles, "[NH4+]");
		assert.equal(ionic.reactants[1]?.smiles, "[Cl-]");
		assert.equal(ionic.products[0]?.smiles, "[NH4+].[Cl-]");
	});

	it("parses multi-molecule curing reactions with key-value headers", () => {
		const source = [
			"title: 环氧基与伯胺亲核开环加成",
			"conditions: 60–120 °C, 无需外加催化剂",
			"note: 开环生成仲胺与仲羟基，仲胺可继续与第二个环氧基交联。",
			"reaction: epoxide (环氧基单体) + primary_amine (伯胺固化剂) >> amino_alcohol (β-羟基仲胺)",
		].join("\n");

		const parsed = parseChemFence(source);
		assert.equal(parsed.kind, "reaction");
		assert.equal(parsed.title, "环氧基与伯胺亲核开环加成");
		assert.equal(parsed.conditions, "60–120 °C, 无需外加催化剂");
		assert.ok(parsed.note?.includes("交联"));
		assert.equal(parsed.reactants.length, 2);
		assert.equal(parsed.reactants[0]?.smiles, "CC1CO1");
		assert.equal(parsed.reactants[0]?.label, "环氧基单体");
		assert.equal(parsed.reactants[1]?.smiles, "CCN");
		assert.equal(parsed.reactants[1]?.label, "伯胺固化剂");
		assert.equal(parsed.products.length, 1);
		assert.equal(parsed.products[0]?.smiles, "CCNCC(C)O");
		assert.equal(parsed.products[0]?.label, "β-羟基仲胺");
	});

	it("parses multi-line molecule comparison rows", () => {
		const parsed = parseChemFence("C1CO1 | 环氧乙烷\nc1ccccc1 | 苯环");
		assert.equal(parsed.kind, "molecule");
		assert.equal(parsed.reactants.length, 2);
		assert.equal(parsed.reactants[0]?.label, "环氧乙烷");
		assert.equal(parsed.reactants[1]?.label, "苯环");
	});
});

describe("visual-blocks core — sanitizeInlineSvg", () => {
	it("strips scripts, event handlers, foreignObject, and external URLs while keeping internal defs", () => {
		const dirty = `
			<div>ignored wrapper</div>
			<svg width="800" height="300" onload="alert(1)" style="width:9999px">
				<script>window.pwned = true;</script>
				<foreignObject><body><iframe src="https://evil.example"></iframe></body></foreignObject>
				<defs>
					<marker id="arrow-tip"><path d="M0,0 L6,3 L0,6 Z" fill="#2a7ab0"/></marker>
				</defs>
				<image href="https://evil.example/tracker.png" width="10" height="10"/>
				<use href="https://evil.example/ext.svg#bad" />
				<use href="#arrow-tip" onclick="evil()" />
				<rect x="10" y="10" width="120" height="60" fill="url(javascript:alert(1))" onmouseover="bad()" />
				<text x="40" y="45" fill="#1f2a1f">Clean vector label</text>
			</svg>
		`;
		const clean = sanitizeInlineSvg(dirty);
		assert.ok(clean !== null, "valid svg root survives");
		assert.ok(!clean.includes("<script"), "script tag stripped");
		assert.ok(!clean.includes("foreignObject"), "foreignObject stripped");
		assert.ok(!clean.includes("iframe"), "iframe stripped");
		assert.ok(!clean.includes("onload"), "root onload stripped");
		assert.ok(!clean.includes("onclick"), "use onclick stripped");
		assert.ok(!clean.includes("onmouseover"), "element onmouseover stripped");
		assert.ok(!clean.includes("evil.example"), "external image and use URLs stripped");
		assert.ok(!clean.includes("javascript:"), "javascript: url() stripped");
		assert.ok(clean.includes('href="#arrow-tip"'), "internal #fragment <use> preserved");
		assert.ok(clean.includes('xmlns="http://www.w3.org/2000/svg"'), "xmlns injected");
		assert.ok(clean.includes('viewBox="0 0 800 300"'), "viewBox synthesized from width/height");
		assert.ok(clean.includes("Clean vector label"), "vector labels preserved");
	});

	it("returns null when no complete <svg>...</svg> root exists", () => {
		assert.equal(sanitizeInlineSvg("not an svg at all"), null);
		assert.equal(sanitizeInlineSvg("<svg viewBox='0 0 10 10'><circle cx='5'/>"), null);
	});
});

describe("server chem-render & /api/chem route", () => {
	it("fetches PubChem PNG via POST, writes atomic binary cache, and serves cache hits without network", async () => {
		const cacheDir = makeTempCacheDir();
		let networkCalls = 0;
		const mockFetch: typeof fetch = async (input, init) => {
			networkCalls++;
			assert.equal(String(input), "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/PNG?image_size=large");
			assert.equal(init?.method, "POST");
			assert.equal(init?.body, "smiles=C1CO1");
			return new Response(VALID_PNG_BYTES, {
				status: 200,
				headers: { "Content-Type": "image/png" },
			});
		};

		try {
			const handler = createChemRouteHandler({ cacheDir, fetchImpl: mockFetch });
			const res1 = await handler(new Request("http://127.0.0.1:3000/api/chem?smiles=oxirane"));
			assert.equal(res1.status, 200);
			assert.equal(res1.headers.get("Content-Type"), "image/png");
			assert.equal(res1.headers.get("Cache-Control"), "public, max-age=86400");
			const bytes1 = new Uint8Array(await res1.arrayBuffer());
			assert.deepEqual(bytes1, VALID_PNG_BYTES, "binary PNG header and payload remain byte-identical");
			assert.equal(networkCalls, 1);

			// Disk file exists and matches SHA-256 of resolved SMILES `C1CO1`
			const expectedPng = path.join(cacheDir, `${chemCacheKey("C1CO1")}.png`);
			assert.ok(fs.existsSync(expectedPng), "cached <hash>.png written to chemCache");

			// Second request hits disk cache with zero fetch calls
			const res2 = await handler(new Request("http://127.0.0.1:3000/api/chem?smiles=C1CO1&label=Oxirane"));
			assert.equal(res2.status, 200);
			assert.equal(res2.headers.get("X-Chem-Source"), "cache-png");
			assert.equal(networkCalls, 1, "disk cache served immediately without hitting network");
		} finally {
			fs.rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	it("falls back to PubChem compound name GET when SMILES POST 400s on a compound name", async () => {
		const cacheDir = makeTempCacheDir();
		const calls: string[] = [];
		const mockFetch: typeof fetch = async (input, init) => {
			calls.push(`${init?.method ?? "GET"} ${String(input)}`);
			if (String(input).includes("/compound/smiles/")) {
				return new Response("Bad SMILES", { status: 400 });
			}
			return new Response(VALID_PNG_BYTES, { status: 200, headers: { "Content-Type": "image/png" } });
		};

		try {
			assert.equal(looksLikeCompoundName("aspirin"), true);
			assert.equal(looksLikeCompoundName("R-NH2"), false);

			const result = await renderChemImage("aspirin", { cacheDir, fetchImpl: mockFetch });
			assert.equal(result.contentType, "image/png");
			assert.equal(result.source, "pubchem-name");
			assert.equal(calls.length, 2);
			assert.ok(calls[1]?.includes("/compound/name/aspirin/PNG?image_size=large"));
		} finally {
			fs.rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	it("reports the original render error and still serves legacy SVG cache entries", async () => {
		const cacheDir = makeTempCacheDir();
		const offlineFetch: typeof fetch = async () => { throw new TypeError("fetch failed: network unreachable"); };
		const rejectFetch: typeof fetch = async () => new Response("PubChem cannot resolve R-NH2", { status: 404 });

		try {
			const handlerOffline = createChemRouteHandler({ cacheDir, fetchImpl: offlineFetch });
			const offline = await handlerOffline(new Request("http://fixture/api/chem?smiles=CC1CO1"));
			assert.equal(offline.status, 502);
			assert.deepEqual(await offline.json(), { error: "fetch failed: network unreachable" });
			const handler404 = createChemRouteHandler({ cacheDir, fetchImpl: rejectFetch });
			const request = new Request("http://fixture/api/chem?smiles=R-NH2&label=Primary%20amine");
			const rejected = await handler404(request);
			assert.equal(rejected.status, 404);
			assert.deepEqual(await rejected.json(), { error: "PubChem cannot resolve R-NH2" });
			assert.deepEqual(fs.readdirSync(cacheDir), []);

			const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><text x="1" y="15">R</text></svg>';
			fs.writeFileSync(path.join(cacheDir, `${chemCacheKey("R-NH2", "Primary amine")}.svg`), svg);
			const cached = await handlerOffline(request);
			assert.equal(cached.status, 200);
			assert.equal(cached.headers.get("X-Chem-Source"), "cache-svg");
			assert.equal(await cached.text(), svg);
		} finally {
			fs.rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	it("forwards all 3000 SMILES characters to the renderer", async () => {
		const cacheDir = makeTempCacheDir();
		const smiles = "C".repeat(3000);
		try {
			const handler = createChemRouteHandler({ cacheDir, fetchImpl: async (_input, init) => {
				assert.equal(new URLSearchParams(String(init?.body)).get("smiles"), smiles);
				return new Response(VALID_PNG_BYTES, { status: 200 });
			} });
			const response = await handler(new Request(`http://fixture/api/chem?smiles=${smiles}`));
			assert.equal(response.status, 200);
			assert.deepEqual(new Uint8Array(await response.arrayBuffer()), VALID_PNG_BYTES);
		} finally {
			fs.rmSync(cacheDir, { recursive: true, force: true });
		}
	});

	it("app/api/chem/route.ts GET rejects empty smiles with 400", async () => {
		const badRes = await chemRouteGet(new Request("http://127.0.0.1:3000/api/chem"));
		assert.equal(badRes.status, 400);
	});
});

describe("UI rendering — ChemBlock, SvgDiagramBlock, and MarkdownCode integration", () => {
	it("renders ```chem and ```smiles reaction blocks inside MessageResponse with dark-mode contrast adaptation", () => {
		const md = [
			"### 环氧开环机理",
			"",
			"```chem",
			"title: 环氧基与伯胺加成反应",
			"conditions: Δ (60–100 °C)",
			"note: 伯胺亲核进攻空间位阻较小的亚甲基碳。",
			"CC1CO1 (环氧基团) + R-NH2 (伯胺固化剂) >> CCNCC(C)O (β-羟基仲胺)",
			"```",
		].join("\n");

		const html = renderToStaticMarkup(<MessageResponse mode="static">{md}</MessageResponse>);
		assert.ok(html.includes('data-testid="md-chem"'), "ChemBlock figure mounted");
		assert.ok(html.includes('data-chem-kind="reaction"'), "reaction mode detected");
		assert.ok(!html.includes('data-streamdown="code-block"'), "chem fence never falls through to CodeBlock");
		assert.ok(html.includes("/api/chem?smiles=CC1CO1"), "reactant 1 image URL wired");
		assert.ok(html.includes("/api/chem?smiles=R-NH2"), "reactant 2 image URL wired");
		assert.ok(html.includes("/api/chem?smiles=CCNCC(C)O"), "product image URL wired");
		assert.ok(html.includes('data-testid="chem-reaction-arrow"'), "reaction arrow rendered");
		assert.ok(html.includes("Δ (60–100 °C)"), "reaction conditions rendered above arrow");
		assert.ok(html.includes("环氧基与伯胺加成反应"), "title rendered");
		assert.ok(html.includes("伯胺亲核进攻空间位阻较小的亚甲基碳。"), "note footer rendered");
		assert.ok(html.includes("dark:invert") && html.includes("dark:hue-rotate-180"), "dark-mode skeletal contrast inversion present");

		// ```smiles alias also routes to ChemBlock
		const smilesHtml = renderToStaticMarkup(
			<MessageResponse mode="static">{"```smiles\nc1ccccc1 (Benzene)\n```"}</MessageResponse>,
		);
		assert.ok(smilesHtml.includes('data-testid="md-chem"'), "smiles language alias mounts ChemBlock");
		assert.ok(smilesHtml.includes("/api/chem?smiles=c1ccccc1"), "benzene SMILES image rendered");
	});

	it("retries a failed chemical image once and shows the API reason below the formula", async () => {
		const requests: string[] = [];
		const reason = "PubChem cannot resolve this chemical notation";
		const fixture = await mountPluginChrome({ activate() {} }, <ChemBlock source="R-NH2" />, {
			fetch: async input => {
				requests.push(String(input));
				return Response.json({ error: reason }, { status: 404 });
			},
		});
		try {
			const species = fixture.document.querySelector('[data-testid="chem-species"]')!;
			const image = species.querySelector("img")!;
			assert.equal(image.getAttribute("src"), "/api/chem?smiles=R-NH2");
			await React.act(async () => { image.dispatchEvent(new window.Event("error")); });
			assert.deepEqual(requests, ["/api/chem?smiles=R-NH2"]);
			assert.equal(species.querySelector('[data-testid="chem-species-smiles"]')?.textContent, "R-NH2");
			assert.equal(species.lastElementChild?.textContent, reason);
			assert.equal(species.lastElementChild?.getAttribute("role"), "alert");
			assert.equal(species.querySelector("polygon"), null);
		} finally {
			await fixture.close();
		}
	});

	it("renders sanitized ```svg blocks in MessageResponse and ToolContentResponse, stripping XSS and supporting fullscreen", () => {
		const md = [
			"观察交联网络密度对 $T_g$ 的影响：",
			"",
			"```svg",
			'<svg viewBox="0 0 320 120" onclick="evil()">',
			'  <script>alert("xss")</script>',
			'  <rect x="16" y="20" width="120" height="72" rx="8" fill="#f6f7f1" stroke="#1f2a1f" />',
			'  <text x="76" y="60" text-anchor="middle" font-size="14" fill="#1f2a1f">交联网络</text>',
			"</svg>",
			"```",
		].join("\n");

		const html = renderToStaticMarkup(
			<SessionMermaidContext.Provider
				value={{
					openMermaid: () => {},
					openFigure: () => {},
				}}
			>
				<ToolContentResponse mode="static">{md}</ToolContentResponse>
			</SessionMermaidContext.Provider>,
		);

		assert.ok(html.includes('data-testid="md-svg"'), "SvgDiagramBlock mounted");
		assert.ok(!html.includes("<script"), "inline script stripped in rendered output");
		assert.ok(!html.includes("onclick="), "event handler stripped in rendered output");
		assert.ok(html.includes("交联网络"), "legitimate SVG text preserved");
		assert.ok(html.includes('data-testid="md-svg-expand"'), "fullscreen expand button rendered when session overlay is mounted");
		assert.ok(html.includes("katex"), "surrounding LaTeX math in ToolContentResponse still renders");
	});

	it("renders quiet localized streaming placeholders while code fences are incomplete (en & zh-CN)", () => {
		const enChem = renderToStaticMarkup(<ChemBlock source="CC1CO" incomplete />);
		assert.ok(enChem.includes('data-chem-streaming="true"'));
		assert.ok(enChem.includes("Rendering chemical structure…"));
		assert.ok(!enChem.includes("/api/chem"), "incomplete streaming fence never fires partial SMILES requests");

		const zhSvg = renderToStaticMarkup(
			<I18nProvider initialLocale="zh-CN">
				<SvgDiagramBlock source="<svg viewBox='0 0 100 100'><line" incomplete />
			</I18nProvider>,
		);
		assert.ok(zhSvg.includes('data-svg-streaming="true"'));
		assert.ok(zhSvg.includes("正在绘制示意图…"));
	});
});
