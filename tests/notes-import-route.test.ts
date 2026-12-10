import assert from "node:assert/strict";
import { after, it } from "node:test";
import { POST } from "../app/api/graph/import/route.ts";
import { extraction, sourceDirectory } from "../src/server/index.ts";
import { ModelsNotConfiguredError, ProviderKeyMissingError } from "../src/core/settings.ts";
import { createExtractionPipeline, NotesImportError } from "../src/agent/subagents/extraction.ts";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { stores } from "../src/server/stores.ts";
import type { GraphStore } from "../src/core/ports.ts";
import type { CoverageEntry, GraphNode, GraphChain, NotesSource, SessionCheckpoint } from "../src/core/contracts.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";
import { headlessOverride, realHeadless } from "../src/agent/subagents/headless.ts";

const original = extraction.importNotes;
after(() => { extraction.importNotes = original; });
function request(names: string[]) {
	const form = new FormData();
	for (const name of names) form.append("files", new File(["identical text"], name));
	return new Request("http://localhost/api/graph/import", { method: "POST", body: form });
}

it("route keeps three-worker batching, request positions and mixed per-file outcomes/config details", async () => {
	let active = 0;
	let peak = 0;
	const outcomeOf: Record<string, NotesImportError["outcome"]> = { "failed.md": "failed", "partial.md": "partial", "aborted.md": "aborted", "busy.md": "busy" };
	extraction.importNotes = async ({ filePath }) => {
		active++; peak = Math.max(peak, active);
		try {
			await new Promise((resolve) => setTimeout(resolve, filePath === "slow.md" ? 25 : 1));
			if (filePath === "models.md") throw new ModelsNotConfiguredError(["cheap"]);
			if (filePath === "key.md") throw new ProviderKeyMissingError("openai", ["cheap"]);
			if (filePath in outcomeOf) throw new NotesImportError(outcomeOf[filePath]!, { nodes: 2, chains: 1 }, `synthetic ${filePath}`);
			if (filePath === "unknown.md") throw new Error("synthetic unknown error");
			return { nodes: 0, chains: 0 };
		} finally { active--; }
	};
	const names = ["slow.md", "same.md", "same.md", "failed.md", "partial.md", "aborted.md", "busy.md", "models.md", "key.md", "unknown.md"];
	const response = await POST(request(names));
	assert.equal(response.status, 200);
	const { results } = await response.json();
	assert.equal(peak, 3);
	assert.notEqual(results[0].requestIndex, 0, "out-of-order completion remains supported");
	assert.equal(results.length, names.length);
	for (const [requestIndex, filePath] of names.entries()) {
		const result = results.find((r: { requestIndex: number }) => r.requestIndex === requestIndex);
		assert.equal(result.filePath, filePath);
		if (filePath in outcomeOf) {
			assert.equal(result.outcome, outcomeOf[filePath]);
			assert.equal(result.ok, false);
			assert.deepEqual(result.stats, { nodes: 2, chains: 1 });
		} else if (["slow.md", "same.md"].includes(filePath)) {
			assert.equal(result.outcome, "completed"); assert.equal(result.ok, true);
		} else { assert.equal(result.ok, false); assert.equal(result.outcome, "failed"); }
	}
	assert.deepEqual(results.find((r: { filePath: string }) => r.filePath === "models.md").missing, ["cheap"]);
	const key = results.find((r: { filePath: string }) => r.filePath === "key.md");
	assert.equal(key.code, "provider_key_missing"); assert.equal(key.provider, "openai"); assert.deepEqual(key.slots, ["cheap"]);
});

