import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { defaultLearnerProfile } from "../src/core/learner-profile.ts";

it("saves profile limits, scrolls Settings on mobile, and creates and previews voices", {
	skip: process.env.LH_SPEECH_BROWSER_TEST !== "1",
	timeout: 60_000,
}, async () => {
	const [{ build }, { default: puppeteer }, { default: postcss }, { default: tailwind }] = await Promise.all([
		import("esbuild"), import("puppeteer-core"), import("postcss"), import("@tailwindcss/postcss"),
	]);
	const bundle = await build({
		stdin: { contents: `
			import React, { useEffect } from 'react';
			import { createRoot } from 'react-dom/client';
			import { InteractionLayersProvider } from './components/interaction-layers';
			import { SettingsDialogProvider, useSettingsDialog } from './components/settings/settings-dialog';
			import { I18nProvider } from './lib/i18n';
			function OpenProfile() {
				const { open } = useSettingsDialog();
				useEffect(() => { open('profile'); }, [open]);
				return null;
			}
			createRoot(document.querySelector('#root')).render(<I18nProvider initialLocale="zh-CN">
				<InteractionLayersProvider><SettingsDialogProvider><OpenProfile /></SettingsDialogProvider></InteractionLayersProvider>
			</I18nProvider>);
		`, resolveDir: process.cwd(), loader: "tsx" },
		bundle: true, write: false, platform: "browser", format: "iife", define: { "process.env.NODE_ENV": '"development"' },
	});
	const cssPath = path.resolve("app/globals.css");
	const css = await postcss([tailwind({ base: process.cwd() })]).process(await fs.readFile(cssPath, "utf8"), { from: cssPath });
	const browser = await puppeteer.launch({ executablePath: process.env.LH_SPEECH_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
	const pageErrors: string[] = [];
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		page.on("pageerror", error => pageErrors.push(String(error)));
		await page.setViewport({ width: 390, height: 640 });
		await page.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
		await page.addStyleTag({ content: css.css });
		await page.evaluate(`(() => {
			window.process = { env: { NODE_ENV: 'development' } };
			let profile = ${JSON.stringify(defaultLearnerProfile())};
			const stats = window.stats = { patches: [], designs: [], clones: [], tts: [], loads: 0, loaded: false };
			const voices = [{ id: 'legacy', engine: 'voxcpm2', lang: ['zh'], custom: true, name: '旧声音', kind: 'clone', description: '旧录音' }];
			window.fetch = async (url, init) => {
				if (url === '/api/settings') return Response.json({ settings: { version: 1 } });
				if (url === '/api/review') return Response.json({ events: [] });
				if (url === '/api/profile') {
					if (init.method === 'PATCH') {
						const patch = JSON.parse(init.body);
						stats.patches.push(patch);
						profile = { ...profile, manual: { ...profile.manual, ...patch } };
					}
					return Response.json(profile);
				}
				if (url === '/api/speech/health') return Response.json({ device: { vramFreeMb: 8192 }, status: { tts: { voxcpm2: { loaded: stats.loaded } } } });
				if (url === '/api/speech/voices') return Response.json(voices);
				if (url === '/api/speech/engines/load') {
					if (++stats.loads === 1) return new Promise(resolve => {
						stats.finishLoad = () => resolve(Response.json({ detail: 'VRAM: allocator failed at 4096 MB' }, { status: 503 }));
					});
					stats.loaded = true;
					return Response.json({});
				}
				if (url === '/api/speech/engines/unload') throw new Error('unload connection reset');
				if (url === '/api/speech/voices/design') {
					const design = JSON.parse(init.body);
					stats.designs.push(design);
					voices.push({ ...voices[0], id: 'designed-' + stats.designs.length, name: design.name, kind: 'design', description: design.design });
					return Response.json({});
				}
				if (url === '/api/speech/voices/clone') {
					stats.clones.push({ name: init.body.get('name'), audio: await init.body.get('audio').text(), transcript: init.body.get('transcript'), keys: [...init.body.keys()] });
					return Response.json({});
				}
				if (url === '/api/speech/tts') {
					stats.tts.push(JSON.parse(init.body));
					return Response.json({ error: 'fetch failed: connect ECONNREFUSED 127.0.0.1:8765' }, { status: 503 });
				}
				return Response.json({});
			};
			Object.defineProperty(navigator, 'mediaDevices', { value: {
				getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
			} });
			window.MediaRecorder = class {
				mimeType = 'audio/webm';
				state = 'inactive';
				start() { this.state = 'recording'; }
				stop() {
					this.state = 'inactive';
					this.ondataavailable({ data: new Blob(['reference audio'], { type: this.mimeType }) });
					this.onstop();
				}
			};
			window.Audio = class {
				play() {
					this.error = { message: 'Unsupported recording codec' };
					this.onerror();
					return Promise.resolve();
				}
			};
			const setTimeout = window.setTimeout.bind(window);
			window.setTimeout = (fn, delay, ...args) => {
				if (delay === 30_000) { stats.finishRecording = fn; return 0; }
				return setTimeout(fn, delay, ...args);
			};
		})()`);
		await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
		const testId = (id: string) => `[data-testid="${id}"]`;
		const inputValue = (selector: string) => page.$eval(selector, node => (node as HTMLInputElement).value);
		const type = async (selector: string, value: string) => {
			await page.focus(selector);
			await page.keyboard.down("Control");
			await page.keyboard.press("a");
			await page.keyboard.up("Control");
			await page.keyboard.press("Backspace");
			if (value) await page.keyboard.sendCharacter(value);
		};
		const button = async (label: string, container = "body") => {
			const selector = `${container} button`;
			await page.waitForFunction((selector, label) => [...document.querySelectorAll("button")]
				.some(node => node.matches(selector) && !node.disabled && node.textContent?.trim() === label), {}, selector, label);
			await page.evaluate((selector, label) => [...document.querySelectorAll<HTMLButtonElement>(selector)]
				.find(node => node.textContent?.trim() === label)!.click(), selector, label);
		};
		const alert = (reason: string) => page.waitForFunction(reason => [...document.querySelectorAll('[role="alert"]')]
			.some(node => node.textContent?.includes(reason)), {}, reason);

		await page.waitForSelector(testId("profile-refit"));
		assert.equal(await page.evaluate(() => {
			const profile = document.querySelector('[data-testid="section-profile"]')!;
			const content = profile.closest<HTMLElement>('[data-testid="settings-content"]')!;
			content.scrollTop = content.scrollHeight;
			const last = profile.querySelector('[data-testid="profile-refit"]')!.getBoundingClientRect();
			const box = content.getBoundingClientRect();
			return !profile.querySelector("style") && content.scrollTop > 0 && last.top >= box.top && last.bottom <= box.bottom
				&& content.scrollWidth === content.clientWidth;
		}), true);
		await page.select(testId("profile-cap-mode"), "manual");
		await type(testId("profile-daily-limit"), "0");
		await type(testId("profile-retention"), "0.6");
		await page.click(testId("profile-save"));
		await page.waitForSelector(testId("profile-notice"));
		assert.equal(await inputValue(testId("profile-daily-limit")), "0");
		assert.equal(await inputValue(testId("profile-retention")), "0.7");
		await type(testId("profile-daily-limit"), "80");
		await type(testId("profile-retention"), "0.99");
		await page.click(testId("profile-save"));
		await page.waitForSelector(testId("profile-notice"));
		await type(testId("profile-daily-limit"), "");
		await page.click(testId("profile-save"));
		await page.waitForSelector(testId("profile-notice"));
		assert.equal(await inputValue(testId("profile-cap-mode")), "auto");
		assert.deepEqual(await page.evaluate("window.stats.patches.map(({ dailyNewLimit, requestRetention }) => [dailyNewLimit, requestRetention])"),
			[[0, 0.7], [80, 0.99], [null, 0.99]]);

		await page.click(testId("settings-nav-voice"));
		const library = testId("voice-library");
		await page.waitForFunction(() => document.querySelector('[data-testid="voice-library"] li')?.textContent?.includes("旧声音"));
		await button("加载", testId("voice-service"));
		assert.equal(await page.$eval(`${testId("voice-service")} button`, (node: HTMLButtonElement) => node.disabled), true);
		await page.evaluate("window.stats.finishLoad()");
		await alert("VRAM: allocator failed at 4096 MB");
		await button("加载", testId("voice-service"));
		await button("卸载", testId("voice-service"));
		await alert("unload connection reset");
		await button("试听", `${library} li`);
		await alert("fetch failed: connect ECONNREFUSED 127.0.0.1:8765");
		assert.deepEqual(await page.evaluate("window.stats.tts.map(({ voice, engine }) => [voice, engine])"), [["legacy", "voxcpm2"]]);

		await button("用文字描述", library);
		await button("保存声音", library);
		await alert("请先填写声音描述");
		const description = "自然声".repeat(167);
		await type(`${library} textarea`, description);
		await button("保存声音", library);
		await page.waitForFunction(() => document.querySelector('[data-testid="voice-library"] li:last-child')?.textContent?.includes("未命名声音"));
		assert.equal(await page.$eval(`${library} li:last-child`, node => node.textContent?.includes("自然声".repeat(167))), true);
		assert.equal(await page.$eval(`${testId("voice-default")} option[value="designed-1"]`, node => node.textContent), "未命名声音");
		await button("用文字描述", library);
		const name = "新的声音".repeat(20);
		await type(`${library} input`, name);
		await type(`${library} textarea`, description);
		await button("保存声音", library);
		assert.deepEqual(await page.evaluate("window.stats.designs"), [{ name: "", design: description }, { name, design: description }]);

		await button("用录音克隆", library);
		await button("保存声音", library);
		await alert("请先录音或上传音频");
		assert.match(await page.$eval(library, node => node.textContent ?? ""), /最长 30 秒（克隆引擎要求）/);
		assert.equal(await page.$(`${library} input[type="checkbox"]`), null);
		await button("开始录音", library);
		await page.waitForFunction("window.stats.finishRecording");
		await page.evaluate("window.stats.finishRecording()");
		await page.click(testId("voice-clone-preview"));
		await alert("Unsupported recording codec");
		await button("保存声音", library);
		await page.waitForFunction("window.stats.clones.length === 1");
		assert.deepEqual(await page.evaluate("window.stats.clones"), [
			{ name: "", audio: "reference audio", transcript: null, keys: ["name", "audio"] },
		]);
		assert.deepEqual(pageErrors, []);
	} catch (error) {
		assert.deepEqual(pageErrors, [], "browser script errors");
		throw error;
	} finally {
		await browser.close();
	}
});
