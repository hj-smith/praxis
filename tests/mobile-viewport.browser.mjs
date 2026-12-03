// Start Next on localhost with LH_DATA_DIR set to .fixture-zx-g75/data.
// node tests/mobile-viewport.browser.mjs --seed
// NODE_PATH=<playwright install node_modules> node tests/mobile-viewport.browser.mjs <screenshot directory>
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const fixture = resolve(import.meta.dirname, "../.fixture-zx-g75");
const titles = { short: "短会话", long: "长历史", practice: "练习题待答" };
const latest = "最后一条消息";
if (process.argv[2] === "--seed") {
	const data = join(fixture, "data");
	mkdirSync(join(data, "chats"), { recursive: true });
	const write = (name, value) => writeFileSync(join(data, name), JSON.stringify(value));
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const assistant = (id, content, stopReason = "stop") => ({ id, role: "assistant", content, api: "faux", provider: "test", model: "test-model", usage, stopReason, timestamp: 1 });
	const text = (value) => ({ type: "text", text: value });
	const statement = "为什么材料的热膨胀率会影响测量结果？\n\n" + "结合温度变化、样品长度与测量误差，说明你的判断。\n\n".repeat(12);
	for (const [name, title] of Object.entries(titles)) {
		const earlier = Array.from({ length: name === "long" ? 24 : name === "practice" ? 10 : 1 }, (_, index) => (
			index % 2 === 0
				? { id: `u${index}`, role: "user", content: `第 ${index + 1} 条。怎样区分测量误差和材料的实际变化？`, timestamp: index }
				: assistant(`a${index}`, [text(`第 ${index + 1} 条。先记录测量温度，再比较同一试样重复测量的结果。`)])
		));
		const waiting = name === "practice" ? [
			assistant("problem", [text(latest), { type: "toolCall", id: "sample-problem", name: "problem", arguments: { statement, mode: "recall", modelSolution: "样本答案" } }], "toolUse"),
			{ id: "tool-result", role: "toolResult", toolCallId: "sample-problem", toolName: "problem", content: [text("Problem posed")], details: null, isError: false, timestamp: 2 },
		] : [assistant("latest", [text(`${latest}：记录室温和试样长度。`)])];
		const now = new Date().toISOString();
		write(`chats/zx_g75_${name}.json`, { id: `zx_g75_${name}`, title, ...(name === "practice" ? { kind: "practice" } : {}), createdAt: now, updatedAt: now, messages: [...earlier, ...waiting] });
	}
	write("settings.json", { models: { strong: { model: "openai:gpt-5.4" } }, appearance: { proseFontSize: 13 } });
	writeFileSync(join(fixture, "auth.json"), "{}\n");
	process.exit(0);
}

const { devices, webkit } = createRequire(import.meta.url)("playwright");
const base = "http://127.0.0.1:35675";
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const browser = await webkit.launch();

function geometry() {
	const dock = document.querySelector(".lh-session-dock");
	const scroll = document.querySelector(".lh-session-scroll");
	const root = document.documentElement;
	const send = dock.querySelector('button[type="submit"], [data-testid="practice-send"]');
	const message = scroll.querySelector("[data-session-find-root]").lastElementChild;
	const active = document.activeElement;
	const box = element => {
		const rect = element?.getBoundingClientRect();
		return rect && { top: rect.top, bottom: rect.bottom, height: rect.height };
	};
	return {
		dock: box(dock), scroll: box(scroll), send: box(send), message: box(message), active: box(active),
		footer: box(dock.querySelector(".lh-session-dock-block")),
		spacer: box(document.querySelector('[data-testid="dock-spacer"]')).height,
		font: getComputedStyle(active).fontSize,
		family: getComputedStyle(scroll).fontFamily,
		bodyMinHeight: getComputedStyle(document.body).minHeight,
		outerScroll: window.scrollY, scrollTop: scroll.scrollTop,
		distance: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
		htmlScrollable: root.scrollHeight - root.clientHeight,
		cjkLoads: [...document.fonts].filter(font => /noto.*sans.*sc/i.test(font.family) && font.status === "loaded").length,
		bodyTop: document.body.getBoundingClientRect().top,
	};
}

