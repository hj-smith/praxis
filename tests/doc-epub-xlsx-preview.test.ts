import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import zlib from "node:zlib";
import { parseHTML } from "linkedom";
import type { Root } from "react-dom/client";
import { GET as previewRouteGet } from "../app/api/library/preview/route.ts";
import { RecallSource } from "../components/recall-result.tsx";
import { SourcePreviewDrawer, type SourcePreviewData } from "../components/source-preview-drawer.tsx";
import { PATHS } from "../config.ts";
import { I18nProvider, type Locale } from "../lib/i18n";
import type { RecallResult } from "../src/core";
import { createLibraryPreviewService } from "../src/server/library-preview.ts";
import { createLibraryService } from "../src/server/library.ts";
import {
	extractOfficePages,
	extractPdfPageFigures,
	renderPdfPagePreview,
	xlsxColumnIndex,
	type RasterCanvasLike,
} from "../src/server/office-ocr.ts";
import { createRecallService } from "../src/server/recall.ts";
import { stores } from "../src/server/stores.ts";
import { createRecallStore } from "../src/store/recall.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const nodeRequire = createRequire(import.meta.url);

const { window, document } = parseHTML("<html><body></body></html>");
(window as unknown as Record<string, unknown>).requestAnimationFrame = (cb: (t: number) => void) =>
	setTimeout(() => cb(Date.now()), 0);
(window as unknown as Record<string, unknown>).cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) =>
	clearTimeout(id);
Object.assign(globalThis, {
	window,
	self: window,
	document,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	Event: window.Event,
});

function makeZip(files: Record<string, string | Buffer>, storeFirstUncompressed = false): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	const names = Object.keys(files);
	names.forEach((name, idx) => {
		const nameBuf = Buffer.from(name, "utf8");
		const rawVal = files[name]!;
		const raw = Buffer.isBuffer(rawVal) ? rawVal : Buffer.from(rawVal, "utf8");
		const useStore = storeFirstUncompressed && idx === 0;
		const method = useStore ? 0 : 8;
		const payload = useStore ? raw : zlib.deflateRawSync(raw);

		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(payload.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(local, 30);
		locals.push(local, payload);

		const central = Buffer.alloc(46 + nameBuf.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(payload.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBuf.copy(central, 46);
		centrals.push(central);
		offset += local.length + payload.length;
	});

	const cd = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(names.length, 8);
	eocd.writeUInt16LE(names.length, 10);
	eocd.writeUInt32LE(cd.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cd, eocd]);
}

function makeSampleEpub(): Buffer {
	return makeZip(
		{
			mimetype: "application/epub+zip",
			"META-INF/container.xml": `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
			"OEBPS/content.opf": `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="ch_second" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch_first" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch_first"/>
    <itemref idref="ch_second"/>
  </spine>
</package>`,
			"OEBPS/text/ch1.xhtml": `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Ignored Head</title><style>body { margin: 0; }</style></head>
  <body>
    <h1>Chapter 1: Gelation Kinetics</h1>
    <p>At the <strong>Flory&ndash;Stockmayer</strong> gel point, an infinite <em>covalent</em> network emerges.</p>
    <ul>
      <li>Critical conversion threshold</li>
      <li>Diverging weight-average molecular weight</li>
    </ul>
  </body>
</html>`,
			"OEBPS/text/ch2.xhtml": `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h2>Chapter 2: Vitrification &amp; Stress</h2>
    <p>When cure temperature falls below <code>Tg</code>, segmental motion freezes.</p>
    <table>
      <tr><th>Stage</th><th>Modulus</th></tr>
      <tr><td>Liquid</td><td>Low</td></tr>
      <tr><td>Glassy</td><td>High</td></tr>
    </table>
  </body>
</html>`,
		},
		true,
	);
}

function makeSampleXlsx(): Buffer {
	return makeZip({
		"xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5">
  <si><t>Formulation</t></si>
  <si><t>Tg (°C)</t></si>
  <si><r><t>DGEBA</t></r><r><t> + DDS</t></r><rPh sb="0" eb="2"><t>FURIGANA</t></rPh></si>
  <si><t>A | B Ratio</t></si>
  <si><t>AA Marker</t></si>
</sst>`,
		"xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`,
		"xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Cure Matrix" sheetId="1" r:id="rId1"/>
    <sheet name="Wide Columns" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
		"xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="C1" t="s"><v>1</v></c>
      <c r="D1" t="s"><v>3</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2" t="b"><v>1</v></c>
      <c r="C2"><v>185.4</v></c>
      <c r="D2" t="inlineStr"><is><t>1:1 stoich</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
		"xl/worksheets/sheet2.xml": `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Origin</t></is></c>
      <c r="AA1" t="s"><v>4</v></c>
    </row>
  </sheetData>
</worksheet>`,
	});
}

const mountedRoots: Array<{ root: Root; host: HTMLElement }> = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
	while (mountedRoots.length > 0) {
		const entry = mountedRoots.pop()!;
		await act(async () => {
			entry.root.unmount();
		});
		entry.host.remove();
	}
	globalThis.fetch = originalFetch;
});

