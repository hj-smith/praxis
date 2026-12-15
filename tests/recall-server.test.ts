import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../config.ts";
import { GET as recallGET } from "../app/api/recall/route.ts";
import { GET as sourcesGET } from "../app/api/graph/sources/route.ts";
import type { ChatRecord, ChatSummary, GraphNode, NotesSource } from "../src/core/contracts.ts";
import { newUserMessage } from "../src/core/native-messages.ts";
import { createLibraryPreviewService } from "../src/server/library-preview.ts";
import { createOllamaEmbedder, createRecallService, embeddingQuery } from "../src/server/recall.ts";
import { createRecallStore } from "../src/store/recall.ts";
import { readJsonIfExists } from "../src/store/read-file.ts";
import { stores } from "../src/server/stores.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

async function fixture(
	embedding?: Parameters<typeof createRecallService>[0]["embedding"],
	judge?: Parameters<typeof createRecallService>[0]["judge"],
) {
	await fs.mkdir(PATHS.data, { recursive: true });
	const directory = await fs.mkdtemp(path.join(PATHS.data, "recall-"));
	const chats: ChatRecord[] = [];
	const nodes: GraphNode[] = [];
	const sources: NotesSource[] = [];
	const excluded: string[] = [];
	const libraries: Array<{ id: string; filePath: string; contentFp: string }> = [];
	const reads: string[] = [];
	let restricted = false;
	let folders: string[] = [];
	const cache = createRecallStore(path.join(directory, "cache"));
	const service = createRecallService({
		chatStore: {
			listChats: () => chats.map((chat): ChatSummary => ({
				...chat, kind: chat.kind ?? "teach", phase: "probe", messageCount: chat.messages.length,
				pendingQuestion: false, pendingProblem: false,
			})),
			getChat: (id) => chats.find((chat) => chat.id === id) ?? null,
		},
		graphStore: { readNodes: () => nodes, readChains: () => [], readSources: () => sources },
		cache,
		policy: () => ({ restricted, folders }),
		readSource: async (filePath) => { reads.push(filePath); return fs.readFile(filePath); },
		embedding,
		judge,
		libraryExclusions: () => excluded,
		librarySources: () => libraries,
	});
	async function source(name: string, body: string | Uint8Array) {
		const filePath = path.join(directory, name);
		await fs.writeFile(filePath, body);
		sources.push({ id: `src_${name}`, filePath, importedAt: "2026-11-10T00:00:00Z" });
		return filePath;
	}
	function chat(title: string) {
		const record: ChatRecord = {
			id: `chat_${chats.length}`, title, createdAt: "2026-11-10T00:00:00Z", updatedAt: "2026-11-10T00:00:00Z",
			messages: [newUserMessage(title)],
		};
		chats.push(record);
		return record;
	}
	return {
		directory, chats, nodes, sources, reads, cache, service, source, chat, excluded, libraries,
		restrict: (allowed: string[]) => { restricted = true; folders = allowed; },
	};
}

