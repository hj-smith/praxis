import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { GET as healthGET } from "../app/api/health/route.ts";
import { GET as notebookGET } from "../app/api/language/notebook/route.ts";
import { PATHS } from "../config.ts";
import { createLibraryService, type LibraryIndexSummary } from "../src/server/library.ts";
import { headlessOverride, realHeadless } from "../src/agent/subagents/headless.ts";
import { normalizeOcrText, ocrPdfImagePages } from "../src/server/office-ocr.ts";
import { createRecallService } from "../src/server/recall.ts";
import zlib from "node:zlib";
import { createRecallStore } from "../src/store/recall.ts";
import type { LibraryRoot } from "../src/core/recall.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

async function fixture() {
	await fs.mkdir(PATHS.data, { recursive: true });
	const directory = await fs.mkdtemp(path.join(PATHS.data, "library-"));
	const library = path.join(directory, "materials");
	await fs.mkdir(library);
	const file = path.join(directory, "recall", "libraries.json");
	const reads: string[] = [];
	const calls: Array<{ paths: string[]; extract: boolean }> = [];
	let allowed: string[] = [];
	let restricted = false;
	let beforeRead: (filePath: string) => Promise<void> = async () => {};
	let indexer: (changed: string[], extract: boolean) => Promise<LibraryIndexSummary[]> = async () =>
		service.readLibrarySources().map((source) => ({ filePath: source.filePath, chunks: 2, embedded: 1 }));
	const service = createLibraryService({
		file,
		policy: () => ({ restricted, folders: allowed }),
		readSource: async (filePath) => { reads.push(filePath); await beforeRead(filePath); return fs.readFile(filePath); },
		indexer: async (paths, extract) => { calls.push({ paths, extract }); return indexer(paths, extract); },
	});
	async function source(name: string, text: string | Uint8Array) {
		const filePath = path.join(library, name);
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, text);
		return filePath;
	}
	async function roots(): Promise<LibraryRoot[]> {
		return (JSON.parse(await fs.readFile(file, "utf8")) as { roots: LibraryRoot[] }).roots;
	}
	return {
		directory, library, file, reads, calls, service, source, roots,
		setIndexer: (value: typeof indexer) => { indexer = value; },
		onRead: (value: typeof beforeRead) => { beforeRead = value; },
		restrict: (folders: string[]) => { restricted = true; allowed = folders; },
	};
}

