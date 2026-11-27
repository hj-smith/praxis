import { randomBytes } from "node:crypto";
import type { VoiceJob } from "./voice-jobs.ts";

const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// Kept as plain browser JS: no framework, remote dependencies, or credentials.
export const RECORDING_SCRIPT = String.raw`
(() => {
  const $ = id => document.getElementById(id);
  const record = $('record'), send = $('send'), redo = $('redo'), picker = $('file');
  const playback = $('playback'), message = $('status'), timer = $('timer'), meter = $('level');
  let recorder, stream, context, animation, interval, blob, objectUrl, uploading = false, used = false, busy = false;
  const endpoint = location.pathname.replace(/\/$/, '');
  let saved = Promise.resolve();
  const database = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
    const request = indexedDB.open('learnharness-recordings', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('recordings');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  async function local(action, value) {
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('recordings', action === 'get' ? 'readonly' : 'readwrite');
      const store = tx.objectStore('recordings');
      const request = action === 'put' ? store.put(value, endpoint) : store[action](endpoint);
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  const say = text => { message.textContent = text; };
  const release = () => {
    stream?.getTracks().forEach(t => t.stop()); stream = null;
    if (context) { context.close().catch(() => {}); context = null; }
    cancelAnimationFrame(animation); clearInterval(interval); meter.value = 0;
  };
  const reset = () => {
    blob = null; if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null;
    playback.removeAttribute('src'); playback.hidden = true; send.disabled = true; redo.disabled = true;
    picker.value = ''; timer.textContent = '0:00';
  };
  const select = (file, restoring = false) => {
    if (!file || !file.size) return say('音频为空，请重新录音。');
    if (file.size > 25 * 1024 * 1024) { reset(); return say('音频不能超过 25 MB，请重新录音。'); }
    reset(); blob = file; objectUrl = URL.createObjectURL(file); playback.src = objectUrl;
    playback.hidden = false; send.disabled = false; redo.disabled = false;
    saved = restoring ? Promise.resolve() : local('put', file);
    saved.catch(() => { send.disabled = true; say('无法保存录音，请允许浏览器存储后重试。'); });
    say(restoring ? '发现本地保存的录音，点击继续上传/重试。' : '录音已保存在本机。先试听，满意后发送；也可以重录。');
  };
  playback.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(playback.duration) && playback.duration > 600) { reset(); say('录音不能超过 600 秒，请重新录音。'); }
  });
  const lock = () => { used = true; record.disabled = true; picker.disabled = true; send.disabled = true; redo.disabled = true; };
  async function poll() {
    try {
      const res = await fetch(endpoint + '/status', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) { lock(); say(data.error?.message || data.error || '录音链接无法使用，请重新获取。'); return; }
      if (data.upload_used) { lock(); await local('delete').catch(() => {}); }
      else if (data.upload_offset > 0) { record.disabled = true; picker.disabled = true; redo.disabled = true; send.textContent = '继续上传/重试'; }
      if (data.status === 'done') {
        lock(); $('result').hidden = false;
        $('summary').textContent = data.result.spoken_summary;
        $('transcript').textContent = data.result.transcript;
        say('分析完成，可以回到学伴继续练习。'); return;
      }
      if (data.status === 'error' || data.status === 'expired') { lock(); say(data.error?.message || '录音链接已过期，请重新获取。'); return; }
      if (data.status === 'queued') say('已收到，正在等待分析。');
      if (data.status === 'running') say(data.phase === 'grading' ? '语音已分析，老师正在点评，请稍候。' : '分析中，请稍候。');
      if (data.upload_used || data.status !== 'waiting_for_audio') setTimeout(poll, 2000);
    } catch { say('网络连接中断，正在重试；请勿重复发送。'); setTimeout(poll, 5000); }
  }
  record.addEventListener('click', async () => {
    if (recorder?.state === 'recording') { recorder.stop(); return; }
    if (used || busy || uploading) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { say('此浏览器不支持直接录音，请使用下面的音频文件选择器。'); return; }
    busy = true; record.disabled = true;
    try {
      // Safari needs Web Audio construction/resume in the synchronous gesture.
      try {
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (Audio) { context = new Audio(); context.resume().catch(() => {}); }
      } catch { /* Optional meter must not block recording. */ }
      reset();
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = ['audio/webm;codecs=opus', 'audio/mp4'].find(type => typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(type));
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      const chunks = []; let bytes = 0;
      recorder.ondataavailable = event => {
        if (event.data.size) { chunks.push(event.data); bytes += event.data.size; }
        if (bytes > 25 * 1024 * 1024 && recorder.state === 'recording') recorder.stop();
      };
      recorder.onstop = () => {
        const type = recorder.mimeType || chunks[0]?.type || 'audio/mp4';
        release(); record.textContent = '录音'; picker.disabled = used; record.disabled = used;
        if (!used) select(new Blob(chunks, { type }));
      };
      recorder.onerror = () => { release(); say('录音中断，请重新录音或选择音频文件。'); };
      recorder.start(250); record.textContent = '停止'; record.disabled = false; picker.disabled = true;
      say('正在录音，最长 10 分钟。');
      const started = performance.now();
      interval = setInterval(() => {
        const seconds = Math.floor((performance.now() - started) / 1000);
        timer.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
        if (seconds >= 600 && recorder.state === 'recording') recorder.stop();
      }, 200);
      try {
        if (context) {
          const analyser = context.createAnalyser(); analyser.fftSize = 256;
          context.createMediaStreamSource(stream).connect(analyser);
          const samples = new Uint8Array(analyser.fftSize);
          const tick = () => { analyser.getByteTimeDomainData(samples); meter.value = Math.min(1, Math.sqrt(samples.reduce((sum, v) => sum + ((v - 128) / 128) ** 2, 0) / samples.length) * 4); animation = requestAnimationFrame(tick); };
          tick();
        }
      } catch { /* Recording remains usable without the optional level meter. */ }
    } catch (error) {
      release(); record.disabled = used; picker.disabled = used;
      say(error.name === 'NotAllowedError' ? '麦克风权限被拒绝，请在浏览器设置中允许麦克风，或选择音频文件。' : '无法打开麦克风，请检查设备或选择音频文件。');
    } finally { busy = false; }
  });
  redo.addEventListener('click', () => { local('delete').catch(() => {}); reset(); say('可以重新录音了。'); record.focus(); });
  picker.addEventListener('change', () => select(picker.files?.[0]));
  send.addEventListener('click', async () => {
    if (!blob || uploading || used) return;
    uploading = true; send.disabled = true; record.disabled = true; redo.disabled = true; picker.disabled = true;
    say('正在发送，请稍候。');
    try {
      const progress = $('upload-progress'); progress.hidden = false; progress.value = 0;
      await saved;
      let response = await fetch(endpoint + '/status', { cache: 'no-store' });
      let data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || '无法查询上传进度');
      if (!data.upload_used) {
        let offset = data.upload_offset || 0;
        do {
          const part = blob.slice(offset, offset + 256 * 1024);
          response = await fetch('/upload/' + endpoint.split('/').pop(), {
            method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream', 'Upload-Offset': String(offset), 'Upload-Length': String(blob.size) }, body: part
          });
          data = await response.json();
          if (!response.ok) throw new Error(data.error?.message || '上传中断');
          offset = data.upload_offset;
          progress.value = Math.round(offset / blob.size * 100);
          say('正在发送 ' + progress.value + '%');
        } while (!data.upload_used);
      }
      lock(); await local('delete');
      say('已收到，分析中。'); await poll();
    } catch (error) { send.disabled = false; send.textContent = '继续上传/重试'; say('录音仍保存在本机。' + error.message + '；请点击继续上传/重试，或重新打开同一链接。'); }
    finally { uploading = false; $('upload-progress').hidden = true; }
  });
  window.addEventListener('pagehide', () => { if (recorder?.state === 'recording') recorder.stop(); release(); });
  say('点击录音开始，或选择已有音频。');
  local('get').then(file => { if (file) select(file, true); return poll(); }).catch(() => { say('无法读取本地录音存储，请允许浏览器存储。'); poll(); });
})();`;

