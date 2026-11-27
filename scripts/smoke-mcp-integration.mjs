// Isolated integration acceptance. Never discovers or contacts the live application/speech service.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { TokenStore } from '../mcp/token-store.ts';
import { ReviewSessions } from '../mcp/auth.ts';

const dir = await mkdtemp(path.join(tmpdir(), 'lh-p0-integration-'));
const base = 'http://127.0.0.1:10012';
const legacy = randomBytes(32).toString('base64url');
const env = { ...process.env, LH_MCP_TOKEN: '', LH_MCP_PORT: '10012', LH_PUBLIC_BASE_URL: base,
 LH_MCP_TOKEN_FILE: path.join(dir, 'legacy'), LH_MCP_TOKENS_FILE: path.join(dir, 'named-tokens.json'),
 LH_MCP_DISABLE_LEGACY: '0', LH_MCP_AUDIT_FILE: path.join(dir, 'audit.jsonl'), LH_MCP_QUOTA_FILE: path.join(dir, 'quota.json'),
 LH_MCP_REVIEW_SESSIONS_FILE: path.join(dir, 'reviews.json'), LH_VOICE_DATA_DIR: path.join(dir, 'voice'),
 LH_MCP_RATE_PER_MINUTE: '100', LH_MCP_DAILY_CAP: '100', LH_MCP_CAPABILITY_PER_MINUTE: '100',
 LH_MCP_CAPABILITY_GLOBAL_PER_MINUTE: '100', LH_MCP_FAILED_AUTH_PER_MINUTE: '100', LH_MCP_TRUST_LOOPBACK_PROXY: '0',
 LH_VOICE_SPEECH_URL: '', LH_WAIT_MS: '1' };
const messages = [{ role: 'assistant', id: 'a', content: [{ type: 'toolCall', id: 'question', name: 'probe', arguments: { question: 'Say hello', answerType: 'spoken', expected: 'Hello world', referenceAnswer: 'Say hello', explanation: 'e', correctAnswer: 'x' } }], timestamp: 1 }];
const backend = createServer((req, res) => {
 // No real grading: analysis deliberately fails locally, after upload acceptance.
 if (req.url === '/api/speech/analyze') { req.resume(); res.writeHead(503).end(); return; }
 res.setHeader('Content-Type', 'application/json');
 res.end(JSON.stringify({ id: req.url?.split('/').at(-1), title: 'Isolated synthetic spoken question', messages, turnInFlight: false }));
});
let child, exited;
try {
 await writeFile(env.LH_MCP_TOKEN_FILE, legacy, { mode: 0o600 });
 const store = new TokenStore(env.LH_MCP_TOKENS_FILE, env.LH_MCP_TOKEN_FILE);
 const review = await store.create('smoke-review', 'review');
 const read = await store.create('smoke-read', 'read');
 backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
 env.LH_URL = `http://127.0.0.1:${backend.address().port}`;
 child = spawn(process.execPath, ['--import', 'tsx', 'mcp/learnharness-mcp.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
 exited = once(child, 'exit'); let logs = ''; child.stderr.on('data', b => { logs += b; });
 await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Isolated MCP startup timeout')), 20000);
  child.stdout.on('data', b => { logs += b; if (String(b).includes('LearnHarness MCP on')) { clearTimeout(timer); resolve(); } });
  child.once('exit', () => { clearTimeout(timer); reject(new Error('Isolated MCP exited')); });
 });
 async function rpc(token, method, params) {
  const response = await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  assert.equal(response.status, 200); return (await response.json()).result;
 }
 for (const [name, token, count] of [['legacy full', legacy, 12], ['review', review, 12], ['read', read, 5]]) {
  const listed = await rpc(token, 'tools/list'); assert.equal(listed.tools.length, count);
  for (const voice of ['prepare_audio_upload', 'submit_spoken_answer', 'get_spoken_result']) assert.equal(listed.tools.some(t => t.name === voice), name !== 'read');
  console.log(`${name}: tools/list ${count}, voice visibility correct`);
 }
 async function prepare(session) {
  await new ReviewSessions(env.LH_MCP_REVIEW_SESSIONS_FILE).add(session);
  const result = await rpc(review, 'tools/call', { name: 'prepare_audio_upload', arguments: { session_id: session } });
  assert.equal(result.isError, undefined); const value = JSON.parse(result.content[0].text);
  assert.ok(value.record_url.startsWith(base + '/r/')); return value;
 }
 const p = await prepare('signed-upload');
 assert.equal((await fetch(p.record_url)).status, 200); console.log('prepare_audio_upload: /r/ URL; recording page HTTP 200');
 // A valid one-second mono PCM WAV, transcoded only by this isolated process.
 const audio = Buffer.alloc(44 + 32000); audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
 audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22); audio.writeUInt32LE(16000, 24);
 audio.writeUInt32LE(32000, 28); audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(32000, 40);
 assert.equal((await fetch(p.upload_url, { method: 'POST', body: audio })).status, 202);
 assert.equal((await fetch(p.upload_url, { method: 'POST', body: audio })).status, 409);
 console.log('Signed upload HTTP 202; second upload HTTP 409');
 for (const route of [p.record_url + '/status', p.upload_url + '/status']) assert.equal((await fetch(route)).status, 200);
 const forged = p.record_url.slice(0, -1) + (p.record_url.endsWith('A') ? 'B' : 'A');
 assert.equal((await fetch(forged)).status, 404); console.log('Forged capability HTTP 404; both status paths HTTP 200');
 for (const [name, token, expected] of [['none', undefined, 401], ['read', read, 403], ['review', review, 202], ['legacy full', legacy, 202]]) {
  const upload = await prepare('bearer-' + name);
  const response = await fetch(`${base}/audio-jobs/${upload.job_id}/upload`, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: audio });
  assert.equal(response.status, expected); console.log(`Bearer upload ${name}: HTTP ${expected}`);
 }
 for (const secret of [legacy, review, read, p.record_url.split('/').at(-1)]) assert.equal(logs.includes(secret), false);
 console.log('Request logs contain no temporary credentials or capability tokens; grading skipped using synthetic local backend');
} finally {
 if (child) { child.kill(); await exited; }
 backend.closeAllConnections(); if (backend.listening) await new Promise(resolve => backend.close(resolve));
 // Only remove the absolute temporary directory created by this script.
 assert.ok(path.resolve(dir).startsWith(path.resolve(tmpdir()) + path.sep));
 await rm(dir, { recursive: true, force: true });
}
const probe = createServer(); probe.listen(10012, '127.0.0.1'); await once(probe, 'listening'); await new Promise(resolve => probe.close(resolve));
console.log('Isolated MCP stopped; port 10012 free; temporary token/voice directories removed');
