import fs from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:http";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Session } from "node:inspector/promises";

const [directory, mib = "40", readMode] = process.argv.slice(2);
const data = path.resolve(directory);
const folder = path.join(data, "materials");
await fs.mkdir(folder, { recursive: true });
const file = path.join(folder, "book.txt");
const fileBytes = Number(mib) * 1024 ** 2;
const marker = "Interstitialmagnetometry measures the reversible field response.";
if (!readMode || readMode === "test") {
  const stream = await fs.open(file, "w");
  try {
    for (let offset = 0, id = 0; offset < fileBytes; id++) {
      const sentence = `Laboratory observation ${id} describes fluid mechanics, boundary layers and temperature measurement. `;
      const text = Buffer.from(sentence.repeat(Math.ceil(760 / sentence.length)).slice(0, 759) + "\n");
      offset += (await stream.write(text.subarray(0, Math.min(text.length, fileBytes - offset)))).bytesWritten;
    }
    await stream.write(Buffer.from(`\n${marker}\n`), 0, marker.length + 2, fileBytes - marker.length - 2);
  } finally { await stream.close(); }
  await fs.writeFile(path.join(folder, "note.md"), "# Sample\nAn ordinary laboratory note.\n");
}

const ollama = new Worker(`
  const { createServer } = require('node:http');
  const { createHash } = require('node:crypto');
  const { parentPort } = require('node:worker_threads');
  const model = 'qwen3-embedding:0.6b';
  const server = createServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: model }] }));
    if (req.url !== '/api/embed') return res.writeHead(404).end();
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    const { input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const embeddings = input.map(text => {
      const hash = createHash('sha256').update(text).digest();
      return Array.from({length:1024}, (_,i) => (hash[i % hash.length] - 127 + i / 4096) / 4096);
    });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ embeddings }));
  });
  server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`, { eval: true });
