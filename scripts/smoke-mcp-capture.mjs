// Isolated acceptance: real MCP transport + app capture handler, synthetic teacher.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';

export async function smokeCapture(port = 10014) {
 if (port === 0) { const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening"); port = probe.address().port; await new Promise(resolve => probe.close(resolve)); }
 const dir = await mkdtemp(path.join(tmpdir(), 'lh-capture-smoke-'));
 const dataDir = path.join(dir, 'data');
 const env = { ...process.env, LH_DATA_DIR: dataDir, LH_AUTH_FILE: path.join(dir, 'empty-credentials'),
  LH_MCP_PORT: String(port), LH_PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, LH_MCP_TOKEN: '',
  LH_MCP_TOKEN_FILE: path.join(dir, 'unused-legacy'), LH_MCP_TOKENS_FILE: path.join(dir, 'named'),
  LH_MCP_DISABLE_LEGACY: '1', LH_MCP_QUOTA_FILE: path.join(dir, 'quota'), LH_MCP_AUDIT_FILE: path.join(dir, 'audit'),
  LH_MCP_REVIEW_SESSIONS_FILE: path.join(dir, 'reviews'), LH_VOICE_DATA_DIR: path.join(dir, 'voice'),
  LH_VOICE_SPEECH_URL: '', LH_MCP_RATE_PER_MINUTE: '500', LH_MCP_FAILED_AUTH_PER_MINUTE: '500',
  LH_MCP_DAILY_CAP: '20', LH_WAIT_MS: '10', LH_CAPTURE_DAILY_BYTES: String(10 * 1024 * 1024 + 1024),
  LH_CAPTURE_BLOB_MAX_BYTES: String(10 * 1024 * 1024 + 1024), CHROME_PATH: path.join(dir, 'no-chrome') };
 // App modules resolve their data paths at import time, within this isolated process.
 Object.assign(process.env, { LH_DATA_DIR: dataDir, LH_AUTH_FILE: env.LH_AUTH_FILE, LH_CAPTURE_BLOB_MAX_BYTES: env.LH_CAPTURE_BLOB_MAX_BYTES });
 await writeFile(env.LH_AUTH_FILE, '{}');
 await mkdir(path.join(dataDir, 'graph'), { recursive: true });
 const node = { id: 'p1', name: 'Stress', statement: 'Force per unit area', aliases: [], createdAt: new Date().toISOString(), provenance: [] };
 await writeFile(path.join(dataDir, 'graph', 'nodes.jsonl'), JSON.stringify(node) + '\n');
 const { captureRequest } = await import('../src/server/capture.ts');
 const { captureStore } = await import('../src/store/capture.ts');
 const { createInboxOrganizer } = await import('../src/server/inbox-organizer.ts');
 const { safeTeachingPriorities } = await import('../src/core/capture-safety.ts');
 await mkdir(path.join(dataDir, 'capture'), { recursive: true });
 await writeFile(path.join(dataDir, 'capture', 'write.lock'), JSON.stringify({ pid: process.pid, timestamp: Date.now() - 120000, nonce: 'crashed-writer' }));
 const { TokenStore } = await import('../mcp/token-store.ts');
 const store = new TokenStore(env.LH_MCP_TOKENS_FILE, env.LH_MCP_TOKEN_FILE, true);
 const full = await store.create('owner-fixture', 'full');
 const review = await store.create('review-fixture', 'review');
 const read = await store.create('reader-fixture', 'read');
 const quota = await store.create('quota-fixture', 'full');
 const chats = new Map(); let count = 0, teacherInputs = 0, slowRecall = false, failNext = false;
 const timers = new Set();
 const backend = createServer(async (req, res) => {
  try {
   const pathname = new URL(req.url, 'http://localhost').pathname;
   if (pathname === '/api/inbox' || pathname === '/api/review/flag') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const response = await captureRequest(new Request('http://localhost' + pathname, { method: 'POST', body: Buffer.concat(chunks), headers: { 'content-type': 'application/json', 'x-lh-capture-owner': req.headers['x-lh-capture-owner'] ?? 'local' } }), pathname === '/api/inbox' ? 'capture' : 'flag', () => {});
    res.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text()); return;
   }
   const json = value => { if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
   if (pathname === '/api/health') { json({ ok: true }); return; }
   if (pathname === '/api/recall') {
    if (slowRecall) { const timer = setTimeout(() => { timers.delete(timer); json([]); }, 3500); timers.add(timer); }
    else json([{ kind: 'proposition', id: 'p1', title: 'Stress', snippet: 'fixture', score: 1, reasons: [] }]);
    return;
   }
   if (pathname === '/api/review') { json({ groups: [{ picks: [{ ...node }], due: 1 }] }); return; }
   if (pathname === '/api/chats' && req.method === 'GET') { json({ chats: [] }); return; }
   if (pathname === '/api/chats' && req.method === 'POST') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)); const id = 'session-' + (++count);
    chats.set(id, { id, title: body.title, messages: [], turnInFlight: false });
    if (body.title.startsWith('Delayed')) { const timer = setTimeout(() => { timers.delete(timer); json({ id }); }, 3100); timers.add(timer); }
    else json({ id }); return;
   }
   if (pathname === '/api/chat') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)); const chat = chats.get(body.chatId);
    if (failNext) { failNext = false; res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'fixture busy' })); return; }
    teacherInputs++; chat.turnInFlight = true;
    chat.messages.push({ role: 'user', content: body.input.text ?? 'answer', timestamp: Date.now() });
    const timer = setTimeout(() => {
     timers.delete(timer); chat.messages.push({ role: 'assistant', content: [{ type: 'text', text: '应力是单位面积上的力。Stress describes force per area.\n|a|b|\n|---|---|\n|1|2|\n$$\\frac{F}{A}$$\n![figure](https://invalid.example/image.png)\n```js\ncode();\n```' }], timestamp: Date.now() }); chat.turnInFlight = false;
    }, 650); timers.add(timer);
    const ack = setTimeout(() => { timers.delete(ack); json({ ok: true }); }, 150); timers.add(ack); return;
   }
   if (pathname.startsWith('/api/chats/')) { json(chats.get(pathname.split('/').at(-1))); return; }
   res.writeHead(404).end();
  } catch { if (!res.headersSent) res.writeHead(500).end(); }
 });
 let child, exited; let logs = ''; const latencies = {};
 try {
  backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
  env.LH_URL = `http://127.0.0.1:${backend.address().port}`;
  child = spawn(process.execPath, ['--import', 'tsx', 'mcp/learnharness-mcp.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = once(child, 'exit'); child.stderr.on('data', b => { logs += b; });
  await new Promise((resolve, reject) => {
   const timer = setTimeout(() => reject(new Error('MCP startup timeout')), 20000);
   child.stdout.on('data', b => { logs += b; if (String(b).includes('LearnHarness MCP on')) { clearTimeout(timer); resolve(); } });
   child.once('exit', () => { clearTimeout(timer); reject(new Error('MCP startup failed')); });
  });
  async function call(token, name, args, label) {
   const start = performance.now();
   const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
   const body = await response.json(); if (label) latencies[label] = Math.round(performance.now() - start);
   return { response, result: body.result };
  }
  const captured = await call(review, 'capture', { kind: 'question', text: 'What is stress?', event_id: 'capture' }, 'capture');
  assert.equal(captured.result.isError, undefined); assert.equal(captured.result.structuredContent.data.related_propositions[0].id, 'p1');
  assert.equal((await call(review, 'capture', { kind: 'question', text: 'What is stress?', event_id: 'capture' })).result.structuredContent.data.inbox_id, captured.result.structuredContent.data.inbox_id);
  const url = await call(review, 'capture', { kind: 'resource', url: 'https://invalid.example/shared', title: 'Shared page' }, 'share_url');
  assert.equal(url.result.structuredContent.data.item.fetch_status, 'pending');
  const attached = await call(review, 'capture', { kind: 'resource', attachment: { filename: '../../note.txt', mime: 'text/plain', base64: Buffer.from('fixture document').toString('base64') } }, 'attachment');
  assert.equal(attached.result.structuredContent.data.item.attachment.filename, 'note.txt');
  const maxArgs = { kind: 'resource', event_id: 'max-file', attachment: { filename: 'maximum.txt', mime: 'text/plain', base64: Buffer.alloc(10 * 1024 * 1024, 97).toString('base64') } };
  const maxFile = await call(review, 'capture', maxArgs, 'attachment_10_mib');
  assert.equal(maxFile.result.isError, undefined); assert.equal(maxFile.result.structuredContent.data.item.attachment.size, 10 * 1024 * 1024); assert.ok(latencies.attachment_10_mib < 3000);
  assert.equal((await call(review, 'capture', maxArgs)).result.structuredContent.data.inbox_id, maxFile.result.structuredContent.data.inbox_id);
  assert.equal((await call(review, 'capture', { kind: 'resource', attachment: { filename: 'bad.exe', mime: 'application/octet-stream', base64: 'YQ==' } })).result.isError, true);
  const extraFile = { kind: 'resource', attachment: { filename: 'extra.txt', mime: 'text/plain', base64: Buffer.alloc(2048, 98).toString('base64') } };
  const overBytes = await call(review, 'capture', extraFile);
  assert.equal(overBytes.result.structuredContent.data.http_status, 429); assert.equal(overBytes.result.structuredContent.data.code, 'quota_exceeded');
  const overBlob = await call(full, 'capture', extraFile);
  assert.equal(overBlob.result.structuredContent.data.http_status, 507); assert.equal(overBlob.result.structuredContent.data.code, 'quota_exceeded');
  const mismatch = await call(full, 'capture', { kind: 'resource', attachment: { filename: 'fake.png', mime: 'image/png', base64: 'YQ==' } });
  assert.equal(mismatch.result.structuredContent.data.http_status, 415); assert.equal(mismatch.result.structuredContent.data.code, 'mime_mismatch');
  const flagArgs = { prop_ids: ['p1'], evidence: 'I still cannot explain it', severity: 'high', event_id: 'flag' };
  const flag = await call(review, 'flag_for_teaching', flagArgs, 'flag_for_teaching');
  assert.equal((await call(review, 'flag_for_teaching', flagArgs)).result.structuredContent.data.ticket_id, flag.result.structuredContent.data.ticket_id);
  slowRecall = true;
  const slow = await call(review, 'capture', { kind: 'question', text: 'Slow recall fixture', event_id: 'slow' }, 'capture_slow_recall');
  assert.equal(slow.result.isError, undefined); assert.deepEqual(slow.result.structuredContent.data.related_propositions, []); assert.ok(latencies.capture_slow_recall < 3000); slowRecall = false;
  for (const name of ['capture', 'flag_for_teaching']) assert.equal((await call(read, name, {})).result._meta.status, 403);
  for (const render of ['text', 'voice']) assert.equal((await call(review, 'start_session', { mode: 'lesson', topic: 'denied', wait: false, render })).result._meta.status, 403);
  const started = await call(full, 'start_session', { mode: 'lesson', topic: 'Stress', wait: false, render: 'voice' }, 'start_session_wait_false');
  const id = started.result.structuredContent.data.session_id; assert.ok(id); assert.ok(started.result.structuredContent.data.turn_id); assert.ok(latencies.start_session_wait_false < 1000);
  async function done(sessionId) {
   const deadline = Date.now() + 5000; let result, sawRunning = false;
   do {
    result = (await call(full, 'get_session', { session_id: sessionId, wait: false, render: 'voice' }, 'get_session_wait_false')).result;
    if (result.structuredContent.data.status === 'done') { assert.ok(sawRunning); return result; }
    assert.ok(['pending', 'running'].includes(result.structuredContent.data.status)); sawRunning = true;
    await new Promise(resolve => setTimeout(resolve, 30));
   } while (Date.now() < deadline);
   throw new Error('Synthetic teacher never completed');
  }
  const pendingBusy = await call(full, 'send_message', { session_id: id, message: 'Pending rejected', wait: false }, 'busy_pending');
  assert.equal(pendingBusy.result.isError, true); assert.equal(pendingBusy.result.structuredContent.data.status, 'busy'); assert.equal(pendingBusy.result.structuredContent.data.turn_id, undefined);
  await new Promise(resolve => setTimeout(resolve, 180));
  const runningBusy = await call(full, 'send_message', { session_id: id, message: 'Running rejected', wait: false }, 'busy_running');
  assert.equal(runningBusy.result.isError, true); assert.equal(runningBusy.result.structuredContent.data.status, 'busy'); assert.equal(runningBusy.result.structuredContent.data.turn_id, undefined);
  const finished = await done(id); assert.equal(teacherInputs, 1);
  assert.doesNotMatch(finished.content[0].text, /\||\$|\\|!\[|```/); assert.match(finished.structuredContent.data.full_text, /Stress/);
  const sent = await call(full, 'send_message', { session_id: id, message: 'Explain again', wait: false }, 'send_message_wait_false');
  assert.ok(latencies.send_message_wait_false < 1000); assert.notEqual(sent.result.structuredContent.data.turn_id, started.result.structuredContent.data.turn_id); await done(id);
  failNext = true;
  await call(full, 'send_message', { session_id: id, message: 'HTTP error fixture', wait: false });
  await new Promise(resolve => setTimeout(resolve, 50));
  const failed = await call(full, 'get_session', { session_id: id, wait: false });
  assert.equal(failed.result.isError, true); assert.equal(failed.result.structuredContent.data.http_status, 409); assert.equal(failed.result.structuredContent.data.cause, 'busy');
  chats.get(id).messages.push({ role: 'assistant', id: 'external-new', timestamp: Date.now(), content: [{ type: 'text', text: 'Recovered.\n```svg\n<svg xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="5"/></svg>\n```' }] });
  const recovered = await call(full, 'get_session', { session_id: id, wait: false }, 'poll_svg_no_chrome');
  assert.equal(recovered.result.isError, undefined); assert.equal(recovered.result.structuredContent.data.status, 'done'); assert.ok(recovered.result.structuredContent.data.blocks.some(block => block.kind === 'svg')); assert.ok(latencies.poll_svg_no_chrome < 3000);
  const beforeCreates = count;
  const beforeQuota = JSON.parse(await readFile(env.LH_MCP_QUOTA_FILE, 'utf8'));
  const timeoutArgs = { mode: 'lesson', topic: 'Delayed fixture', wait: false, event_id: 'recover-timeout' };
  const timedOut = await call(full, 'start_session', timeoutArgs, 'start_timeout'); assert.equal(timedOut.result.isError, true);
  const retried = await call(full, 'start_session', timeoutArgs, 'start_timeout_retry');
  assert.ok(retried.result.structuredContent.data.session_id); assert.equal(count, beforeCreates + 1);
  const afterQuota = JSON.parse(await readFile(env.LH_MCP_QUOTA_FILE, 'utf8'));
  assert.equal(Object.values(afterQuota.counts).reduce((a,b)=>a+b,0), Object.values(beforeQuota.counts).reduce((a,b)=>a+b,0) + 1);
  await done(retried.result.structuredContent.data.session_id);
  const beforeBlind = count, beforeBlindQuota = JSON.parse(await readFile(env.LH_MCP_QUOTA_FILE, 'utf8'));
  const blindArgs = { mode: 'lesson', topic: 'Delayed blind fixture', wait: false };
  assert.equal((await call(full, 'start_session', blindArgs, 'blind_start_timeout')).result.isError, true);
  const blindRetry = await call(full, 'start_session', blindArgs, 'blind_start_retry');
  assert.ok(blindRetry.result.structuredContent.data.session_id); assert.equal(count, beforeBlind + 1);
  const afterBlindQuota = JSON.parse(await readFile(env.LH_MCP_QUOTA_FILE, 'utf8'));
  assert.equal(Object.values(afterBlindQuota.counts).reduce((a,b)=>a+b,0), Object.values(beforeBlindQuota.counts).reduce((a,b)=>a+b,0) + 1);
  await done(blindRetry.result.structuredContent.data.session_id);
  assert.equal((await call(review, 'send_message', { session_id: id, message: 'denied', wait: false, render: 'voice' })).result._meta.status, 403);
  const reviewStart = await call(review, 'start_session', { mode: 'review', wait: false, render: 'voice' }, 'review_start_wait_false');
  assert.ok(reviewStart.result.structuredContent.data.session_id); await done(reviewStart.result.structuredContent.data.session_id);
  const reviewSend = await call(review, 'send_message', { session_id: reviewStart.result.structuredContent.data.session_id, message: 'My own explanation', wait: false }, 'review_send_wait_false');
  assert.equal(reviewSend.result.isError, undefined);
  // Each invocation reserves the existing expensive quota, even with wait=false.
  for (let n = 0; n < 20; n++) assert.equal((await call(quota, 'send_message', { session_id: id, wait: false })).response.status, 200);
  assert.equal((await call(quota, 'start_session', { mode: 'lesson', topic: 'Over cap', wait: false })).response.status, 429);
  const organizationStart = performance.now();
  const organizer = createInboxOrganizer({ store: captureStore, embed: async texts => texts.map(() => [1, 0]), recall: async () => [{ kind: 'proposition', id: 'p1', title: 'Stress', score: 1, snippet: '', reasons: [] }], nodeNames: new Map([['p1', 'Stress']]) }, { ...process.env, LH_INBOX_SUMMARY_DAILY_CALLS: '0' });
  try { assert.equal((await organizer.organize()).status, 'done'); } finally { organizer.stop(); }
  latencies.organizer_fake_embeddings = Math.round(performance.now() - organizationStart);
  const snapshot = { ...captureStore.readPriorities(), clusters: captureStore.readOrganization().clusters };
  const organized = safeTeachingPriorities(snapshot);
  assert.ok(organized.clusters.length > 0 && organized.clusters.length <= 20);
  assert.ok(organized.clusters.every(cluster => cluster.summary.length <= 300));
  const raw = safeTeachingPriorities(snapshot, organized.clusters.find(cluster => cluster.cluster_id.startsWith('inbox-')).cluster_id);
  assert.ok(raw.items.length > 0 && raw.items.length <= 20);
  assert.ok(captureStore.readPriorities().inbox.every(item => item.processed_at));
  for (const secret of [full, review, read, quota]) assert.equal(logs.includes(secret), false);
  assert.equal(logs.includes('fixture document'), false);
  const audit = await readFile(env.LH_MCP_AUDIT_FILE, 'utf8');
  for (const sensitive of [full, review, read, quota, 'fixture document', 'My own explanation']) assert.equal(audit.includes(sensitive), false);
  console.log(JSON.stringify({ port, latencies_ms: latencies, teacher_inputs: teacherInputs, assertions: 'stale writer recovery, byte/blob quotas, MIME sniffing, busy/error handling, SVG polling, explicit and blind timeout recovery without recharging, organized clusters/raw views, scopes and log redaction passed' }, null, 2));
  return latencies;
 } finally {
  if (child) { child.kill(); await exited; }
  for (const timer of timers) clearTimeout(timer);
  backend.closeAllConnections(); if (backend.listening) await new Promise(resolve => backend.close(resolve));
  assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir()) + path.sep)); await rm(dir, { recursive: true, force: true });
 }
}
if (process.argv[1]?.endsWith('smoke-mcp-capture.mjs')) await smokeCapture();