describe("recall index and local feedback", () => {
	it("reads legacy indexes and reopens the streamed snapshot with the same search result", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		const file = await f.source("reference.md", "# Material fatigue\nA fatigue crack lengthens with repeated loading.");
		const index = await f.service.index(false, false);
		const cacheDirectory = path.join(f.directory, "cache");
		const indexFile = path.join(cacheDirectory, "index.json");
		await fs.writeFile(indexFile, JSON.stringify(index) + "\n");
		const legacy = createRecallStore(cacheDirectory);
		assert.deepEqual(legacy.readIndex(), index);
		assert.deepEqual(await createRecallStore(cacheDirectory).readIndexAsync(), index);
		await legacy.writeIndex(index);
		assert.deepEqual(createRecallStore(cacheDirectory).readIndex(), index);
		assert.deepEqual(await createRecallStore(cacheDirectory).readIndexAsync(), index);
		const results = await f.service.recall("fatigue crack");
		assert.ok(results.some(result => result.location && "filePath" in result.location && result.location.filePath === file));
	});

	it("searches the committed lexical snapshot while vector generation is pending", async (t) => {
		const pending = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const f = await fixture({
			available: async () => true, model: "fixture", url: "fixture",
			embedder: { embed: async texts => {
				pending.resolve();
				await release.promise;
				return texts.map(() => [1, 0]);
			} },
		});
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		await f.source("pending.txt", "Thermal conduction changes the temperature gradient.");
		const build = f.service.index();
		await pending.promise;
		try {
			const hits = await f.service.recall("thermal conduction");
			assert.match(hits[0]?.snippet ?? "", /Thermal conduction/);
		} finally { release.resolve(); }
		assert.equal(Object.keys((await build).embeddings!.vectors).length, 1);
	});
	it("returns the original store error from recall and source organization without changing the index file", async (t) => {
		const { directory } = await fixture();
		const file = path.join(directory, "sources.json");
		const damaged = '{"source":';
		await fs.writeFile(file, damaged);
		t.mock.method(stores.graphStore, "readSources", () => readJsonIfExists(file));
		for (const response of [await recallGET(new Request("http://test/api/recall?q=epoxy")), await sourcesGET()]) {
			assert.equal(response.status, 500);
			assert.deepEqual(await response.json(), { error: `读不了 ${file}：不是有效的 JSON` });
		}
		assert.equal(await fs.readFile(file, "utf8"), damaged);
	});
	it("reuses unchanged source/chat shards, refreshes changes and removes missing records", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.md", "# 交联\n交联改变树脂的体积。");
		const chat = f.chat("环氧树脂收缩");
		const first = await f.service.index();
		const again = await f.service.index();
		assert.equal(first.builtAt, again.builtAt);
		assert.equal(f.reads.length, 1);
		await fs.writeFile(filePath, "# 交联与收缩\n交联让分子靠近，所以发生体积收缩。\n新的材料段落。");
		chat.title = "改名后的课";
		chat.updatedAt = "2026-11-10T01:00:00Z";
		const changed = await f.service.index();
		assert.equal(f.reads.length, 2);
		assert.notEqual(changed.shards["chat:chat_0"]!.fingerprint, first.shards["chat:chat_0"]!.fingerprint);
		assert.match((await f.service.recall("交联 收缩"))[0]!.snippet, /收缩/);
		f.sources.length = 0;
		f.chats.length = 0;
		assert.equal((await f.service.index()).documents.length, 0);
	});

	it("indexes names, statements, aliases and only delivered teaching text with message anchors", async () => {
		const f = await fixture();
		f.nodes.push({
			id: "n_tg", name: "玻璃化转变", statement: "玻璃化转变限制链段运动", aliases: ["Tg"],
			createdAt: "2026-11-10T00:00:00Z", provenance: [],
		});
		const chat = f.chat("树脂");
		chat.messages.push({
			id: "m_teaching", role: "assistant", content: [
				{ type: "text", text: "凝胶点是贯通网络首次形成的时刻。" },
				{ type: "thinking", thinking: "不要索引隐藏推理", thinkingSignature: "" },
			], api: "openai-completions", provider: "custom", model: "test", stopReason: "stop", timestamp: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		});
		const tg = await f.service.recall("Tg");
		assert.equal(tg[0]!.id, "n_tg");
		assert.ok(tg[0]!.reasons.some((reason) => reason.code === "match"));
		const gel = await f.service.recall("凝胶点");
		assert.deepEqual(gel[0]!.location, { chatId: chat.id, messageId: "m_teaching" });
		assert.equal((await f.service.recall("隐藏推理")).length, 0);
	});

	it("sensitive named paths never reach the source reader and record their skip reason", async () => {
		const f = await fixture();
		await f.source(".env", "RECALL_CREDENTIAL_SENTINEL=never-read");
		const index = await f.service.index();
		assert.equal(f.reads.length, 0);
		assert.equal(index.documents.length, 0);
		assert.match(index.skipped[0]!.reason, /protected|denied/i);
	});

	it("cached sources are removed when the file access policy stops allowing them", async () => {
		const f = await fixture();
		await f.source("notes.md", "# 凝胶点\n贯通网络在凝胶点形成。");
		assert.ok((await f.service.recall("凝胶点")).length > 0);
		const other = path.join(f.directory, "other");
		await fs.mkdir(other);
		f.restrict([other]);
		assert.equal((await f.service.recall("凝胶点")).length, 0);
		assert.equal(f.reads.length, 1);
	});

	it("missing sources are skipped without blocking available documents", async () => {
		const f = await fixture();
		f.sources.push({ id: "src_missing", filePath: path.join(f.directory, "missing.md"), importedAt: "2026-11-10" });
		await f.source("notes.md", "# 固化\n固化是网络形成过程。");
		const index = await f.service.index();
		assert.equal(index.skipped.length, 1);
		assert.match(index.skipped[0]!.reason, /ENOENT/);
		assert.ok((await f.service.recall("固化")).length > 0);
	});

	it("PDFs use the existing converter and retain exact page numbers", async () => {
		const f = await fixture();
		const filePath = await f.source("notes.pdf", tinyPdf([
			{ runs: [{ text: "Cure chemistry", x: 30, y: 700 }] },
			{ runs: [{ text: "Gelation creates a spanning network", x: 30, y: 700 }] },
		]));
		const results = await f.service.recall("gelation");
		assert.ok(results.some((result) => result.location && "filePath" in result.location &&
			result.location.filePath === filePath && result.location.page === 2));
	});

	it("suggests novel material near recent goals, persists dismissal and downweights similar content", async () => {
		const f = await fixture();
		f.chat("环氧树脂固化");
		await f.source("a.md", "# 固化动力学\n环氧树脂固化的反应速率与温度有关。");
		await f.source("b.md", "# 固化反应速率\n环氧树脂固化的反应速率也受扩散影响。");
		await f.source("c.md", "# 旅游\n游记和登山路线。");
		const before = await f.service.suggestions();
		assert.equal(before.length, 2);
		const dismissed = before[0]!;
		const similar = before[1]!;
		await f.service.feedback(dismissed.id);
		const after = await f.service.suggestions();
		assert.ok(!after.some((result) => result.id === dismissed.id));
		assert.ok(after.find((result) => result.id === similar.id)!.score < similar.score);
		assert.equal(f.cache.readFeedback()[0]!.id, dismissed.id);
		assert.ok(f.cache.readFeedback()[0]!.tokens.length > 0);
	});

	it("ranks novel source chunks ahead of material already represented in the graph without excluding it", async () => {
		const f = await fixture();
		f.chat("环氧树脂固化");
		await f.source("known.md", "# 交联收缩\n环氧树脂固化时，交联使分子靠近而体积收缩。");
		await f.source("novel.md", "# 环氧树脂固化工艺\n环氧树脂固化时的升温阶梯与后固化保温时间。");
		f.nodes.push({ id: "n_known", name: "交联收缩", statement: "交联使分子靠近而体积收缩", aliases: [],
			createdAt: "2026-11-10T00:00:00Z", provenance: [] });
		const ranked = await f.service.suggestions();
		assert.equal(ranked.length, 2);
		assert.ok(ranked[0]!.id.startsWith("src_novel"), "novel source ranks first");
		assert.ok(ranked.some((item) => item.id.startsWith("src_known")), "similar source remains reachable instead of hard-excluded");
	});

	it("returns all ranked distinct suggestions beyond 3 while ranking novel material ahead of covered material", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		f.chat("fatigue resistance crack growth cyclic load stress");
		f.chat("fatigue resistance crack growth cyclic load stress");
		f.nodes.push({ id: "n_known", name: "known material", statement: "crack growth cyclic load stress plastic strain", aliases: [],
			createdAt: "2026-11-10T00:00:00Z", provenance: [] });
		for (const id of ["a", "b", "c"]) {
			await f.source(`covered-${id}.md`, "fatigue resistance fatigue resistance crack growth cyclic load stress");
			await f.source(`novel-${id}.md`, `fatigue resistance additional method ${id}`);
		}
		const suggestions = await f.service.suggestions();
		assert.equal(suggestions.length, 6);
		assert.equal(new Set(suggestions.map((result) => result.id)).size, 6);
		const limited = await f.service.suggestions(3);
		assert.equal(limited.length, 3);
	});

	it("removing a library source also excludes its imported origin while an explicit re-add restores it", async () => {
		const f = await fixture();
		const filePath = await f.source("imported.md", "# 凝胶点\n贯通网络形成。");
		assert.ok((await f.service.recall("凝胶点")).length > 0);
		f.excluded.push(filePath);
		assert.equal((await f.service.recall("凝胶点")).length, 0);
		assert.equal((await fs.stat(filePath)).isFile(), true);
		f.libraries.push({ id: f.sources[0]!.id, filePath, contentFp: "same-content-after-explicit-re-add" });
		assert.ok((await f.service.recall("凝胶点")).length > 0);
	});

	it("reuses content-hashed vectors and embeds only changed chunks, including after a rebuild", async () => {
		const batches: string[][] = [];
		const embedding = {
			model: "fake-bge", url: "http://fake", available: async () => true,
			embedder: { embed: async (texts: string[]) => { batches.push(texts); return texts.map(() => [1, 0]); } },
		};
		const f = await fixture(embedding);
		const filePath = await f.source("a.md", "# 固化\n树脂反应。");
		await f.source("b.md", "# 收缩\n体积变化。");
		await f.service.index();
		assert.equal(batches[0]!.length, 2);
		await f.service.index();
		await f.service.index(true);
		assert.equal(batches.length, 1);
		await fs.writeFile(filePath, "# 固化\n新的树脂反应段落。");
		await f.service.index();
		assert.equal(batches[1]!.length, 1);
		const results = await f.service.recall("completely different wording");
		assert.ok(results.some((result) => result.reasons.some((reason) => reason.code === "semantic")));
		assert.deepEqual(await f.service.status(), {
			available: true, model: "fake-bge", url: "http://fake", embeddedDocuments: 2, lastError: null,
		});
		embedding.model = "changed-model";
		await f.service.index();
		assert.equal(batches.at(-1)!.length, 2, "changing embedding models must rebuild every document vector");
	});

	it("keeps the embedding cache key and identity unchanged when LH_RECALL_NUM_CTX changes", async () => {
		const batches: string[][] = [];
		const f = await fixture({
			model: "fake-bge", url: "http://fake", available: async () => true,
			embedder: { embed: async (texts: string[]) => { batches.push(texts); return texts.map(() => [1, 0]); } },
		});
		await f.source("a.md", "# 固化\n树脂反应。");
		await f.service.index();
		const before = f.cache.readIndex()!.embeddings!;
		const previous = process.env.LH_RECALL_NUM_CTX;
		try {
			process.env.LH_RECALL_NUM_CTX = "4096";
			await f.service.index();
			const after = f.cache.readIndex()!.embeddings!;
			assert.deepEqual(Object.keys(after.vectors).sort(), Object.keys(before.vectors).sort());
			assert.equal(after.identity, before.identity);
			assert.equal(batches.length, 1, "a context-size change must not re-embed cached documents");
		} finally {
			if (previous === undefined) delete process.env.LH_RECALL_NUM_CTX;
			else process.env.LH_RECALL_NUM_CTX = previous;
		}
	});

	it("missing models and embedding failures preserve lexical retrieval and expose the reason", async () => {
		const f = await fixture({ model: "absent", url: "http://fake", available: async () => false,
			embedder: { embed: async () => { throw new Error("must not embed"); } } });
		await f.source("notes.md", "# 凝胶点\n贯通网络。");
		assert.ok((await f.service.recall("凝胶点")).length > 0);
		assert.match((await f.service.status()).lastError!, /not available/);
		const broken = await fixture({ model: "broken", url: "http://fake", available: async () => true,
			embedder: { embed: async () => { throw new Error("HTTP 503 fake failure"); } } });
		await broken.source("notes.md", "# 凝胶点\n贯通网络。");
		assert.ok((await broken.service.recall("凝胶点")).length > 0);
		const status = await broken.service.status();
		assert.equal(status.available, false);
		assert.equal(status.lastError, "HTTP 503 fake failure");
	});

	it("a later scan can fill missing vectors after the local embedding model becomes available", async () => {
		let available = false;
		const f = await fixture({ model: "recovering", url: "http://fake", available: async () => available,
			embedder: { embed: async (texts) => texts.map(() => [1, 0]) } });
		await f.source("notes.md", "# 固化\n树脂固化形成网络。");
		assert.ok((await f.service.recall("固化")).length > 0);
		assert.equal(Object.keys(f.cache.readIndex()!.embeddings!.vectors).length, 0);
		available = true;
		await f.service.refreshVectors();
		assert.equal(Object.keys(f.cache.readIndex()!.embeddings!.vectors).length, 1);
		assert.equal((await f.service.status()).available, true);
	});

	it("Ollama adapter limits batches to 32, sends the configured model and accepts tags with latest", async () => {
		const bodies: Array<{ model: string; input: string[]; options: { num_thread: number; num_ctx: number } }> = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			if (String(input).endsWith("/api/tags")) return Response.json({ models: [{ name: "bge-m3:latest" }] });
			const body = JSON.parse(init!.body as string) as typeof bodies[number];
			bodies.push(body);
			return Response.json({ embeddings: body.input.map(() => [1, 0]) });
		};
		const previous = process.env.LH_RECALL_NUM_CTX;
		try {
			delete process.env.LH_RECALL_NUM_CTX;
			const adapter = createOllamaEmbedder("http://fake/api/embed", "bge-m3", fakeFetch);
			assert.equal(await adapter.available(), true);
			assert.equal((await adapter.embedder.embed(Array.from({ length: 65 }, (_, i) => `chunk ${i}`))).length, 65);
			assert.deepEqual(bodies.map((body) => body.input.length), [32, 32, 1]);
			assert.ok(bodies.every((body) => body.model === "bge-m3"));
			assert.ok(bodies.every((body) => body.options.num_ctx === 2048 && body.options.num_thread === 4));
		} finally {
			if (previous === undefined) delete process.env.LH_RECALL_NUM_CTX;
			else process.env.LH_RECALL_NUM_CTX = previous;
		}
	});

	it("honors LH_RECALL_NUM_CTX and truncates inputs that cannot fit the context", async () => {
		const bodies: Array<{ input: string[]; options: { num_thread: number; num_ctx: number } }> = [];
		const fakeFetch: typeof fetch = async (_input, init) => {
			const body = JSON.parse(init!.body as string) as typeof bodies[number];
			bodies.push(body);
			return Response.json({ embeddings: body.input.map(() => [1, 0]) });
		};
		const previous = process.env.LH_RECALL_NUM_CTX;
		try {
			process.env.LH_RECALL_NUM_CTX = "512";
			const adapter = createOllamaEmbedder("http://fake", "bge-m3", fakeFetch);
			await adapter.embedder.embed(["字".repeat(3000)]);
			assert.equal(bodies[0]!.options.num_ctx, 512);
			assert.equal(bodies[0]!.options.num_thread, 4);
			assert.equal(Array.from(bodies[0]!.input[0]!).length, 448);
		} finally {
			if (previous === undefined) delete process.env.LH_RECALL_NUM_CTX;
			else process.env.LH_RECALL_NUM_CTX = previous;
		}
	});

	it("falls back to 2048 when LH_RECALL_NUM_CTX is not a positive integer", async () => {
		const contexts: number[] = [];
		const fakeFetch: typeof fetch = async (_input, init) => {
			const body = JSON.parse(init!.body as string) as { options: { num_ctx: number } };
			contexts.push(body.options.num_ctx);
			return Response.json({ embeddings: [[1, 0]] });
		};
		const previous = process.env.LH_RECALL_NUM_CTX;
		try {
			for (const value of ["0", "-3", "1.5", "abc", ""]) {
				process.env.LH_RECALL_NUM_CTX = value;
				await createOllamaEmbedder("http://fake", "bge-m3", fakeFetch).embedder.embed(["x"]);
			}
			delete process.env.LH_RECALL_NUM_CTX;
			await createOllamaEmbedder("http://fake", "bge-m3", fakeFetch).embedder.embed(["x"]);
			assert.deepEqual(contexts, [2048, 2048, 2048, 2048, 2048, 2048]);
		} finally {
			if (previous === undefined) delete process.env.LH_RECALL_NUM_CTX;
			else process.env.LH_RECALL_NUM_CTX = previous;
		}
	});

	it("adds the approved retrieval instruction only to qwen query embeddings", () => {
		assert.equal(embeddingQuery("凝胶点", "qwen3-embedding:0.6b"),
			"Instruct: Given a learner's question, retrieve the knowledge statements and source passages that answer it\nQuery: 凝胶点");
		assert.equal(embeddingQuery("凝胶点", "bge-m3"), "凝胶点");
	});

	it("converts HTML to readable Markdown without indexing tags, scripts or styles", async () => {
		const f = await fixture();
		await f.source("notes.html", "<h1>凝胶点</h1><p>贯通网络 &amp; 流动性</p><script>hiddenScriptValue</script>");
		const results = await f.service.recall("凝胶点");
		assert.match(results[0]!.snippet, /贯通网络 & 流动性/);
		assert.ok(!results[0]!.snippet.includes("<h1>"));
		assert.equal((await f.service.recall("hiddenScriptValue")).length, 0);
	});

	it("strips embedded report images before indexing and in library preview while keeping alt text and external images", async (t) => {
		const f = await fixture();
		t.after(() => fs.rm(f.directory, { recursive: true, force: true }));
		const dataUrl = `data:image/png;base64,${"dGVz".repeat(25_000)}`;
		const external = "https://example.test/report.png?a=1&b=2";
		const file = await f.source("报告.html", `<!DOCTYPE html><html><head>
			<style>.cover { background-image: url('${dataUrl}'); }</style>
			<style>@font-face { src: url(data:font/woff2;base64,dGVz); }</style></head><body>
			<h1>树脂固化报告</h1><figure><a href="${dataUrl}"><IMG SRC="${dataUrl}" ALT="固化曲线 &amp; 标注"></a></figure>
			<p><img src="${dataUrl}"></p><div style="background: url(${dataUrl})">背景图说明</div>
			<table><tr><th>外链</th></tr><tr><td><img alt="试样" src="${external.replace("&", "&amp;")}"></td></tr></table>
			</body></html>`);
		const filePath = await fs.realpath(file);
		const id = "src_report";
		const key = `source:${id}`;
		f.libraries.push({ id, filePath: file, contentFp: "unchanged-hash" });
		const oldDocument = { kind: "source" as const, id: `${id}:old`, title: "报告", text: `![](${dataUrl})`, location: { filePath: file } };
		await f.cache.writeIndex({ builtAt: "2026-11-10T00:00:00Z", chains: [], skipped: [], documents: [oldDocument],
			shards: { [key]: { fingerprint: `${filePath}:unchanged-hash`, documents: [oldDocument] } } });

		const index = await f.service.index(false, false);
		assert.deepEqual(f.reads, [filePath], "reconverts an already-cached HTML file without changing its source hash");
		const indexedText = index.shards[key]!.documents.map((doc) => doc.text).join("\n");
		const preview = createLibraryPreviewService({ librarySources: () => f.libraries, graphSources: () => [], });
		const response = await preview.previewResponse(new Request(`http://test/api/library/preview?filePath=${encodeURIComponent(filePath)}`));
		assert.equal(response.status, 200);
		const { textMarkdown } = await response.json();
		for (const text of [indexedText, textMarkdown]) {
			assert.doesNotMatch(text, /base64,|dGVzdGVz/);
			assert.match(text, /固化曲线 & 标注/);
			assert.match(text, /〔图片〕\s*背景图说明/);
			assert.equal(text.match(/〔图片〕/g)?.length, 3);
			assert.ok(text.includes(`![试样](${external})`));
		}
		assert.match(textMarkdown, /\| 外链 \|\n\| --- \|/);
	});

	it("deep mode judges one batch of up to 15 and reorders by evidence score without affecting ordinary queries", async () => {
		let calls = 0;
		const f = await fixture(undefined, async (_query, candidates) => {
			calls++;
			assert.ok(candidates.length <= 15);
			return candidates.map((candidate) => ({ id: candidate.id, score: candidate.title.includes("温度") ? 3 : 0,
				reason: candidate.title.includes("温度") ? "Direct evidence about thermal conditions." : "Background only." }));
		});
		await f.source("a.md", "# 树脂固化\n树脂固化的网络。");
		await f.source("b.md", "# 固化温度\n树脂固化温度决定反应速率。");
		await f.service.recall("树脂固化");
		assert.equal(calls, 0);
		const deep = await f.service.recall("树脂固化", { deep: true, limit: 2 });
		assert.equal(calls, 1);
		assert.equal(deep[0]!.title, "固化温度");
		assert.equal(deep[0]!.score, 3);
		assert.ok(deep[0]!.reasons.some((reason) => reason.code === "evidence" && reason.detail.includes("Direct evidence")));
	});

	it("deep model failure reaches the caller with its original reason", async () => {
		const f = await fixture(undefined, async () => { throw new Error("fake judge unavailable"); });
		await f.source("a.md", "# 固化\n树脂固化反应。");
		await f.source("b.md", "# 温度\n树脂固化温度影响速率。");
		await assert.rejects(f.service.recall("固化", { deep: true }), { message: "fake judge unavailable" });
	});

	it("deep mode abandons a hung judge at the required twenty-second deadline", async (context) => {
		let entered!: () => void;
		let signal!: AbortSignal;
		const started = new Promise<void>((resolve) => { entered = resolve; });
		const f = await fixture(undefined, async (_query, _candidates, abort) => {
			signal = abort;
			entered();
			return new Promise(() => {});
		});
		await f.source("notes.md", "# 固化\n环氧树脂固化。");
		assert.ok((await f.service.recall("固化")).length > 0);
		context.mock.timers.enable({ apis: ["setTimeout"] });
		const pending = f.service.recall("固化", { deep: true });
		await started;
		context.mock.timers.tick(20_000);
		await assert.rejects(pending, { message: "Recall evidence deadline exceeded" });
		assert.equal(signal.aborted, true);
	});
});