async function mountUi(element: React.ReactElement, locale: Locale = "zh-CN"): Promise<HTMLElement> {
	const host = document.createElement("div") as unknown as HTMLElement;
	document.body.append(host);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	mountedRoots.push({ root, host });
	await act(async () => {
		root.render(React.createElement(I18nProvider, { initialLocale: locale, children: element }));
	});
	return host;
}

describe("zero-dependency .epub and .xlsx parsers + library indexing", () => {
	it("graph import sends DOCX, EPUB and XLSX Markdown through extraction", async (t) => {
		const [{ POST }, { extraction }] = await Promise.all([
			import("../app/api/graph/import/route.ts"), import("../src/server/index.ts"),
		]);
		const received = new Map<string, string>();
		t.mock.method(extraction, "importNotes", async ({ filePath, text }: { filePath: string; text: string }) => {
			received.set(filePath, text);
			return { nodes: 0, chains: 0 };
		});
		const form = new FormData();
		form.append("files", new File([new Uint8Array(makeZip({ "word/document.xml":
			"<w:document><w:body><w:p><w:r><w:t>Document text</w:t></w:r></w:p></w:body></w:document>",
		}))], "sample.DOCX"));
		form.append("files", new File([new Uint8Array(makeSampleEpub())], "sample.epub"));
		form.append("files", new File([new Uint8Array(makeSampleXlsx())], "sample.xlsx"));
		const response = await POST(new Request("http://localhost/api/graph/import", { method: "POST", body: form }));
		assert.equal(response.status, 200);
		assert.ok((await response.json()).results.every((r: { ok: boolean }) => r.ok));
		assert.match(received.get("sample.DOCX")!, /Document text/);
		assert.match(received.get("sample.epub")!, /Chapter 1: Gelation Kinetics/);
		assert.match(received.get("sample.xlsx")!, /Cure Matrix/);
	});
	it("parses .epub container.xml -> OPF manifest & spine order into clean per-chapter Markdown", () => {
		const pages = extractOfficePages(".epub", makeSampleEpub());
		assert.equal(pages.length, 2);
		assert.equal(pages[0]!.page, 1);
		assert.match(pages[0]!.text, /^# Chapter 1: Gelation Kinetics/m);
		assert.match(pages[0]!.text, /\*\*Flory–Stockmayer\*\*/);
		assert.match(pages[0]!.text, /\*covalent\*/);
		assert.match(pages[0]!.text, /- Critical conversion threshold/);
		assert.doesNotMatch(pages[0]!.text, /Ignored Head/);

		assert.equal(pages[1]!.page, 2);
		assert.match(pages[1]!.text, /^## Chapter 2: Vitrification & Stress/m);
		assert.match(pages[1]!.text, /`Tg`/);
		assert.match(pages[1]!.text, /\| Stage \| Modulus \|/);
		assert.match(pages[1]!.text, /\| Glassy \| High \|/);
	});

	it("parses .xlsx sharedStrings, workbook rels, sparse cells, and A..Z / AA.. columns into pipe tables", () => {
		assert.equal(xlsxColumnIndex("A1"), 0);
		assert.equal(xlsxColumnIndex("Z9"), 25);
		assert.equal(xlsxColumnIndex("AA1"), 26);
		assert.equal(xlsxColumnIndex("AB4"), 27);

		const pages = extractOfficePages(".xlsx", makeSampleXlsx());
		assert.equal(pages.length, 2);
		assert.equal(pages[0]!.page, 1);
		assert.match(pages[0]!.text, /^# Cure Matrix/m);
		// Row 1 had A1, (B1 empty), C1, D1 (with escaped pipe):
		assert.match(pages[0]!.text, /\| Formulation \|  \| Tg \(°C\) \| A \\\| B Ratio \|/);
		// Row 2 had A2 (phonetic stripped), B2=TRUE, C2=185.4, D2=inlineStr:
		assert.match(pages[0]!.text, /\| DGEBA \+ DDS \| TRUE \| 185\.4 \| 1:1 stoich \|/);
		assert.doesNotMatch(pages[0]!.text, /FURIGANA/);

		assert.equal(pages[1]!.page, 2);
		assert.match(pages[1]!.text, /^# Wide Columns/m);
		const headerLine = pages[1]!.text.split("\n").find((line) => line.startsWith("| Origin"))!;
		assert.ok(headerLine, "Expected pipe table row starting at A1");
		const cells = headerLine.slice(1, -1).split("|").map((c) => c.trim());
		assert.equal(cells.length, 27); // A (0) through AA (26)
		assert.equal(cells[0], "Origin");
		assert.equal(cells[26], "AA Marker");
	});

	it("indexes .epub and .xlsx files through createLibraryService and retrieves them via recall", async () => {
		await fs.mkdir(PATHS.data, { recursive: true });
		const tempRoot = await fs.mkdtemp(path.join(PATHS.data, "epub-xlsx-"));
		const materialsDir = path.join(tempRoot, "materials");
		await fs.mkdir(materialsDir, { recursive: true });

		const epubPath = path.join(materialsDir, "polymer-physics.epub");
		const xlsxPath = path.join(materialsDir, "cure-schedule.xlsx");
		await fs.writeFile(epubPath, makeSampleEpub());
		await fs.writeFile(xlsxPath, makeSampleXlsx());

		const libService = createLibraryService({
			file: path.join(tempRoot, "libraries.json"),
			policy: () => ({ restricted: false, folders: [] }),
			indexer: async () => {
				const idx = await recallService.index(false, false);
				return libService.readLibrarySources().map((src) => ({
					filePath: src.filePath,
					chunks: idx.documents.filter(
						(d) => d.location && "filePath" in d.location && d.location.filePath === src.filePath,
					).length,
					embedded: 0,
				}));
			},
		});

		const recallService = createRecallService({
			chatStore: { listChats: () => [], getChat: () => null },
			graphStore: { readNodes: () => [], readChains: () => [], readSources: () => [] },
			cache: createRecallStore(path.join(tempRoot, "recall-cache")),
			policy: () => ({ restricted: false, folders: [] }),
			readSource: (fp) => fs.readFile(fp),
			librarySources: () => libService.readLibrarySources(),
		});

		libService.add([materialsDir]);
		await libService.settled();

		const registeredPaths = libService.readLibrarySources().map((s) => s.filePath).sort();
		assert.deepEqual(registeredPaths, [epubPath, xlsxPath].sort());

		const epubHits = await recallService.recall("Flory Stockmayer covalent network");
		assert.ok(
			epubHits.some(
				(h) =>
					h.location &&
					"filePath" in h.location &&
					h.location.filePath === epubPath &&
					h.location.page === 1,
			),
		);

		const xlsxHits = await recallService.recall("DGEBA DDS 185.4");
		assert.ok(
			xlsxHits.some(
				(h) =>
					h.location &&
					"filePath" in h.location &&
					h.location.filePath === xlsxPath &&
					h.location.page === 1 &&
					h.location.heading === "Cure Matrix",
			),
		);
	});
});

describe("PDF page PNG renderer and 16x16 grid figure bounding-box cropper", () => {
	it("masks out horizontal text-line bands and crops up to 3 figure regions within 4%..75% area and 0.25..4.0 aspect", () => {
		const { createCanvas } = nodeRequire("@napi-rs/canvas") as typeof import("@napi-rs/canvas");
		const canvas = createCanvas(800, 1000);
		const ctx = canvas.getContext("2d");

		// White paper background
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, 800, 1000);

		// Simulated horizontal body text lines at top (y = 40..200) and bottom (y = 820..950)
		ctx.fillStyle = "#1f2a1f";
		for (let y = 40; y <= 196; y += 22) {
			ctx.fillRect(60, y, 680, 9);
		}
		for (let y = 820; y <= 952; y += 22) {
			ctx.fillRect(60, y, 660, 9);
		}

		// Tiny noise speck (< 4% area -> must be ignored)
		ctx.fillStyle = "#224488";
		ctx.fillRect(720, 230, 24, 24);

		// Wide thin decorative rule (aspect > 4.0 -> must be ignored)
		ctx.fillRect(60, 260, 680, 14);

		// 4 distinct figure diagrams (each >= 4% area = 32,000 px, aspect in 0.25..4.0):
		// Fig A (240x180 = 43,200 px) at top-left
		ctx.strokeStyle = "#942392";
		ctx.lineWidth = 5;
		ctx.strokeRect(60, 310, 240, 180);
		ctx.fillStyle = "#d778d4";
		ctx.fillRect(100, 350, 140, 90);

		// Fig B (280x200 = 56,000 px) at top-right
		ctx.strokeStyle = "#2a7ab0";
		ctx.strokeRect(440, 300, 280, 200);
		ctx.beginPath();
		ctx.moveTo(450, 480);
		ctx.lineTo(560, 340);
		ctx.lineTo(700, 460);
		ctx.stroke();

		// Fig C (260x190 = 49,400 px) at bottom-left
		ctx.fillStyle = "#8dbf5a";
		ctx.fillRect(60, 560, 260, 190);

		// Fig D (smallest valid: 210x165 = 34,650 px = 4.33%) at bottom-right -> 4th largest, capped at top 3!
		ctx.fillStyle = "#b5651d";
		ctx.fillRect(470, 575, 210, 165);

		const figures = extractPdfPageFigures(canvas as unknown as RasterCanvasLike);
		assert.equal(figures.length, 3);
		figures.forEach((fig, idx) => {
			assert.equal(fig.index, idx);
			assert.match(fig.dataUrl, /^data:image\/png;base64,/);
			const pngBytes = Buffer.from(fig.dataUrl.slice("data:image/png;base64,".length), "base64");
			assert.deepEqual([...pngBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			// None of the cropped figures should swallow the top (y < 270) or bottom (y > 800) text bands:
			assert.ok(fig.bbox.y >= 285, `Expected figure y >= 285, got ${fig.bbox.y}`);
			assert.ok(fig.bbox.y + fig.bbox.height <= 780, `Expected figure bottom <= 780`);
		});
	});

	it("renders a real PDF page to a crisp PNG dataUrl (<= 1200px wide) with extracted Markdown", async () => {
		await fs.mkdir(PATHS.data, { recursive: true });
		const tempDir = await fs.mkdtemp(path.join(PATHS.data, "pdf-preview-"));
		const pdfPath = path.join(tempDir, "cure-lecture.pdf");
		await fs.writeFile(
			pdfPath,
			tinyPdf([
				{ runs: [{ text: "Page One: Epoxy Network Topology", x: 48, y: 720, size: 16 }] },
				{ runs: [{ text: "Page Two: Time-Temperature Transformation", x: 48, y: 720, size: 16 }] },
			]),
		);

		const rendered = await renderPdfPagePreview(pdfPath, 2);
		assert.equal(rendered.page, 2);
		assert.equal(rendered.totalPages, 2);
		assert.ok(rendered.width > 0 && rendered.width <= 1200);
		assert.match(rendered.pageImageDataUrl, /^data:image\/png;base64,/);
		assert.match(rendered.textMarkdown, /Page Two: Time-Temperature Transformation/);
	});
});

describe("secure /api/library/preview authorization & route handler", () => {
	it("opens a registered PDF larger than 25 MB and returns the requested page", async (context) => {
		await fs.mkdir(PATHS.data, { recursive: true });
		const dir = await fs.mkdtemp(path.join(PATHS.data, "preview-large-"));
		context.after(() => fs.rm(dir, { recursive: true, force: true }));
		const filePath = path.join(dir, "textbook.pdf");
		await fs.writeFile(filePath, "");
		await fs.truncate(filePath, 40 * 1024 * 1024);
		const service = createLibraryPreviewService({
			librarySources: () => [{ id: "src_large", filePath }],
			graphSources: () => [],
			policy: () => ({ restricted: false, folders: [] }),
			renderPdfPage: async (canonical, page) => {
				assert.equal(canonical, filePath);
				assert.equal(page, 3);
				return { page, totalPages: 7, width: 1, height: 1, dataUrl: "data:image/png;base64,eA==",
				pageImageDataUrl: "data:image/png;base64,eA==", figures: [], textMarkdown: "The requested page" };
			},
		});
		const result = await service.previewResponse(new Request("http://localhost/api/library/preview?sourceId=src_large&page=3"));
		assert.equal(result.status, 200);
		assert.deepEqual(await result.json(), {
			ok: true, filePath, title: "textbook.pdf", ext: ".pdf", unverified: true, kind: "pdf", page: 3, totalPages: 7,
			pageImageDataUrl: "data:image/png;base64,eA==", figures: [], textMarkdown: "The requested page",
		});
	});
	it("rejects unregistered paths, path traversal, and sourceId mismatches with 403 while serving registered sources", async () => {
		await fs.mkdir(PATHS.data, { recursive: true });
		const tempDir = await fs.mkdtemp(path.join(PATHS.data, "preview-sec-"));
		const registeredEpub = path.join(tempDir, "registered.epub");
		const graphImportedXlsx = path.join(tempDir, "imported-graph.xlsx");
		const unregisteredSecret = path.join(tempDir, "unregistered-secret.txt");

		await fs.writeFile(registeredEpub, makeSampleEpub());
		await fs.writeFile(graphImportedXlsx, makeSampleXlsx());
		await fs.writeFile(unregisteredSecret, "TOP SECRET UNREGISTERED FILE");

		const previewService = createLibraryPreviewService({
			librarySources: () => [{ id: "src_reg_epub", filePath: registeredEpub }],
			graphSources: () => [{ id: "src_graph_xlsx", filePath: graphImportedXlsx }],
			policy: () => ({ restricted: false, folders: [] }),
		});

		// 1. Unregistered path -> 403
		const resUnreg = await previewService.previewResponse(
			new Request(`http://localhost/api/library/preview?filePath=${encodeURIComponent(unregisteredSecret)}&page=1`),
		);
		assert.equal(resUnreg.status, 403);

		// 2. Traversal attempt -> 403
		const traversalPath = `${tempDir}${path.sep}sub${path.sep}..${path.sep}..${path.sep}unregistered-secret.txt`;
		const resTraversal = await previewService.previewResponse(
			new Request(`http://localhost/api/library/preview?filePath=${encodeURIComponent(traversalPath)}&page=1`),
		);
		assert.equal(resTraversal.status, 403);

		// 3. Unregistered sourceId -> 403
		const resBadId = await previewService.previewResponse(
			new Request("http://localhost/api/library/preview?sourceId=src_nonexistent&page=1"),
		);
		assert.equal(resBadId.status, 403);

		// 4. Mismatched sourceId + filePath -> 403
		const resMismatch = await previewService.previewResponse(
			new Request(
				`http://localhost/api/library/preview?sourceId=src_graph_xlsx&filePath=${encodeURIComponent(registeredEpub)}&page=1`,
			),
		);
		assert.equal(resMismatch.status, 403);

		// 5. Authorized library source (.epub chapter 2) -> 200
		const resEpub = await previewService.previewResponse(
			new Request(
				`http://localhost/api/library/preview?sourceId=src_reg_epub:2:deadbeef&filePath=${encodeURIComponent(registeredEpub)}&page=2`,
			),
		);
		assert.equal(resEpub.status, 200);
		const epubBody = (await resEpub.json()) as SourcePreviewData;
		assert.equal(epubBody.ok, true);
		assert.equal(epubBody.unverified, true);
		assert.equal(epubBody.kind, "office");
		assert.equal(epubBody.ext, ".epub");
		assert.equal(epubBody.page, 2);
		assert.equal(epubBody.totalPages, 2);
		assert.match(epubBody.textMarkdown ?? "", /Vitrification & Stress/);

		// 6. Authorized graphStore source (sources.json) via route.ts GET directly -> 200
		stores.graphStore.upsertSource({
			id: "src_route_xlsx",
			filePath: graphImportedXlsx,
			importedAt: new Date().toISOString(),
		});
		const routeRes = await previewRouteGet(
			new Request(`http://localhost/api/library/preview?sourceId=src_route_xlsx&page=1`),
		);
		assert.equal(routeRes.status, 200);
		const routeBody = (await routeRes.json()) as SourcePreviewData;
		assert.equal(routeBody.ok, true);
		assert.equal(routeBody.unverified, true);
		assert.equal(routeBody.kind, "office");
		assert.match(routeBody.textMarkdown ?? "", /# Cure Matrix/);

		// Route GET also blocks unregistered files with 403
		const routeForbidden = await previewRouteGet(
			new Request(`http://localhost/api/library/preview?filePath=${encodeURIComponent(unregisteredSecret)}`),
		);
		assert.equal(routeForbidden.status, 403);
	});
});

describe("SourcePreviewDrawer and RecallSource trigger UI", () => {
	const samplePdfPayload = (page: number): SourcePreviewData => ({
		ok: true,
		title: "epoxy-handbook.pdf",
		filePath: "G:\\Materials\\epoxy-handbook.pdf",
		ext: ".pdf",
		page,
		totalPages: 3,
		unverified: true,
		kind: "pdf",
		pageImageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		figures: [
			{
				index: 0,
				bbox: { x: 80, y: 240, width: 320, height: 200 },
				dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			},
		],
		textMarkdown: `## Section ${page}\n\n| Temp | Conversion |\n| --- | --- |\n| 180 C | 0.94 |`,
	});

	it("opens SourcePreviewDrawer from RecallSource '查看原页 / View page', steps pages, and closes on Escape or backdrop", async () => {
		const requestedUrls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const urlStr = String(input);
			requestedUrls.push(urlStr);
			const u = new URL(urlStr, "http://localhost");
			const pg = Number.parseInt(u.searchParams.get("page") ?? "1", 10);
			return Response.json(samplePdfPayload(pg));
		}) as typeof fetch;

		const recallItem: RecallResult = {
			kind: "source",
			id: "src_handbook123:2:abcdef0123456789",
			title: "TTT Cure Diagram",
			snippet: "Vitrification occurs when Tg reaches the isothermal cure temperature.",
			location: {
				filePath: "G:\\Materials\\epoxy-handbook.pdf",
				page: 2,
				heading: "TTT Diagram",
			},
			score: 3.8,
			reasons: [{ code: "match", detail: "Matched: vitrification" }],
		};

		// Mount in zh-CN
		const host = await mountUi(React.createElement(RecallSource, { result: recallItem }), "zh-CN");
		const viewBtn = host.querySelector<HTMLButtonElement>('[data-testid="recall-view-page"]');
		assert.ok(viewBtn);
		assert.match(viewBtn.textContent ?? "", /查看原页/);
		assert.equal(host.querySelector('[data-testid="source-preview-drawer"]'), null);

		// Open drawer
		await act(async () => {
			viewBtn.click();
		});
		assert.equal(requestedUrls.length, 1);
		assert.match(requestedUrls[0]!, /sourceId=src_handbook123/);
		assert.match(requestedUrls[0]!, /page=2/);

		const drawer = host.querySelector('[data-testid="source-preview-drawer"]');
		assert.ok(drawer);
		assert.equal(
			host.querySelector('[data-testid="source-preview-unverified"]')?.textContent,
			"外部资料·待核验",
		);
		assert.equal(
			host.querySelector('[data-testid="source-preview-page-indicator"]')?.textContent,
			"第 2 / 3 页",
		);
		assert.ok(host.querySelector('[data-testid="source-preview-page-image"]'));
		assert.ok(host.querySelector('[data-testid="source-preview-figure-0"]'));
		assert.match(host.querySelector('[data-testid="source-preview-markdown"]')?.textContent ?? "", /Section 2/);
		assert.match(host.querySelector('[data-testid="source-preview-markdown"]')?.textContent ?? "", /0\.94/);

		// Step to next page (page 3 of 3)
		const nextBtn = host.querySelector<HTMLButtonElement>('[data-testid="source-preview-next"]')!;
		await act(async () => {
			nextBtn.click();
		});
		assert.equal(
			host.querySelector('[data-testid="source-preview-page-indicator"]')?.textContent,
			"第 3 / 3 页",
		);
		assert.equal(nextBtn.disabled, true);

		// Close via Escape key
		await act(async () => {
			const escEvent = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), {
				key: "Escape",
			});
			document.dispatchEvent(escEvent);
		});
		assert.equal(host.querySelector('[data-testid="source-preview-drawer"]'), null);

		// Re-open in English and verify English copy + backdrop close
		let closed = false;
		const enHost = await mountUi(
			React.createElement(SourcePreviewDrawer, {
				open: true,
				sourceId: "src_handbook123",
				filePath: "G:\\Materials\\epoxy-handbook.pdf",
				initialPage: 1,
				title: "Epoxy Handbook",
				onClose: () => {
					closed = true;
				},
			}),
			"en",
		);
		assert.equal(
			enHost.querySelector('[data-testid="source-preview-unverified"]')?.textContent,
			"Unverified source",
		);
		assert.equal(
			enHost.querySelector('[data-testid="source-preview-page-indicator"]')?.textContent,
			"Page 1 of 3",
		);
		const prevBtn = enHost.querySelector<HTMLButtonElement>('[data-testid="source-preview-prev"]')!;
		assert.equal(prevBtn.disabled, true);

		const backdrop = enHost.querySelector<HTMLDivElement>('[data-testid="source-preview-backdrop"]')!;
		await act(async () => {
			backdrop.click();
		});
		assert.equal(closed, true);
	});

	it("renders a clear localized forbidden alert when /api/library/preview returns 403", async () => {
		globalThis.fetch = (async () =>
			Response.json({ ok: false, error: "Forbidden" }, { status: 403 })) as typeof fetch;

		const host = await mountUi(
			React.createElement(SourcePreviewDrawer, {
				open: true,
				filePath: "G:\\Unregistered\\secret.pdf",
				initialPage: 1,
				onClose: () => {},
			}),
			"en",
		);
		const alert = host.querySelector('[role="alert"]');
		assert.ok(alert);
		assert.match(alert.textContent ?? "", /Access denied: this file is not registered/);
	});
});