export function recordingPage(job: VoiceJob) {
	const nonce = randomBytes(18).toString("base64");
	const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; media-src 'self' blob:; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`;
	return { csp, html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>口语练习 · LearnHarness</title><style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f6f7f1;color:#1f2a1f;font:1rem/1.75 system-ui,sans-serif}main{max-width:38rem;margin:auto;padding:clamp(20px,5vw,40px)}h1{font-size:1.6rem;margin:0 0 24px;line-height:1.35}h2{font-size:1.1rem;margin:24px 0 8px}p{margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}.prompt{font-size:1.15rem}.expected{background:#fff;padding:16px;border:1px solid #d9ddd0;border-radius:8px}.controls{margin-top:28px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}button{font:inherit;min-height:48px;padding:10px 24px;border:1px solid #899582;border-radius:8px;background:#fff;color:inherit;cursor:pointer}button.primary{background:#942392;border-color:#942392;color:#fff;min-width:128px;font-weight:600}button:disabled{opacity:.5;cursor:default}button:hover:enabled{filter:brightness(.94)}:focus-visible{outline:3px solid #2a7ab0;outline-offset:3px}#timer{font-variant-numeric:tabular-nums}meter{width:100%;height:20px;accent-color:#942392;margin:12px 0}audio{width:100%;margin:16px 0}.file-label{display:block;margin-top:24px}input{max-width:100%;font:inherit;min-height:48px;accent-color:#942392}#status{min-height:3.5em;color:#53614f;margin-top:24px}#summary{font-weight:600;font-size:1.15rem}small{color:#53614f}::selection{background:#f8eaf7;color:#8b2089}[hidden]{display:none!important}@media(prefers-reduced-motion:no-preference){button{transition:background-color .15s ease-out}}
</style></head><body><main>${job.audio_url ? `<audio controls src="${job.audio_url.replace(/&/g,"&amp;").replace(/"/g,"&quot;")}"></audio>` : ""}<h1>口语练习</h1><p class="prompt">${escape(job.prompt_text)}</p>${job.expected_text ? `<h2>请朗读</h2><p class="expected">${escape(job.expected_text)}</p>` : ""}<div class="controls"><button id="record" class="primary">录音</button><span id="timer" aria-label="录音时长">0:00</span></div><meter id="level" min="0" max="1" value="0" aria-label="麦克风音量"></meter><audio id="playback" controls hidden></audio><div class="controls"><button id="redo" disabled>重录</button><button id="send" class="primary" disabled>发送</button></div><label class="file-label" for="file">也可以选择音频文件</label><input id="file" type="file" accept="audio/*"><p><small>最长 600 秒 · 最大 25 MB · 收到后约 20 秒出结果</small></p><progress id="upload-progress" max="100" value="0" hidden aria-label="上传进度"></progress><p id="status" role="status" aria-live="polite"></p><section id="result" hidden aria-label="练习结果"><h2>本次反馈</h2><p id="summary"></p><h2>听到的内容</h2><p id="transcript"></p></section></main><script nonce="${nonce}">${RECORDING_SCRIPT}</script></body></html>` };
}
