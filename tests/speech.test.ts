import assert from "node:assert/strict";
import { it } from "node:test";
import { createSpeechProxy } from "../src/server/speech.ts";

const request = (endpoint: string) => new Request(`http://localhost/api/speech/${endpoint}`);

it("returns the original connection error in an uncached 503 when local speech is offline", async () => {
	const proxy = createSpeechProxy({ fetch: async () => { throw new TypeError("ECONNREFUSED"); } });
	const response = await proxy(request("health"), "health");
	assert.equal(response.status, 503);
	assert.equal(response.headers.get("cache-control"), "no-store");
	const payload = await response.json();
	assert.equal(payload.code, "speech_unavailable");
	assert.equal(payload.error, "ECONNREFUSED");
});

it("times out even if a fetch implementation does not honor abort", async () => {
	let signal: AbortSignal | null | undefined;
	const proxy = createSpeechProxy({ timeoutMs: 5, fetch: async (_url, init) => {
		signal = init?.signal;
		return new Promise<Response>(() => {});
	} });
	const response = await proxy(request("health"), "health");
	assert.equal(response.status, 503);
	assert.equal(signal?.aborted, true);
	assert.match((await response.json()).error, /timed out after 5 ms/);
});

it("keeps response body reads within the timeout", async () => {
	const proxy = createSpeechProxy({ timeoutMs: 5, fetch: async () => new Response(new ReadableStream()) });
	const response = await proxy(request("health"), "health");
	assert.equal(response.status, 503);
	assert.match((await response.json()).error, /timed out after 5 ms/);
});

it("preserves the status and reason from an unhealthy upstream", async () => {
	const proxy = createSpeechProxy({ fetch: async () => new Response("internal traceback", { status: 500 }) });
	const response = await proxy(request("health"), "health");
	assert.equal(response.status, 500);
	assert.equal(await response.text(), "internal traceback");
});

it("preserves WAV bytes, engine/cache headers and JSON speech options", async () => {
	const wav = new Uint8Array([82, 73, 70, 70, 0, 255, 87, 65, 86, 69]);
	const payload = { text: "Hello", lang: "en", voice: "af_heart", voiceDesign: "Gentle", speed: 0.8 };
	const proxy = createSpeechProxy({ url: "http://speech.invalid:9000/", fetch: async (url, init) => {
		assert.equal(String(url), "http://speech.invalid:9000/tts");
		assert.equal(init?.method, "POST");
		assert.equal(new Headers(init?.headers).get("content-type"), "application/json");
		assert.deepEqual(JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)), payload);
		assert.equal(init?.cache, "no-store");
		return new Response(wav, { headers: { "Content-Type": "audio/wav", "X-Engine": "kokoro", "X-Cache": "hit" } });
	} });
	const response = await proxy(new Request("http://localhost/api/speech/tts", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
	}), "tts");
	assert.equal(response.headers.get("content-type"), "audio/wav");
	assert.equal(response.headers.get("x-engine"), "kokoro");
	assert.equal(response.headers.get("x-cache"), "hit");
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), wav);
});

it("forwards voices query and preserves upstream client errors", async () => {
	const proxy = createSpeechProxy({ fetch: async (url) => {
		assert.equal(String(url), "http://127.0.0.1:8765/voices?engine=kokoro");
		return Response.json({ detail: "Unknown engine" }, { status: 422 });
	} });
	const response = await proxy(request("voices?engine=kokoro"), "voices");
	assert.equal(response.status, 422);
	assert.deepEqual(await response.json(), { detail: "Unknown engine" });
});

it("forwards multipart audio and fields without changing its boundary", async () => {
	for (const endpoint of ["stt", "assess"] as const) {
		const form = new FormData();
		form.set("audio", new Blob(["recorded bytes"], { type: "audio/webm" }), "speech.webm");
		form.set("lang", "en");
		form.set("text", "Hello");
		const proxy = createSpeechProxy({ fetch: async (url, init) => {
			const forwarded = new Request(url, init);
			const parsed = await forwarded.formData();
			assert.equal(parsed.get("lang"), "en");
			assert.equal(parsed.get("text"), "Hello");
			assert.equal(await (parsed.get("audio") as File).text(), "recorded bytes");
			return Response.json({ text: "Hello" });
		} });
		const response = await proxy(new Request(`http://localhost/api/speech/${endpoint}`, { method: "POST", body: form }), endpoint);
		assert.equal(response.status, 200);
	}
});