it("simultaneous uploads of identical bytes at different paths complete with one source and extraction record", async () => {
	const nodes: GraphNode[] = [];
	const chains: GraphChain[] = [];
	const checkpoints: SessionCheckpoint[] = [];
	const coverage: CoverageEntry[] = [];
	const sources = new Map<string, NotesSource>();
	const graphStore: GraphStore = {
		appendNode: (node) => { nodes.push(node); }, readNodes: () => [...nodes],
		appendChain: (chain) => { chains.push(chain); }, readChains: () => [...chains],
		appendCheckpoint: (checkpoint) => { checkpoints.push(checkpoint); }, readCheckpoints: () => [...checkpoints],
		appendCoverage: (entry) => { coverage.push(entry); }, readCoverage: () => [...coverage],
		upsertSource: (source) => { sources.set(source.id, { ...source, extractions: sources.get(source.id)?.extractions ?? [] }); },
		readSources: () => [...sources.values()],
		deleteSources: (ids) => [...ids].reduce((count, id) => count + Number(sources.delete(id)), 0),
		appendSourceUsage: (id, usage) => { sources.get(id)!.extractions!.push(usage); },
		readPositions: () => ({}), writePositions: () => {}, rewriteLedgers: () => {},
	};
	let calls = 0;
	const pipeline = createExtractionPipeline({ chatStore: stores.chatStore, graphStore,
		engineFor: (role) => {
			const faux = createFauxCore({});
			faux.setResponses([() => {
				if (role === "extractor") calls++;
				return fauxAssistantMessage([fauxToolCall(role === "extractor" ? "submit_findings" : "submit_review", role === "extractor" ? {
					propositions: [{ id: "p1", name: "Synthetic import", statement: "Identical content has one source.", aliases: [] }], chains: [],
				} : { links: [] })], { stopReason: "toolUse" });
			}]);
			return { model: faux.getModel(), streamFn: faux.streamSimple };
		},
	});
	extraction.importNotes = pipeline.importNotes;
	const names = ["1.md", "1.1.md", "1 notes.md", "1.1 notes.md"];
	const responses = await Promise.all([POST(request(names)), POST(request(names))]);
	for (const response of responses) {
		const { results } = await response.json();
		assert.equal(results.length, 4);
		assert.ok(results.every((r: { ok: boolean; outcome: string }) => r.ok && r.outcome === "completed"));
	}
	assert.equal(calls, 1);
	assert.equal(nodes.length, 1);
	assert.equal(sources.size, 1);
	assert.ok([...sources.values()].every((source) => source.extractions?.length === 1 && source.contentFp?.length === 64));
});

it("route returns 400 without files", async () => {
	const response = await POST(request([]));
	assert.equal(response.status, 400);
	assert.deepEqual(await response.json(), { results: [], error: "no files" });
});

function upload(files: { name: string; bytes: Uint8Array<ArrayBuffer> | string }[]) {
	const form = new FormData();
	for (const { name, bytes } of files) form.append("files", new File([bytes], name));
	return new Request("http://localhost/api/graph/import", { method: "POST", body: form });
}

it("native PDF rendering sends image-only pages to OCR and merges text in page order", async (t) => {
	const received: string[] = [];
	extraction.importNotes = async ({ text }) => { received.push(text); return { nodes: 1, chains: 0 }; };
	t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
		const { pages } = JSON.parse(options.body as string);
		assert.deepEqual(pages.map((p: { page: number }) => p.page), [1]);
		assert.deepEqual(Buffer.from(pages[0].pngBase64, "base64").subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
		return Response.json({ pages: [{ page: 1, text: "Recognized scan", confidence: 0.99, boxCount: 1, needsVision: false }] });
	});
	const mixed = tinyPdf([{ image: true }, { runs: [{ text: "Week 3", x: 72, y: 700, size: 20 }, { text: "Plants make sugar.", x: 72, y: 660 }] }]);
	const response = await POST(upload([{ name: "lecture.pdf", bytes: mixed }, { name: "notes.md", bytes: "# plain notes" },
		{ name: "scan.pdf", bytes: tinyPdf([{ image: true }]) }]));
	const { results } = await response.json();
	assert.deepEqual(received.sort(), ["# plain notes", "--- Page 1 ---\n\nRecognized scan", "--- Page 1 ---\n\nRecognized scan\n\n--- Page 2 ---\n\n# Week 3\n\nPlants make sugar."]);
	const byName = (name: string) => results.find((r: { filePath: string }) => r.filePath === name);
	assert.equal(byName("lecture.pdf").outcome, "completed");
	assert.equal(byName("scan.pdf").outcome, "completed");
	assert.equal(byName("lecture.pdf").notice, "Scanned pages may have errors.");
	assert.equal(byName("notes.md").notice, undefined, "text files carry no notice");
});

it("a scan with no usable OCR returns every engine's reason as the file error", async (t) => {
	headlessOverride.current = { ...realHeadless, renderPdfPages: async () => [{ page: 1, png: Buffer.from("raster the Windows decoder cannot open") }] };
	t.after(() => { headlessOverride.current = undefined; });
	t.mock.method(globalThis, "fetch", async () => new Response("local OCR offline", { status: 503 }));
	const received: string[] = [];
	extraction.importNotes = async ({ filePath }) => { received.push(filePath); return { nodes: 0, chains: 0 }; };
	const response = await POST(upload([{ name: "failed-scan.pdf", bytes: tinyPdf([{ image: true }]) }, { name: "notes.md", bytes: "other file" }]));
	assert.equal(response.status, 200);
	const { results } = await response.json();
	const scan = results.find((r: { filePath: string }) => r.filePath === "failed-scan.pdf");
	assert.equal(scan.ok, false);
	assert.match(scan.error, /Page 1: RapidOCR: HTTP 503: local OCR offline \| Vision: No vision or strong model is configured \| Windows OCR: \S/);
	assert.deepEqual(received, ["notes.md"]);
});