const request = (body: object) => new Request("http://test/api/library", {
	method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

describe("local library scanning", () => {
	it("answers health and library requests within one second while indexing a 40 MiB text", async (t) => {
		await fs.mkdir(PATHS.data, { recursive: true });
		const directory = await fs.mkdtemp(path.join(PATHS.data, "library-latency-"));
		const materials = path.join(directory, "materials");
		await fs.mkdir(materials);
		t.after(() => fs.rm(directory, { recursive: true, force: true }));
		const file = path.join(materials, "large.txt");
		const handle = await fs.open(file, "w");
		const block = Buffer.alloc(64 * 1024, "A thermal boundary layer changes the temperature gradient. ");
		try {
			for (let i = 0; i < 640; i++) await handle.write(block);
			const marker = Buffer.from(" Unique search term interstitialmagnetometry. ");
			await handle.write(marker, 0, marker.length, 40 * 1024 ** 2 - marker.length);
		} finally { await handle.close(); }
		const dataRead = Promise.withResolvers<void>();
		const cache = createRecallStore(path.join(directory, "index"));
		const service = createRecallService({
			chatStore: { listChats: () => [], getChat: () => null },
			graphStore: { readNodes: () => [], readChains: () => [], readSources: () => [] },
			cache, policy: () => ({ restricted: false, folders: [] }),
			librarySources: () => library.readLibrarySources(),
			readSource: async (source) => {
				const text = await fs.readFile(source);
				dataRead.resolve();
				return text;
			},
		});
		const library = createLibraryService({
			file: path.join(directory, "roots.json"),
			policy: () => ({ restricted: false, folders: [] }),
			indexer: async () => {
				const index = await service.index(false, false);
				return [{ filePath: file, chunks: index.documents.length }];
			},
		});
		const server = createServer(async (request, response) => {
			const routes = { "/api/health": healthGET, "/api/language/notebook": notebookGET, "/api/library": library.response };
			const handler = routes[request.url as keyof typeof routes];
			const result = handler();
			response.writeHead(result.status, Object.fromEntries(result.headers));
			response.end(await result.text());
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => { server.closeAllConnections(); server.close(); });
		const port = (server.address() as { port: number }).port;
		library.add([materials]);
		let finished = false;
		const settled = library.settled().then(() => { finished = true; });
		await dataRead.promise;
		const started = performance.now();
		const [health, overview, notebook] = await Promise.all(["/api/health", "/api/library", "/api/language/notebook"].map(async (route) => {
			const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(1000) });
			assert.equal(response.status, 200);
			return response.json();
		}));
		assert.deepEqual(health, { ok: true });
		assert.equal(overview.roots[0].status, "embedding");
		assert.ok(Array.isArray(notebook.entries));
		assert.ok(!finished && performance.now() - started < 1000);
		await settled;
		const [root] = library.list();
		assert.equal(root!.status, "idle");
		assert.ok(root!.files[0]!.chunks > 50_000);
		const results = await service.recall("interstitialmagnetometry");
		assert.match(results[0]?.snippet ?? "", /interstitialmagnetometry/);
	});

	it("adds a directory asynchronously, keeps only metadata, and uses extraction-compatible stable source ids", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.md", "# 交联\n交联导致收缩。全文不应写入 libraries.json。");
		const added = f.service.add([f.library]);
		assert.equal(added[0]!.status, "scanning");
		assert.equal(added[0]!.lastScan, null);
		await f.service.settled();
		const root = (await f.roots())[0]!;
		assert.equal(root.extract, false);
		assert.equal(root.status, "idle");
		assert.equal(root.changed, 1);
		assert.equal(root.processed, 1);
		assert.ok(root.lastScan);
		assert.equal(root.files[0]!.chunks, 2);
		assert.equal(root.files[0]!.embedded, 1);
		const sources = f.service.readLibrarySources();
		assert.deepEqual(sources, [{
			id: `src_${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`,
			filePath, contentFp: root.files[0]!.hash,
		}]);
		assert.doesNotMatch(await fs.readFile(f.file, "utf8"), /全文不应写入/);
		assert.deepEqual(f.calls, [{ paths: [filePath], extract: false }]);
	});

	it("rescans one root and all roots using saved modes without re-extracting unchanged files", async () => {
		const f = await fixture();
		const a = await f.source("a.md", "First note");
		const b = await f.source("b.txt", "Second note");
		const indexOnly = path.join(f.directory, "index-only.md");
		await fs.writeFile(indexOnly, "Reference only");
		const id = f.service.add([f.library], true)[0]!.id;
		f.service.add([indexOnly], false);
		await f.service.settled();
		assert.deepEqual((await f.roots()).map((root) => root.extract), [true, false]);
		const original = (await f.roots())[0]!.files;
		await f.service.scanResponse(request({ id }));
		await f.service.settled();
		assert.equal(f.reads.length, 3);
		assert.equal((await f.roots())[0]!.changed, 0);
		assert.deepEqual((await f.roots())[0]!.files, original);
		assert.deepEqual(f.calls[2], { paths: [], extract: true });
		await fs.writeFile(a, "First note was changed and expanded.");
		await fs.writeFile(indexOnly, "Updated reference only");
		await f.service.scanResponse(request({}));
		await f.service.settled();
		assert.equal(f.reads.length, 5);
		assert.equal((await f.roots())[0]!.changed, 1);
		assert.deepEqual(f.calls.slice(3), [{ paths: [a], extract: true }, { paths: [indexOnly], extract: false }]);
		assert.equal((await f.roots())[0]!.files.find((file) => file.filePath === b)!.hash, original[1]!.hash);
	});

	it("a metadata-only touch checks the hash and preserves the original counts without reporting a content change", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.md", "Unchanged content");
		const id = f.service.add([filePath])[0]!.id;
		await f.service.settled();
		const before = (await f.roots())[0]!.files[0]!;
		const stamp = new Date(Date.now() + 3000);
		await fs.utimes(filePath, stamp, stamp);
		f.setIndexer(async () => []);
		f.service.scan(id);
		await f.service.settled();
		const after = (await f.roots())[0]!.files[0]!;
		assert.equal(f.reads.length, 2);
		assert.equal(after.hash, before.hash);
		assert.equal(after.chunks, before.chunks);
		assert.equal(after.embedded, before.embedded);
		assert.notEqual(after.mtimeMs, before.mtimeMs);
		assert.deepEqual(f.calls[1]!.paths, []);
	});

	it("indexes large files and follows canonical symlinks once while skipping protected paths and unsupported formats", async () => {
		const f = await fixture();
		await f.source(".git/secret.md", "Do not index git internals");
		await f.source(".hidden/private.txt", "Hidden material");
		await f.source("node_modules/package/readme.md", "Dependency material");
		await f.source(".env", "LIBRARY_SECRET_SENTINEL=never-read");
		const unsupported = await f.source("picture.png", "Not a supported text source");
		const large = await f.source("large.txt", "");
		await fs.truncate(large, 40 * 1024 * 1024);
		const note = await f.source("readable.html", "<h1>Readable note</h1>");
		const noteLink = path.join(f.library, "note-link.html");
		await fs.symlink(note, noteLink, "file");
		await fs.mkdir(path.join(f.directory, "other"));
		const linkedNote = path.join(f.directory, "other", "linked.txt");
		await fs.writeFile(linkedNote, "Reached through the directory link");
		await fs.symlink(path.dirname(linkedNote), path.join(f.library, "other"), "junction");
		await fs.symlink(f.library, path.join(f.library, "self"), "junction");
		f.service.add([f.library]);
		await f.service.settled();
		assert.deepEqual(new Set(f.reads), new Set([large, note, linkedNote]));
		assert.equal(f.reads.length, 3);
		const files = (await f.roots())[0]!.files;
		assert.equal(files.length, 5);
		assert.match(files.find((file) => file.filePath.endsWith(".env"))!.reason!, /protected|denied/i);
		assert.equal(files.find((file) => file.filePath === unsupported)!.reason, "Unsupported format");
		assert.equal(files.find((file) => file.filePath === large)!.status, "ready");
		assert.equal(f.service.readLibrarySources().length, 3);
		const batch = await f.service.addResponse(request({ paths: [path.join(f.library, ".env"), note] }));
		assert.equal(batch.status, 202);
		const registered = await batch.json();
		assert.equal(registered.added.length, 1);
		assert.match(registered.errors[0].error, /protected|denied/i);
	});

	it("rechecks current source permissions for cached files without reading protected content", async () => {
		const f = await fixture();
		await f.source("notes.md", "Public learning note");
		const id = f.service.add([f.library])[0]!.id;
		await f.service.settled();
		assert.equal(f.service.readLibrarySources().length, 1);
		const other = path.join(f.directory, "other");
		await fs.mkdir(other);
		f.restrict([other]);
		assert.equal(f.service.readLibrarySources().length, 1);
		f.service.scan(id);
		await f.service.settled();
		assert.equal(f.reads.length, 1);
		assert.equal((await f.roots())[0]!.files[0]!.status, "skipped");
	});

	it("does not drop old sources midway through a rescan, then removes deleted files in the final snapshot", async () => {
		const f = await fixture();
		const a = await f.source("a.md", "First material");
		const b = await f.source("b.txt", "Second material");
		const id = f.service.add([f.library])[0]!.id;
		await f.service.settled();
		await fs.writeFile(a, "Expanded first material");
		let release!: () => void;
		let entered!: () => void;
		const reading = new Promise<void>((resolve) => { entered = resolve; });
		const resume = new Promise<void>((resolve) => { release = resolve; });
		f.onRead(async () => { entered(); await resume; });
		f.service.scan(id);
		await reading;
		assert.deepEqual(f.service.readLibrarySources().map((source) => source.filePath), [a, b]);
		assert.equal((await f.roots())[0]!.status, "scanning");
		release();
		await f.service.settled();
		await fs.unlink(b);
		f.service.scan(id);
		await f.service.settled();
		assert.deepEqual(f.service.readLibrarySources().map((source) => source.filePath), [a]);
		assert.equal((await f.roots())[0]!.files.length, 1);
	});

	it("records scanned-PDF skips and conversion failures, and keeps supported failed sources available for retry", async () => {
		const f = await fixture();
		const scan = await f.source("scan.pdf", tinyPdf([{ image: true }]));
		const broken = await f.source("broken.pdf", "Broken PDF");
		f.setIndexer(async () => [
			{ filePath: scan, chunks: 0, reason: "Scanned PDF: no text layer" },
			{ filePath: broken, chunks: 0, embedded: 0, reason: "PDF conversion failed" },
		]);
		const id = f.service.add([f.library])[0]!.id;
		await f.service.settled();
		const files = (await f.roots())[0]!.files;
		assert.equal(files.find((file) => file.filePath === scan)!.status, "skipped");
		assert.equal(files.find((file) => file.filePath === broken)!.status, "failed");
		assert.equal(f.service.readLibrarySources().length, 2);
		f.setIndexer(async () => [
			{ filePath: scan, chunks: 1, embedded: 1 }, { filePath: broken, chunks: 1, embedded: 0 },
		]);
		f.service.scan(id);
		await f.service.settled();
		assert.equal((await f.roots())[0]!.changed, 0);
		assert.equal(f.reads.length, 2);
		assert.ok((await f.roots())[0]!.files.every((file) => file.status === "ready"));
	});

	it("first GET starts synchronized roots once per service process and preserves disabled roots", async () => {
		const f = await fixture();
		await f.source("notes.md", "Learning material");
		f.service.add([f.library]);
		await f.service.settled();
		const saved = await f.roots();
		await fs.writeFile(f.file, JSON.stringify({ roots: [saved[0], { ...saved[0], id: "disabled", sync: false }] }));
		const calls: string[][] = [];
		const restarted = createLibraryService({
			file: f.file, policy: () => ({ restricted: false, folders: [] }),
			indexer: async (paths) => { calls.push(paths); return []; },
		});
		assert.equal(restarted.response().status, 200);
		await restarted.settled();
		assert.equal(calls.length, 1);
		restarted.response();
		restarted.response();
		await restarted.settled();
		assert.equal(calls.length, 1);
		assert.equal(restarted.list().find((root) => root.id === "disabled")!.lastScan, saved[0]!.lastScan);
	});

	it("restarts interrupted scanning and embedding even when sync is disabled", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		const scanningPath = await f.source("scanning.md", "File scan interrupted");
		const embeddingPath = await f.source("embedding.md", "Hash saved, extraction interrupted");
		f.setIndexer(async () => { throw new Error("Indexing interrupted"); });
		f.service.add([scanningPath, embeddingPath], true);
		await f.service.settled();
		const [scanning, embedding] = await f.roots();
		assert.ok(embedding!.files[0]!.hash);
		await fs.writeFile(f.file, JSON.stringify({ roots: [
			{ ...scanning, sync: false, status: "scanning", files: [] },
			{ ...embedding, sync: false, status: "embedding" },
		] }));
		const calls: typeof f.calls = [];
		const restarted = createLibraryService({
			file: f.file, policy: () => ({ restricted: false, folders: [] }),
			indexer: async (paths, extract) => {
				calls.push({ paths, extract });
				return paths.map((filePath) => ({ filePath, chunks: 1 }));
			},
		});
		assert.deepEqual(restarted.list().map((root) => root.status), ["scanning", "scanning"]);
		await restarted.settled();
		assert.deepEqual(restarted.list().map((root) => root.status), ["idle", "idle"]);
		assert.deepEqual(calls, [{ paths: [scanningPath], extract: true }, { paths: [embeddingPath], extract: true }]);
	});

	it("restoring a chat uses saved extraction for new and edited files without visiting the library GET", async () => {
		const f = await fixture();
		const existing = await f.source("existing.md", "Previously indexed material");
		const edited = await f.source("edited.md", "Original material");
		f.service.add([f.library], true);
		await f.service.settled();
		const added = await f.source("added.txt", "Added while the application was closed");
		await fs.writeFile(edited, "Edited while the application was closed");
		const reads: string[] = [];
		const calls: typeof f.calls = [];
		const restarted = createLibraryService({
			file: f.file, policy: () => ({ restricted: false, folders: [] }),
			readSource: async (filePath) => { reads.push(filePath); return fs.readFile(filePath); },
			indexer: async (paths, extract) => {
				calls.push({ paths, extract });
				return restarted.readLibrarySources().map((source) => ({ filePath: source.filePath, chunks: 1, embedded: 0 }));
			},
		});
		assert.deepEqual(restarted.readLibrarySources().map((source) => source.filePath), [edited, existing]);
		assert.equal(calls.length, 0);
		await restarted.settled();
		assert.deepEqual(reads, [added, edited]);
		assert.deepEqual(calls, [{ paths: [added, edited], extract: true }]);
		assert.deepEqual(restarted.readLibrarySources().map((source) => source.filePath), [added, edited, existing]);
		restarted.response();
		restarted.readLibrarySources();
		await restarted.settled();
		assert.equal(calls.length, 1);
	});

	it("keeps roots unique and queues separate roots while forwarding only explicitly requested extraction", async () => {
		const f = await fixture();
		const a = await f.source("a.md", "A note");
		const b = await f.source("b.txt", "B note");
		let active = 0;
		let maxActive = 0;
		f.setIndexer(async () => {
			active++;
			maxActive = Math.max(maxActive, active);
			await Promise.resolve();
			active--;
			return [];
		});
		f.service.add([a, b], true);
		f.service.add([a]);
		await f.service.settled();
		assert.equal((await f.roots()).length, 2);
		assert.equal(maxActive, 1);
		assert.equal(f.calls.length, 2);
		assert.ok(f.calls.every((call) => call.extract));
	});

	it("retries extraction for an unchanged file after an indexer error", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.md", "Note");
		f.setIndexer(async () => { throw new Error("Indexer unavailable"); });
		const id = f.service.add([f.library], true)[0]!.id;
		await f.service.settled();
		assert.equal((await f.roots())[0]!.status, "failed");
		assert.equal((await f.roots())[0]!.error, "Indexer unavailable");
		f.setIndexer(async () => [{ filePath, chunks: 1 }]);
		f.service.scan(id);
		await f.service.settled();
		assert.equal((await f.roots())[0]!.status, "idle", (await f.roots())[0]!.error);
		assert.equal((await f.roots())[0]!.error, undefined);
		assert.deepEqual(f.calls, [{ paths: [filePath], extract: true }, { paths: [filePath], extract: true }]);
		assert.equal(f.reads.length, 1);
	});

	it("removing and restoring a root preserves its original settings and files", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.md", "Preserve this original");
		const id = f.service.add([f.library], true)[0]!.id;
		await f.service.renameResponse(request({ id, displayName: "Example notes" }));
		await f.service.settled();
		await f.service.remove(id);
		assert.equal((await f.roots())[0]?.id, id);
		assert.ok((await f.service.response().json()).trash[0]?.trashedAt);
		assert.deepEqual(f.service.list(), []);
		assert.deepEqual(f.service.readLibrarySources(), []);
		assert.deepEqual(f.calls.at(-1), { paths: [], extract: false });
		assert.equal(await fs.readFile(filePath, "utf8"), "Preserve this original");
		assert.deepEqual(f.service.exclusions(), [filePath]);
		assert.equal((await f.service.renameResponse(request({ id, action: "restore" }))).status, 200);
		assert.equal(f.service.list()[0]?.displayName, "Example notes");
		assert.equal(f.service.list()[0]?.extract, true);
		await f.service.settled();
		assert.deepEqual(f.service.exclusions(), []);
		assert.deepEqual(f.service.readLibrarySources().map((source) => source.filePath), [filePath]);
	});

	it("returns 200 and the current roots for both the first removal and its retry", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		const removed = await f.source("remove.md", "Original to preserve");
		const kept = await f.source("keep.md", "A separate retained root");
		const id = f.service.add([removed, kept])[0]!.id;
		await f.service.settled();
		const deleteRequest = () => new Request(`http://test/api/library?id=${id}`, { method: "DELETE" });
		const first = await f.service.removeResponse(deleteRequest());
		const retry = await f.service.removeResponse(deleteRequest());
		const current = f.service.list();
		assert.deepEqual(current.map((root) => root.path), [kept]);
		for (const response of [first, retry]) {
			assert.equal(response.status, 200);
			const body = await response.json();
			assert.deepEqual(body.roots, current);
			assert.equal(body.trash[0].id, id);
		}
		assert.deepEqual(f.service.exclusions(), [removed]);
		assert.equal(f.calls.length, 3, "only the first removal needs to refresh the index");
	});

	it("lists and scans a saved root whose file list has not been recorded yet", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		const filePath = await f.source("notes.md", "First scan of an old root");
		const root = { id: "lib_old", path: f.library, addedAt: new Date().toISOString(), sync: false,
			lastScan: null, status: "idle", processed: 0, total: 0, changed: 0 };
		await fs.mkdir(path.dirname(f.file), { recursive: true });
		await fs.writeFile(f.file, JSON.stringify({ roots: [root] }));
		assert.deepEqual(await f.service.response().json(), { roots: [{ ...root, files: [] }], trash: [] });
		assert.deepEqual(f.service.readLibrarySources(), []);
		f.service.scan(root.id);
		await f.service.settled();
		assert.deepEqual(f.service.readLibrarySources().map((source) => source.filePath), [filePath]);
		assert.equal((await f.roots())[0]!.status, "idle");
		assert.deepEqual(f.calls, [{ paths: [filePath], extract: false }]);

		const enabled = await f.service.renameResponse(request({ id: root.id, extract: true }));
		assert.equal(enabled.status, 200);
		await f.service.settled();
		assert.equal((await f.roots())[0]!.extract, true);
		assert.deepEqual(f.calls.at(-1), { paths: [filePath], extract: true });
		assert.equal(f.reads.length, 1);

		await f.service.renameResponse(request({ id: root.id, extract: false }));
		await fs.writeFile(filePath, "Edited with extraction turned off");
		f.service.scan(root.id);
		await f.service.settled();
		assert.equal((await f.roots())[0]!.extract, false);
		assert.deepEqual(f.calls.at(-1), { paths: [filePath], extract: false });
	});

	it("removes a root during vector indexing and leaves its files out of the committed index", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		const filePath = await f.source("notes.md", "Keep the original file");
		const cache = createRecallStore(path.join(f.directory, "index"));
		const embeddingStarted = Promise.withResolvers<void>();
		const releaseEmbedding = Promise.withResolvers<void>();
		const recall = createRecallService({
			chatStore: { listChats: () => [], getChat: () => null },
			graphStore: { readNodes: () => [], readChains: () => [], readSources: () => [] },
			cache, policy: () => ({ restricted: false, folders: [] }), readSource: (file) => fs.readFile(file),
			librarySources: f.service.readLibrarySources, libraryExclusions: f.service.exclusions,
			embedding: {
				model: "fixture", url: "http://fixture", available: async () => true,
				embedder: { embed: async (texts) => {
					embeddingStarted.resolve();
					await releaseEmbedding.promise;
					return texts.map(() => [1, 0]);
				} },
			},
		});
		f.setIndexer(async () => {
			const index = await recall.index();
			return [{ filePath, chunks: index.documents.length, embedded: Object.keys(index.embeddings?.vectors ?? {}).length }];
		});
		const id = f.service.add([f.library])[0]!.id;
		await embeddingStarted.promise;
		const deleteRequest = () => new Request(`http://test/api/library?id=${id}`, { method: "DELETE" });
		const removing = f.service.removeResponse(deleteRequest());
		try {
			assert.equal(cache.committedIndex()?.documents.length, 1, "lexical snapshot has the file during embedding");
			assert.deepEqual(f.service.readLibrarySources(), []);
			const retry = await f.service.removeResponse(deleteRequest());
			assert.equal(retry.status, 200);
			const body = await retry.json();
			assert.deepEqual(body.roots, []);
			assert.equal(body.trash[0].id, id);
		} finally {
			releaseEmbedding.resolve();
			await removing;
		}
		const removed = await removing;
		assert.equal(removed.status, 200);
		const removedBody = await removed.json();
		assert.deepEqual(removedBody.roots, []);
		assert.equal(removedBody.trash[0].id, id);
		assert.deepEqual(f.service.list(), []);
		const committed = await cache.readIndexAsync();
		assert.deepEqual(committed?.documents, []);
		assert.deepEqual(Object.keys(committed?.embeddings?.vectors ?? {}), []);
		assert.deepEqual(await recall.recall("original file"), []);
		assert.equal(await fs.readFile(filePath, "utf8"), "Keep the original file");
		assert.deepEqual(f.calls.at(-1), { paths: [], extract: false });
	});
});