const [embedPort] = await once(ollama, "message");
process.env.LH_DATA_DIR = path.join(data, "data");
process.env.LH_AUTH_FILE = path.join(data, "auth.json");
process.env.LH_EMBED_URL = `http://127.0.0.1:${embedPort}`;
process.env.LH_EMBED_MODEL = "qwen3-embedding:0.6b";
process.env.LH_IGNORE_ENV_KEYS = "1";
process.env.NODE_ENV = "test";
await fs.writeFile(process.env.LH_AUTH_FILE, "{}");
const { GET: health } = await import("../../app/api/health/route.ts");
const { addLibrary, removeLibrary, settledLibraryResponse } = await import("../../src/server/library.ts");
const { createRecallStore, recallStore } = await import("../../src/store/recall.ts");
const { recall } = await import("../../src/server/recall.ts");
const server = createServer(async (req, res) => {
  if (req.url !== "/api/health") return res.writeHead(404).end();
  const result = health();
  res.writeHead(result.status, Object.fromEntries(result.headers));
  res.end(await result.text());
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const probe = new Worker(`
  const { parentPort, workerData } = require('node:worker_threads');
  const { performance } = require('node:perf_hooks');
  let samples = [], peak = 0, pending = new Set();
  const ping = () => {
    const start = performance.now(), sampleList = samples;
    const request = (async () => {
      try {
        const res = await fetch(workerData, { signal: AbortSignal.timeout(30000) });
        if (!res.ok || (await res.json()).ok !== true) throw new Error('bad health');
        sampleList.push({ ms: performance.now() - start });
      } catch(error) { sampleList.push({ ms: performance.now() - start, error: error.message }); }
    })();
    pending.add(request);
    void request.finally(() => pending.delete(request));
  };
  setInterval(ping, 200);
  setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 25);
  parentPort.on('message', async command => {
    if (command === 'begin') { samples = []; peak = process.memoryUsage.rss(); parentPort.postMessage({ ready: true }); }
    if (command === 'end') {
      await Promise.all(pending);
      parentPort.postMessage({ requests: samples.length, worst: Math.max(0, ...samples.map(x => x.ms)), slow: samples.filter(x => x.ms > 1000).length, errors: samples.filter(x => x.error), peak });
    }
  });
`, { eval: true, workerData: `http://127.0.0.1:${server.address().port}/api/health` });
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
let operations = [];
for (const name of ["readIndexAsync", "writeIndex"]) {
  const original = recallStore[name];
  recallStore[name] = async (...args) => {
    const start = performance.now();
    try { return await original(...args); }
    finally { operations.push({ name, ms: Math.round(performance.now() - start), vectors: !!args[0]?.embeddings }); }
  };
}
async function measure(name, fn) {
  const session = process.env.LH_RECALL_BENCH_PROFILE === "1" ? new Session() : undefined;
  session?.connect();
  if (session) { await session.post("Profiler.enable"); await session.post("Profiler.setSamplingInterval", { interval: 2000 }); await session.post("Profiler.start"); }
  probe.postMessage("begin"); await once(probe, "message");
  loop.reset(); operations = [];
  // Let the histogram arm its timer before measuring a blocking call.
  await new Promise(resolve => setTimeout(resolve, 25));
  const initial = process.memoryUsage.rss();
  const start = performance.now();
  await fn();
  const elapsed = performance.now() - start;
  await new Promise(resolve => setTimeout(resolve, 25));
  const loopMax = loop.max / 1e6;
  probe.postMessage("end");
  const [result] = await once(probe, "message");
  const summary = { name, elapsed, loopMax, initial, ...result, operations };
  console.log(JSON.stringify(summary));
  if (session) {
    const { profile } = await session.post("Profiler.stop"); session.disconnect();
    await fs.writeFile(path.join(data, `${name}.cpuprofile`), JSON.stringify(profile));
  }
  return summary;
}
async function add() {
  const added = await addLibrary(new Request("http://fixture/library", { method: "POST", body: JSON.stringify({ paths: [folder] }) }));
  if (added.status !== 202) throw new Error(`Library add returned ${added.status}`);
  const stored = await (await settledLibraryResponse()).json();
  const root = stored.roots.find(entry => entry.path === folder) ?? stored.roots[0];
  if (!root?.files.some(entry => entry.filePath === file && entry.chunks > 0 && entry.embedded > 0)) throw new Error(JSON.stringify(stored));
  console.log(JSON.stringify({ indexed: root.files.map(({ chunks, embedded }) => ({ chunks, embedded })) }));
  return root.id;
}
async function coldWalk() {
  const cache = createRecallStore(path.join(data, "data", "recall"));
  // Disable library startup rescans for this fixture so both runs read the
  // same committed snapshot. Add, remove, and re-add are measured separately.
  const rootsFile = path.join(data, "data", "recall", "libraries.json");
  const libraries = JSON.parse(await fs.readFile(rootsFile, "utf8"));
  for (const root of libraries.roots) root.sync = false;
  await fs.writeFile(rootsFile, JSON.stringify(libraries));
  const { audioWalkOverviewResponse } = await import("../../src/server/audio-walk.ts");
  let syncReads = 0, asyncReads = 0;
  const originalSync = recallStore.readIndex, originalAsync = recallStore.readIndexAsync;
  recallStore.readIndex = () => { syncReads++; return cache.readIndex(); };
  recallStore.readIndexAsync = () => { asyncReads++; return cache.readIndexAsync(); };
  try {
    const summary = await measure("cold-walk", async () => {
      const res = await audioWalkOverviewResponse(new Request("http://fixture/api/walk"));
      const body = await res.json();
      if (!res.ok || !body.stats || !cache.committedIndex()?.embeddings) throw new Error(JSON.stringify(body));
    });
    console.log(JSON.stringify({ syncReads, asyncReads }));
    return { summary, syncReads, asyncReads };
  } finally {
    recallStore.readIndex = originalSync;
    recallStore.readIndexAsync = originalAsync;
  }
}
try {
  if (readMode === "cold-walk") {
    await coldWalk();
  } else if (readMode === "test") {
    const first = await measure("first", add);
    const { summary, syncReads, asyncReads } = await coldWalk();
    if (syncReads || asyncReads === 0 || [first, summary].some(result => !result.requests || result.errors.length || result.worst > 1000 || result.loopMax > 1000)) {
      throw new Error("Vector indexing and the cold Audio Walk overview must yield to health requests");
    }
  } else if (readMode) {
    await measure(readMode, async () => {
      const cache = createRecallStore(path.join(data, "data", "recall"));
      const saved = readMode === "cold-sync" ? cache.readIndex() : await cache.readIndexAsync();
      if (!saved || !saved.embeddings) throw new Error("Missing vector index");
      console.log(JSON.stringify({ docs: saved.documents.length, vectors: Object.keys(saved.embeddings.vectors).length }));
    });
  } else {
    let id;
    await measure("first", async () => { id = await add(); });
    await measure("remove", async () => { await removeLibrary(new Request(`http://fixture/library?id=${id}`)); });
    await measure("readd", add);
    await measure("search", async () => {
      const matches = await recall("interstitialmagnetometry reversible field response");
      if (!matches.some(match => match.snippet.includes(marker))) throw new Error(JSON.stringify(matches));
      console.log(JSON.stringify({ found: marker }));
    });
  }
} finally {
  loop.disable();
  await Promise.all([probe.terminate(), ollama.terminate()]);
  server.closeAllConnections(); server.close();
}