it("PDFs are known by their bytes, not their names", async () => {
	const received: string[] = [];
	extraction.importNotes = async ({ text }) => { received.push(text); return { nodes: 0, chains: 0 }; };
	const pdf = tinyPdf([{ runs: [{ text: "Inside a misnamed file", x: 72, y: 700 }] }]);
	await POST(upload([{ name: "renamed.txt", bytes: pdf }, { name: "fake.pdf", bytes: "just text" }]));
	assert.deepEqual(received.sort(), ["--- Page 1 ---\n\nInside a misnamed file", "just text"]);
});

it("all accepted text extensions preserve ordinary multilingual UTF-8 notes, including uppercase names", async () => {
	const received = new Map<string, string>();
	extraction.importNotes = async ({ filePath, text }) => { received.set(filePath, text); return { nodes: 0, chains: 0 }; };
	const text = "# Notes — café, Ελληνικά, 中文, 日本語 📚\r\n\t$\\alpha + \\beta$\n";
	const names = ["notes.TXT", "notes.MD", "notes.MARKDOWN", "notes.RST", "notes.ORG", "notes.ADOC", "notes.TEX"];
	const response = await POST(upload(names.map((name) => ({ name, bytes: text }))));
	assert.equal(response.status, 200);
	const { results } = await response.json();
	assert.equal(results.length, names.length);
	assert.ok(results.every((r: { ok: boolean; outcome: string }) => r.ok && r.outcome === "completed"));
	assert.equal(received.size, names.length);
	for (const name of names) assert.equal(received.get(name), text, name);
});

it("types with no parser and non-text notes are refused before registration or extraction", async () => {
	let imports = 0;
	const registered: string[] = [];
	extraction.importNotes = async () => { imports++; return { nodes: 0, chains: 0 }; };
	const realRegister = sourceDirectory.registerImport;
	sourceDirectory.registerImport = (filePath) => { registered.push(filePath); };
	try {
		const pdf = tinyPdf([{ runs: [{ text: "Slide text", x: 72, y: 700 }] }]);
		const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]);
		const { results } = await (await POST(upload([{ name: "deck.xyz", bytes: "plain words" }, { name: "slides.xyz", bytes: pdf }, { name: "notes.txt", bytes: zip }]))).json();
		assert.deepEqual(results.map((r: { filePath: string; ok: boolean; outcome: string; error: string }) => [r.filePath, r.ok, r.outcome, r.error]).sort(), [
			["deck.xyz", false, "failed", "No parser is available for this file type."],
			["notes.txt", false, "failed", "This file isn't plain text."],
			["slides.xyz", false, "failed", "No parser is available for this file type."],
		]);
		assert.equal(imports, 0); assert.deepEqual(registered, []);
	} finally { sourceDirectory.registerImport = realRegister; }
});

it("UTF-16 LE and BE BOMs preserve the original note, even when no zero byte occurs", async () => {
	const received = new Map<string, string>();
	extraction.importNotes = async ({ filePath, text }) => { received.set(filePath, text); return { nodes: 0, chains: 0 }; };
	const notes = "A\n中文 🍵\r\n";
	const bytes = Buffer.from(`\ufeff${notes}`, "utf16le");
	const response = await POST(upload([
		{ name: "le.txt", bytes: new Uint8Array(bytes) },
		{ name: "be.txt", bytes: new Uint8Array(bytes.swap16()) },
		{ name: "no-zero.txt", bytes: new Uint8Array(Buffer.from("\ufeff中文", "utf16le")) },
	]));
	assert.ok((await response.json()).results.every((r: { ok: boolean }) => r.ok));
	assert.equal(received.get("le.txt"), notes);
	assert.equal(received.get("be.txt"), notes);
	assert.equal(received.get("no-zero.txt"), "中文");
});

it("only a zero byte in the first 8 KiB makes an unmarked file not plain text", async () => {
	const received: string[] = [];
	extraction.importNotes = async ({ filePath }) => { received.push(filePath); return { nodes: 0, chains: 0 }; };
	const text = (nulAt: number) => { const bytes = new Uint8Array(8193).fill(0x61); bytes[nulAt] = 0; return bytes; };
	const { results } = await (await POST(upload([{ name: "inside.txt", bytes: text(8191) }, { name: "outside.txt", bytes: text(8192) }]))).json();
	const byName = (name: string) => results.find((r: { filePath: string }) => r.filePath === name);
	assert.equal(byName("inside.txt").error, "This file isn't plain text.");
	assert.equal(byName("outside.txt").outcome, "completed");
	assert.deepEqual(received, ["outside.txt"]);
});