describe("library API and real lexical conversion", () => {
	it("sets a display name without renaming the directory and reports duplicate paths without rescanning", async () => {
		const f = await fixture();
		const original = await f.source("notes.md", "Learner notes");
		const added = await f.service.addResponse(request({ paths: [f.library] }));
		const { added: [id] } = await added.json();
		await f.service.settled();
		const renamed = await f.service.renameResponse(request({ id, displayName: "论文" }));
		assert.equal(renamed.status, 200);
		assert.equal(f.service.list()[0]?.displayName, "论文");
		assert.equal(await fs.readFile(original, "utf8"), "Learner notes");
		const duplicate = await f.service.addResponse(request({ paths: [f.library], extract: true }));
		assert.equal(duplicate.status, 200);
		assert.deepEqual(await duplicate.json(), { roots: f.service.list(), trash: [], added: [], duplicates: [f.library], errors: [] });
		await f.service.settled();
		assert.equal(f.service.list().length, 1);
		assert.equal(f.calls.length, 1);
	});

	it("indexes PDF text pages and keeps the OCR failure reason even when every image page fails", async () => {
		const f = await fixture();
		const mixed = await f.source("mixed.pdf", tinyPdf([
			{ runs: [{ text: "Gelation creates a spanning network", x: 30, y: 700 }] },
			{ image: true },
			{ runs: [{ text: "Toughening requires particle cavitation", x: 30, y: 700 }] },
		]));
		const recall = createRecallService({
			chatStore: { listChats: () => [], getChat: () => null },
			graphStore: { readNodes: () => [], readChains: () => [], readSources: () => [] },
			cache: createRecallStore(path.join(f.directory, "index")),
			policy: () => ({ restricted: false, folders: [] }), readSource: (filePath) => fs.readFile(filePath),
			librarySources: f.service.readLibrarySources,
			ocrPdfPages: async (_path, pages, options) => {
				assert.deepEqual(pages, [2]);
				options!.onPageFailure!("Page 2: OCR provider unavailable");
				return new Map();
			},
		});
		f.setIndexer(async () => {
			const index = await recall.index(false, false);
			return [{ filePath: mixed, chunks: index.documents.length, reason: index.skipped[0]?.reason }];
		});
		f.service.add([f.library]);
		await f.service.settled();
		assert.equal((await f.roots())[0]!.files[0]!.status, "ready");
		assert.deepEqual((await recall.index(false, false)).skipped, [{ filePath: mixed, reason: "Page 2: image-only · OCR provider unavailable" }]);
		for (const [query, page] of [["Gelation spanning network", 1], ["Toughening particle cavitation", 3]] as const) {
			assert.ok((await recall.recall(query)).some((hit) => hit.location && "filePath" in hit.location &&
				hit.location.filePath === mixed && hit.location.page === page));
		}
	});
	it("POST and scan return 202 before indexing settles, GET exposes embedding progress, DELETE returns 200", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.md", "Learner notes");
		let release!: () => void;
		let entered!: () => void;
		const enteredIndexer = new Promise<void>((resolve) => { entered = resolve; });
		const pause = new Promise<void>((resolve) => { release = resolve; });
		f.setIndexer(async () => { entered(); await pause; return [{ filePath, chunks: 1, embedded: 1 }]; });
		const post = await f.service.addResponse(request({ paths: [f.library], extract: true }));
		assert.equal(post.status, 202);
		const { roots } = await post.json() as { roots: LibraryRoot[] };
		assert.equal(roots[0]!.extract, true);
		await enteredIndexer;
		const current = await f.service.response().json() as { roots: LibraryRoot[] };
		assert.equal(current.roots[0]!.status, "embedding");
		assert.equal(current.roots[0]!.files.length, 1);
		release();
		await f.service.settled();
		const scan = await f.service.scanResponse(request({ id: roots[0]!.id }));
		assert.equal(scan.status, 202);
		await f.service.settled();
		const removed = await f.service.removeResponse(new Request(`http://test/api/library?id=${roots[0]!.id}`, { method: "DELETE" }));
		assert.equal(removed.status, 200);
		const listing = await f.service.response().json();
		assert.deepEqual(listing.roots, []);
		assert.equal(listing.trash[0].id, roots[0]!.id);
	});

	it("indexes actual md/html/text PDFs, reports a scanned PDF, and removes deleted source chunks", async () => {
		const f = await fixture();
		const markdown = await f.source("notes.md", "# Crosslinking\nCrosslinking causes epoxy shrinkage.");
		const html = await f.source("notes.html", "<h1>Glass transition</h1><p>Tg constrains segmental mobility.</p>");
		const pdf = await f.source("text.pdf", tinyPdf([{ runs: [{ text: "Gelation creates a spanning network", x: 30, y: 700 }] }]));
		const scanned = await f.source("scan.pdf", tinyPdf([{ image: true }]));
		const recall = createRecallService({
			chatStore: { listChats: () => [], getChat: () => null },
			graphStore: { readNodes: () => [], readChains: () => [], readSources: () => [] },
			cache: createRecallStore(path.join(f.directory, "index")),
			policy: () => ({ restricted: false, folders: [] }), readSource: (filePath) => fs.readFile(filePath),
			librarySources: () => f.service.readLibrarySources(),
		});
		f.setIndexer(async () => {
			const index = await recall.index(false, false);
			return f.service.readLibrarySources().map((source) => {
				const documents = index.documents.filter((document) => document.location && "filePath" in document.location &&
					document.location.filePath === source.filePath);
				return {
					filePath: source.filePath, chunks: documents.length, embedded: 0,
					...(source.filePath === scanned ? { reason: "Scanned PDF: no text layer" } : {}),
				};
			});
		});
		const id = f.service.add([f.library])[0]!.id;
		await f.service.settled();
		assert.equal((await f.roots())[0]!.status, "idle", (await f.roots())[0]!.error);
		for (const [query, filePath] of [["crosslinking shrinkage", markdown], ["Tg mobility", html], ["Gelation spanning network", pdf]]) {
			const results = await recall.recall(query!);
			assert.ok(results.some((result) => result.location && "filePath" in result.location && result.location.filePath === filePath));
		}
		assert.equal((await f.roots())[0]!.files.find((file) => file.filePath === scanned)!.status, "skipped");
		await fs.unlink(markdown);
		f.service.scan(id);
		await f.service.settled();
		assert.ok(!(await recall.index(false, false)).documents.some((document) => document.location &&
			"filePath" in document.location && document.location.filePath === markdown));
	});

	it("indexes docx, pptx with slide numbers, and scanned PDFs via OCR fallback", async () => {
		function makeZip(files: Record<string, string>): Buffer {
			const locals: Buffer[] = [];
			const centrals: Buffer[] = [];
			let offset = 0;
			const names = Object.keys(files);
			for (const name of names) {
				const nameBuf = Buffer.from(name, "utf8");
				const raw = Buffer.from(files[name]!, "utf8");
				const compressed = zlib.deflateRawSync(raw);
				const local = Buffer.alloc(30 + nameBuf.length);
				local.writeUInt32LE(0x04034b50, 0);
				local.writeUInt16LE(20, 4);
				local.writeUInt16LE(8, 8);
				local.writeUInt32LE(compressed.length, 18);
				local.writeUInt32LE(raw.length, 22);
				local.writeUInt16LE(nameBuf.length, 26);
				nameBuf.copy(local, 30);
				locals.push(local, compressed);

				const central = Buffer.alloc(46 + nameBuf.length);
				central.writeUInt32LE(0x02014b50, 0);
				central.writeUInt16LE(20, 4);
				central.writeUInt16LE(20, 6);
				central.writeUInt16LE(8, 10);
				central.writeUInt32LE(compressed.length, 20);
				central.writeUInt32LE(raw.length, 24);
				central.writeUInt16LE(nameBuf.length, 28);
				central.writeUInt32LE(offset, 42);
				nameBuf.copy(central, 46);
				centrals.push(central);
				offset += local.length + compressed.length;
			}
			const cd = Buffer.concat(centrals);
			const eocd = Buffer.alloc(22);
			eocd.writeUInt32LE(0x06054b50, 0);
			eocd.writeUInt16LE(names.length, 8);
			eocd.writeUInt16LE(names.length, 10);
			eocd.writeUInt32LE(cd.length, 12);
			eocd.writeUInt32LE(offset, 16);
			return Buffer.concat([...locals, cd, eocd]);
		}

		assert.equal(
			normalizeOcrText("环 氧 树 脂 在 凝 胶 点 之 后 产 生 内 应 力 。"),
			"环氧树脂在凝胶点之后产生内应力。",
		);

		const f = await fixture();
		const docx = await f.source("handbook.docx", makeZip({
			"word/document.xml":
				`<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Curing kinetics</w:t></w:r></w:p>` +
				`<w:p><w:r><w:t>Vitrification slows autocatalytic epoxy curing reactions.</w:t></w:r></w:p></w:body></w:document>`,
		}));
		const pptx = await f.source("slides.pptx", makeZip({
			"ppt/slides/slide1.xml": `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Overview slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
			"ppt/slides/slide2.xml": `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Viscoelastic relaxation governs post-gel stress buildup.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
		}));
		const scanned = await f.source("scanned-handout.pdf", tinyPdf([{ image: true }]));
		const recall = createRecallService({
			chatStore: { listChats: () => [], getChat: () => null },
			graphStore: { readNodes: () => [], readChains: () => [], readSources: () => [] },
			cache: createRecallStore(path.join(f.directory, "index")),
			policy: () => ({ restricted: false, folders: [] }),
			readSource: (filePath) => fs.readFile(filePath),
			librarySources: () => f.service.readLibrarySources(),
			ocrPdfPages: async (_pdfPath, pages) => new Map(pages.map((p) => [p, "Scanned handout: rubber toughening cavitate particles."])),
		});
		f.setIndexer(async () => {
			const index = await recall.index(false, false);
			return f.service.readLibrarySources().map((source) => {
				const documents = index.documents.filter((document) => document.location && "filePath" in document.location &&
					document.location.filePath === source.filePath);
				return { filePath: source.filePath, chunks: documents.length, embedded: 0 };
			});
		});
		f.service.add([f.library]);
		await f.service.settled();
		const docxHits = await recall.recall("Vitrification autocatalytic");
		assert.ok(docxHits.some((hit) => hit.location && "filePath" in hit.location && hit.location.filePath === docx && hit.location.heading === "Curing kinetics"));
		const pptxHits = await recall.recall("Viscoelastic relaxation");
		assert.ok(pptxHits.some((hit) => hit.location && "filePath" in hit.location && hit.location.filePath === pptx && hit.location.page === 2));
		const scanHits = await recall.recall("rubber toughening cavitate");
		assert.ok(scanHits.some((hit) => hit.location && "filePath" in hit.location && hit.location.filePath === scanned && hit.location.page === 1));
	});

	it("two-tier OCR upgrades formula pages with vision transcription while keeping plain text on RapidOCR", async () => {
		const bigPng = Buffer.alloc(3000, 1);
		let visionCalls = 0;
		const originalFetch = globalThis.fetch;
		headlessOverride.current = {
			available: () => true,
			unavailableReason: () => null,
			runDemo: async () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], ok: true }),
			renderSvg: async () => bigPng,
			renderPdfPages: async (_p, pages) => pages.map((page) => ({ page, png: bigPng })),
		};
		globalThis.fetch = (async () => Response.json({
			pages: [
				{ page: 1, text: "环氧树脂固化收缩机理。", confidence: 0.99, boxCount: 1, needsVision: false },
				{ page: 2, text: "∫ E(T) dT", confidence: 0.89, boxCount: 3, needsVision: true },
			],
		})) as unknown as typeof fetch;
		try {
			const out = await ocrPdfImagePages("formula.pdf", [1, 2], {
				speechBaseUrl: "http://127.0.0.1:8765",
				visionTranscriber: async (_png, hint) => {
					visionCalls++;
					assert.equal(hint, "∫ E(T) dT");
					return "$$\\sigma(T) = \\int E(T)\\,dT$$";
				},
			});
			assert.equal(visionCalls, 1);
			assert.equal(out.get(1), "环氧树脂固化收缩机理。");
			assert.equal(out.get(2), "$$\\sigma(T) = \\int E(T)\\,dT$$");
		} finally {
			globalThis.fetch = originalFetch;
			headlessOverride.current = undefined;
		}
	});

	it("tries all three OCR engines in order and surfaces their original reasons together", async (t) => {
		const calls: string[] = [];
		headlessOverride.current = { ...realHeadless, renderPdfPages: async () => [{ page: 2, png: Buffer.from("test raster") }] };
		t.after(() => { headlessOverride.current = undefined; });
		t.mock.method(globalThis, "fetch", async () => {
			calls.push("rapid");
			return new Response("local model offline", { status: 503 });
		});
		const options = {
			visionTranscriber: async () => { calls.push("vision"); throw new Error("vision credentials unavailable"); },
			windowsTranscriber: async () => { calls.push("windows"); throw new Error("OCR language missing"); },
		};
		await assert.rejects(ocrPdfImagePages("scan.pdf", [2], options), {
			message: "Page 2: RapidOCR: HTTP 503: local model offline | Vision: vision credentials unavailable | Windows OCR: OCR language missing",
		});
		assert.deepEqual(calls, ["rapid", "vision", "windows"]);
	});
});