async function setViewport(page, height, top, event = "resize", scale = 1) {
	await page.evaluate(({ height, top, event, scale }) => {
		const viewport = window.visualViewport;
		Object.defineProperties(viewport, {
			height: { configurable: true, value: height },
			offsetTop: { configurable: true, value: top },
			scale: { configurable: true, value: scale },
		});
		viewport.dispatchEvent(new Event(event));
	}, { height, top, event, scale });
	await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

const close = (actual, expected, label, tolerance = 2) => assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} vs ${expected}`);
const waitForTail = page => page.waitForFunction(() => {
	const scroll = document.querySelector(".lh-session-scroll");
	return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 2;
}, null, { timeout: 5000 });
try {
	for (const device of ["iPhone 13", "iPhone SE"]) {
		const profile = devices[device];
		const { width, height } = profile.viewport;
		const visible = Math.round(height * 0.55);
		const offset = height - visible;
		const ctx = await browser.newContext({ ...profile, locale: "zh-CN", reducedMotion: "reduce" });
		for (const [name, title] of Object.entries(titles)) {
			const page = await ctx.newPage();
			try {
				const shot = async (phase, clip) => {
					if (shots) await page.screenshot({
						path: join(shots, `${device.replaceAll(" ", "-")}_${name}_${phase}.png`),
						style: "nextjs-portal { display: none !important; }",
						...(clip ? { clip } : {}),
					});
				};
				await page.goto(`${base}/chat/zx_g75_${name}`);
				await page.locator("html[data-session-viewport]").waitFor({ state: "attached" });
				const pane = page.locator(".lh-session-scroll");
				await pane.getByText(latest, { exact: false }).first().waitFor();
				await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--lh-mobile-height").length > 0);
				await page.evaluate(() => document.fonts.ready);
				const editor = page.locator(".lh-session-dock [contenteditable=true]:visible").first();
				await editor.waitFor();
				await waitForTail(page);
				const before = await page.evaluate(geometry);
				assert.match(before.family, /PingFang SC/);
				assert.equal(before.cjkLoads, 0);
				close(before.distance, 0, "initial transcript tail");
				await shot("before");
				await editor.tap();
				await editor.fill("记录温度和试样长度");
				await setViewport(page, visible, offset);
				await page.waitForFunction(y => Math.abs(document.body.getBoundingClientRect().top - y) < 2, offset);
				await waitForTail(page);
				await page.evaluate(() => window.scrollTo(0, 999));
				const open = await page.evaluate(geometry);
				close(open.dock.bottom, height, "dock bottom");
				close(open.bodyTop, offset, "offset compensation");
				close(open.distance, 0, "tail after keyboard opening");
				assert.equal(open.outerScroll, 0);
				assert.equal(open.htmlScrollable, 0);
				assert.equal(open.bodyMinHeight, "0px");
				assert.equal(open.spacer, 0);
				assert.ok(parseFloat(open.font) >= 16, `editable font ${open.font}`);
				assert.ok(open.send.top >= offset && open.send.bottom <= height, `send visible ${JSON.stringify(open)}`);
				assert.ok(open.active.top >= offset && open.active.bottom <= height, `editor visible ${JSON.stringify(open)}`);
				assert.ok(open.message.bottom > open.scroll.top && open.message.top < open.scroll.bottom, `latest message visible ${JSON.stringify(open)}`);
				await shot("open", { x: 0, y: offset, width, height: visible });
				await setViewport(page, visible, offset - 24, "scroll");
				close((await page.evaluate(geometry)).bodyTop, offset - 24, "scroll-only offset");
				await setViewport(page, visible - 60, 0, "resize", 1.5);
				close((await page.evaluate(geometry)).bodyTop, offset - 24, "pinch keeps layout stable");
				await page.getByRole("button", { name: "收起键盘" }).tap();
				assert.equal(await editor.evaluate(el => document.activeElement === el), false);
				await setViewport(page, height, 0);
				await waitForTail(page);
				const restored = await page.evaluate(geometry);
				close(restored.dock.bottom, height, "dock restored");
				close(restored.bodyTop, 0, "viewport restored");
				close(restored.distance, 0, "tail restored");
				assert.equal(restored.spacer, 0);
				await shot("closed");
				if (name !== "short") {
					await pane.evaluate(el => { el.scrollTop = 40; });
					if (name === "practice") {
						// Wait for fold logic to run past the viewport-resize mute.
						await page.waitForTimeout(450);
						await pane.evaluate(el => { el.scrollTop = 20; });
						const folded = page.getByTestId("practice-dock-bar");
						await folded.waitFor();
						await page.waitForFunction(h => document.querySelector(".lh-session-dock").offsetHeight < h - 4, restored.dock.height);
						const bar = await page.evaluate(geometry);
						assert.equal(bar.spacer, 0);
						assert.ok(bar.dock.height < restored.dock.height);
						await folded.tap();
						await editor.waitFor();
						await page.waitForFunction(h => document.querySelector(".lh-session-dock").offsetHeight > h, bar.dock.height + 4);
					}
					const anchor = (await page.evaluate(geometry)).scrollTop;
					await setViewport(page, visible, offset);
					close((await page.evaluate(geometry)).scrollTop, anchor, "old message anchor on open");
					await setViewport(page, height, 0);
					close((await page.evaluate(geometry)).scrollTop, anchor, "old message anchor on close");
				}
				const textareaFont = await editor.evaluate(el => {
					const field = document.createElement("textarea");
					field.className = "lh-input";
					el.parentElement.append(field);
					const size = getComputedStyle(field).fontSize;
					field.remove();
					return parseFloat(size);
				});
				assert.ok(textareaFont >= 16, `textarea font ${textareaFont}`);
				console.log(`${device} / ${title}: ${width}×${height} → ${width}×${visible}, offsetTop=${offset}, outerScroll=${open.outerScroll}, spacer=${open.spacer}, editor=${open.font}, textarea=${textareaFont}px, CJK loads=${open.cjkLoads}`);
			} finally { await page.close(); }
		}
		await ctx.close();
	}
	const zoomed = await browser.newPage(devices["iPhone SE"]);
	await zoomed.goto(`${base}/chat/zx_g75_short`);
	await zoomed.locator("html[data-session-viewport]").waitFor({ state: "attached" });
	await zoomed.evaluate(() => {
		document.documentElement.style.zoom = "0.8";
		document.documentElement.style.setProperty("--lh-ui-scale", "0.8");
	});
	await zoomed.locator(".lh-session-dock [contenteditable=true]").focus();
	await setViewport(zoomed, 312, 256);
	const scaled = await zoomed.evaluate(geometry);
	close(scaled.bodyTop, 256, "scaled top");
	close(scaled.dock.bottom, 568, "scaled bottom");
	assert.ok(parseFloat(scaled.font) * 0.8 >= 16);
	await zoomed.close();
	console.log("手机界面缩放 80%: offsetTop=256，输入区底边=568，输入字号=20px（显示 16px）。");
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "zh-CN" });
	await page.goto(`${base}/chat/zx_g75_practice`);
	await page.locator("html[data-session-viewport]").waitFor({ state: "attached" });
	assert.equal(await page.locator(".lh-session-dock").evaluate(el => getComputedStyle(el).position), "absolute");
	assert.ok((await page.evaluate(geometry)).spacer > 0);
	await page.evaluate(() => document.fonts.ready);
	assert.ok((await page.evaluate(geometry)).cjkLoads > 0);
	console.log("桌面 1280×800: 原绝对定位、占位和 Noto Sans SC 均保留。");
} finally {
	await browser.close();
}