it("a PDF is still converted when its bytes hold a zero byte", async () => {
	const received: string[] = [];
	extraction.importNotes = async ({ text }) => { received.push(text); return { nodes: 0, chains: 0 }; };
	const pdf = tinyPdf([{ runs: [{ text: "Binary header", x: 72, y: 700 }] }]);
	const response = await POST(upload([{ name: "binary.pdf", bytes: new Uint8Array([...pdf, 0]) }]));
	assert.equal((await response.json()).results[0].outcome, "completed");
	assert.deepEqual(received, ["--- Page 1 ---\n\nBinary header"]);
});

it("blank and unreadable PDFs fail before any model call", async () => {
	let calls = 0;
	extraction.importNotes = async () => { calls++; return { nodes: 0, chains: 0 }; };
	const response = await POST(upload([
		{ name: "blank.pdf", bytes: tinyPdf([{}]) },
		{ name: "broken.pdf", bytes: "%PDF-1.4\nnot really a pdf" },
	]));
	const { results } = await response.json();
	assert.equal(calls, 0);
	const errorOf = (name: string) => results.find((r: { filePath: string }) => r.filePath === name);
	for (const [name, error] of [["blank.pdf", "This PDF is blank or contains no extractable text."], ["broken.pdf", "Could not open this PDF."]] as const) {
		assert.equal(errorOf(name).ok, false);
		assert.equal(errorOf(name).outcome, "failed");
		assert.equal(errorOf(name).error, error);
	}
});

it("an unrenderable scan reports the cause, while a mixed PDF keeps its readable pages", async (t) => {
	headlessOverride.current = { ...realHeadless, renderPdfPages: async () => { throw new Error("Renderer is unavailable"); } };
	t.after(() => { headlessOverride.current = undefined; });
	extraction.importNotes = async () => ({ nodes: 0, chains: 0 });
	const text = { runs: [{ text: "Text page", x: 72, y: 600 }] };
	const response = await POST(upload([
		{ name: "mixed.pdf", bytes: tinyPdf([{ image: "mask" }, {}, text, { image: "inline" }]) },
		{ name: "scan.pdf", bytes: tinyPdf([{ image: true }]) },
		{ name: "text.pdf", bytes: tinyPdf([text]) },
	]));
	const { results } = await response.json();
	const byName = (name: string) => results.find((r: { filePath: string }) => r.filePath === name);
	assert.equal(byName("mixed.pdf").ok, true);
	assert.equal(byName("mixed.pdf").notice, "Scanned pages may have errors.\nImage-only pages 1, 4: Renderer is unavailable");
	assert.equal(byName("scan.pdf").ok, false);
	assert.match(byName("scan.pdf").error, /Renderer is unavailable/);
	assert.equal(byName("text.pdf").notice, "Scanned pages may have errors.");
});

for (const sizes of [[30], [15, 15]]) it(`imports ${sizes.join(" + ")} MiB of text through multipart`, async () => {
	const received: number[] = [];
	extraction.importNotes = async ({ text }) => { received.push(text.length); return { nodes: 0, chains: 0 }; };
	const files = sizes.map((size, index) => ({ name: `${index}.txt`, bytes: new Uint8Array(size * 1024 * 1024).fill(0x61) }));
	const req = upload(files);
	req.headers.set("content-length", "1");
	const response = await POST(req);
	assert.equal(response.status, 200);
	assert.deepEqual(received, files.map(({ bytes }) => bytes.length));
	assert.ok((await response.json()).results.every((r: { ok: boolean }) => r.ok));
});

it("imports text on the 1001st PDF page", async () => {
	const received: string[] = [];
	extraction.importNotes = async ({ text }) => { received.push(text); return { nodes: 0, chains: 0 }; };
	const bytes = tinyPdf([...Array.from({ length: 1000 }, () => ({})), { runs: [{ text: "Last page", x: 72, y: 700 }] }]);
	const response = await POST(upload([{ name: "long.pdf", bytes }]));
	assert.equal((await response.json()).results[0].outcome, "completed");
	assert.deepEqual(received, ["--- Page 1001 ---\n\nLast page"]);
});

it("malformed or proxy-truncated multipart is refused before any file enters the pipeline", async () => {
	let calls = 0;
	extraction.importNotes = async () => { calls++; return { nodes: 0, chains: 0 }; };
	const complete = upload([{ name: "first.md", bytes: "valid first file" }, { name: "second.md", bytes: "second file" }]);
	const bytes = new Uint8Array(await complete.arrayBuffer());
	for (const req of [
		new Request(complete.url, { method: "POST", body: bytes.slice(0, -20), headers: complete.headers }),
		new Request(complete.url, { method: "POST", body: "not multipart" }),
		new Request(complete.url, { method: "POST" }),
	]) {
		const response = await POST(req);
		assert.equal(response.status, 400);
		const body = await response.json();
		assert.deepEqual(body.results, []);
		assert.match(body.error, /^Could not read the upload: .+/);
	}
	assert.equal(calls, 0);
});