// Explicit opt-in keeps the ordinary suite offline and avoids starting Chrome in parallel.
it("reports a speech failure and preserves the playback and recording lifecycle", {
	skip: process.env.LH_SPEECH_BROWSER_TEST !== "1",
	timeout: 60_000,
}, async () => {
	const [{ build }, { default: puppeteer }, { default: postcss }, { default: tailwind }, fs, path, os] = await Promise.all([
		import("esbuild"), import("puppeteer-core"), import("postcss"), import("@tailwindcss/postcss"),
		import("node:fs/promises"), import("node:path"), import("node:os"),
	]);
	os.setPriority(process.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
	const fixture = `
		import React from 'react';
		import { createRoot } from 'react-dom/client';
		import { useSpeech } from './components/speech/use-speech';
		import { RecordButton } from './components/speech/record-button';
		import { PitchChart } from './components/speech/pitch-chart';
		import { LanguagePicker } from './components/language/language-picker';
		function LanguageProbe() {
			const [open, setOpen] = React.useState(false);
			return <LanguagePicker value={{ target: 'en', native: 'zh-CN' }} onChange={() => {}} open={open} onOpenChange={setOpen}/>;
		}
		function Probe() { window.speechHook = useSpeech(); return null; }
		window.speechRoot = createRoot(document.getElementById('root'));
		window.speechRoot.render(<React.StrictMode><main className="mx-auto max-w-xl space-y-6 p-4">
			<h1 className="text-lg font-medium">Speech components</h1>
			<RecordButton onRecorded={blob => { window.recordedBlob = blob; }}/>
			<PitchChart learner={[[0,120],[0.5,160],[1,0],[1.2,180],[2,140]]} reference={[[0,130],[0.7,170],[1.4,null],[2,160],[3,150]]}/>
			<PitchChart learner={[]} reference={[]}/><LanguageProbe/><Probe/>
		</main></React.StrictMode>);
	`;
	const bundle = await build({ stdin: { contents: fixture, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, platform: "browser", format: "iife", define: { "process.env.NODE_ENV": '"development"' } });
	const css = await postcss([tailwind({ base: process.cwd() })]).process(await fs.readFile("app/globals.css", "utf8"), { from: path.resolve("app/globals.css") });
	const browser = await puppeteer.launch({ executablePath: process.env.LH_SPEECH_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		await page.setViewport({ width: 1100, height: 700 });
		const pageErrors: string[] = [];
		page.on("pageerror", (error) => pageErrors.push(String(error)));
		await page.setContent('<!doctype html><html class="dark"><head></head><body><div id="root"></div></body></html>');
		await page.addStyleTag({ content: css.css });
		await page.evaluate(`(() => {
			const stats = window.mediaStats = { stopped: 0, audio: [], utterances: [], synthCancelled: 0, permission: 'allow', fetchMode: 'offline' };
			window.fetch = async (_url, init) => { stats.lastPayload = JSON.parse(init.body); return stats.fetchMode === 'offline' ? Response.json({ detail: 'Kokoro: invalid voice' }, { status: 503 }) : new Response(new Blob(['wav'], { type: 'audio/wav' }), { headers: { 'X-Engine': 'kokoro', 'X-Cache': 'hit' } }); };
			window.Audio = class { constructor(url) { this.url = url; stats.audio.push(this); } play() { return Promise.resolve(); } pause() { this.paused = true; } removeAttribute() { this.cleared = true; } };
			window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
			Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [{ name: 'English', voiceURI: 'English', lang: 'en' }], speak: utterance => { stats.utterances.push(utterance); }, cancel: () => { stats.synthCancelled++; } } });
			const stream = () => ({ getTracks: () => [{ stop: () => stats.stopped++ }] });
			Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
				if (stats.permission === 'deny') throw new DOMException('denied', 'NotAllowedError');
				if (stats.permission === 'defer') return new Promise(resolve => { stats.grant = () => resolve(stream()); });
				return stream();
			} } });
			window.MediaRecorder = class {
				static isTypeSupported(type) { return type.startsWith('audio/webm'); }
				constructor(_stream, options) { this.mimeType = options?.mimeType || 'audio/webm'; this.state = 'inactive'; }
				start() { this.state = 'recording'; }
				stop() { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable?.({ data: new Blob(['recorded audio'], { type: this.mimeType }) }); this.onstop?.(); }); }
			};
		})()`);
		await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
		await page.waitForFunction("window.speechHook");
		const checks = await page.evaluate(`(async () => {
			const check = (value, message) => { if (!value) throw new Error(message); };
			const until = async (condition) => { for (let i = 0; i < 200; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error('Timed out waiting for fake media state'); };
			const stats = window.mediaStats;
			const checks = [];
			const failed = await window.speechHook.speak('Hello', { lang: 'en' }).catch(error => error.message);
			await until(() => window.speechHook.error === failed);
			check(failed === 'Kokoro: invalid voice' && stats.utterances.length === 0, 'original failure without browser fallback');
			checks.push('503 reason shown without browser speech');
			stats.fetchMode = 'wav';
			const cancelled = window.speechHook.speak('Cancel me').catch(error => error.name);
			await until(() => stats.audio.length === 1); window.speechHook.stopSpeaking();
			check(await cancelled === 'AbortError' && stats.audio[0].paused, 'cancel playback');
			const local = window.speechHook.speak('Local');
			await until(() => stats.audio.length === 2); check(stats.lastPayload.lang === navigator.language, 'default locale'); stats.audio.at(-1).onended();
			const result = await local; check(result.engine === 'kokoro' && result.cache === 'hit' && result.fallback === false, 'WAV result');
			check(stats.audio.at(-1).paused && stats.audio.at(-1).cleared, 'audio cleanup'); checks.push('local WAV, default locale, playback cleanup');
			const record = window.speechHook.record(); await until(() => window.speechHook.isRecording);
			check(window.speechHook.stopRecording() === record, 'same stop promise'); check((await record).size > 0, 'Blob');
			await until(() => !window.speechHook.isRecording); check(stats.stopped > 0, 'track release'); checks.push('MediaRecorder Blob / stop / track release');
			stats.permission = 'defer'; const pending = window.speechHook.record().catch(error => error.name); await until(() => stats.grant);
			window.speechHook.cancelRecording(); check(await pending === 'AbortError', 'permission cancel');
			const stopped = stats.stopped; stats.grant(); await until(() => stats.stopped > stopped); check(!window.speechHook.isRecording, 'late release'); checks.push('cancel pending permission and release late stream');
			stats.permission = 'deny'; const denied = await window.speechHook.record().catch(error => error.message);
			check(denied.includes('Microphone access is blocked'), 'permission feedback'); checks.push('microphone denied feedback'); stats.permission = 'allow';
			return checks;
		})()`) as string[];
		const click = async (label: string) => {
			await page.waitForFunction((label) => [...document.querySelectorAll("button")].some((button) => button.getAttribute("aria-label") === label), {}, label);
			await page.evaluate((label) => [...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === label)!.click(), label);
		};
		await click("Try saying it"); await click("Finish recording");
		await page.waitForFunction("window.recordedBlob?.size > 0"); checks.push("RecordButton start and stop");
		await click("Try saying it"); await click("Cancel recording"); checks.push("RecordButton cancel");
		assert.equal(await page.evaluate(() => document.querySelectorAll('svg[role="img"]').length), 1);
		assert.equal(await page.evaluate(() => document.body.textContent?.includes("No voiced pitch was found in this recording.")), true); checks.push("pitch SVG and empty state");
		const output = os.tmpdir();
		await page.screenshot({ path: path.join(output, "speech-desktop.png"), fullPage: true });
		await page.setViewport({ width: 390, height: 760 });
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
		await page.screenshot({ path: path.join(output, "speech-mobile.png"), fullPage: true }); checks.push("390px mobile without horizontal overflow");
		await page.click('[data-testid="language-picker"]');
		await page.click('[data-testid="language-more"]');
		assert.match(await page.$eval('[role="dialog"]', (node) => node.textContent ?? ""), /Language codes: ja, zh-TW, en-US/);
		await page.type('input[aria-label="Search for a language"]', 'en-US');
		await page.waitForFunction(() => [...document.querySelectorAll('button')].some((node) => node.textContent === 'Use en-US'));
		await page.type('input[aria-label="Search for a language"]', ' extra');
		assert.equal(await page.evaluate(() => [...document.querySelectorAll('button')].some((node) => node.textContent?.startsWith('Use en-US'))), false);
		await page.keyboard.press('Escape');
		checks.push("language-code examples and custom-code parsing");
		const unmount = await page.evaluate(`(async () => {
			const pending = window.speechHook.record().catch(error => error.name);
			await new Promise(resolve => setTimeout(resolve, 10));
			const before = window.mediaStats.stopped; window.speechRoot.unmount();
			return { rejection: await pending, cleaned: window.mediaStats.stopped > before };
		})()`);
		assert.deepEqual(unmount, { rejection: "AbortError", cleaned: true }); checks.push("unmount cancels recording and releases microphone");
		assert.deepEqual(pageErrors, []);
		console.log(JSON.stringify({ browserChecks: checks.length, checks, pageErrors }));
	} finally { await browser.close(); }
});

it("defaults only Chinese STT to SenseVoice and honors an explicit engine", async () => {
	for (const [lang, engine, expected] of [["zh-CN", null, "sensevoice"], ["zh", "faster-whisper", "faster-whisper"], ["en", null, null]]) {
		const form = new FormData();
		form.set("lang", lang!);
		form.set("audio", new Blob(["audio"]), "recording.webm");
		if (engine) form.set("engine", engine);
		const proxy = createSpeechProxy({ fetch: async (url, init) => {
			const forwarded = await new Request(url, init).formData();
			assert.equal(forwarded.get("engine"), expected);
			return Response.json({ text: "hello" });
		} });
		const res = await proxy(new Request("http://localhost/api/speech/stt", { method: "POST", body: form }), "stt");
		assert.equal(res.status, 200);
	}
});
