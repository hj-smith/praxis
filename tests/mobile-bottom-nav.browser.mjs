// Run --seed after mobile-viewport and inline-questions --seed, then start the app with the same fixture data.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

if (process.argv[2] === "--seed") {
	const graph = resolve(import.meta.dirname, "../.fixture-zx-g75/data/graph");
	mkdirSync(graph, { recursive: true });
	const createdAt = new Date(Date.now() - 86400_000).toISOString();
	const provenance = [{ chatId: "zx_g76_practice", messageId: "problem" }];
	const nodes = [
		["sample_temperature", "温度变化", "温度变化可能使固体长度发生变化。"],
		["sample_expansion", "热膨胀", "线膨胀量与温差、初始长度和线膨胀系数的乘积成正比。"],
		["sample_measurement", "测量误差", "交替测量标准样和待测样，可以区分测量误差与实际变化。"],
	].map(([id, name, statement]) => ({ id, name, statement, aliases: [], createdAt, provenance }));
	writeFileSync(join(graph, "format.json"), JSON.stringify({ version: 1 }));
	writeFileSync(join(graph, "nodes.jsonl"), nodes.map(node => JSON.stringify(node)).join("\n") + "\n");
	writeFileSync(join(graph, "chains.jsonl"), JSON.stringify({
		id: "sample_chain", premises: [nodes[0].id, nodes[1].id], conclusion: nodes[2].id, createdAt, provenance,
	}) + "\n");
	process.exit(0);
}

const { devices, webkit } = createRequire(import.meta.url)("playwright");
const base = process.env.LH_BROWSER_TEST_URL ?? "http://127.0.0.1:3104";
const shots = process.argv[2];
const browser = await webkit.launch();
const common = { locale: "zh-CN", reducedMotion: "reduce", deviceScaleFactor: 1 };
const screenshot = async (page, name) => {
	if (!shots) return;
	mkdirSync(shots, { recursive: true });
	await page.screenshot({ path: join(shots, name + ".png"), style: "nextjs-portal { display: none !important; }" });
};

try {
	const mobile = await browser.newPage({ ...devices["iPhone 13"], ...common, viewport: { width: 390, height: 844 } });
	const nav = mobile.getByTestId("mobile-bottom-nav");
	const more = nav.getByRole("button", { name: "更多" });
	const sidebar = mobile.locator("[data-sidebar-panel]");
	const assertCurrent = async (label, path) => {
		await mobile.waitForURL(new URL(path, base).href);
		const current = nav.locator('[aria-current="page"]');
		await current.filter({ hasText: new RegExp(`^${label}$`) }).waitFor();
		assert.equal(await current.count(), 1);
	};
	const assertAboveNav = async (locator) => {
		const content = await locator.boundingBox();
		const bar = await nav.boundingBox();
		assert.ok(content && bar && content.y + content.height <= bar.y + 1, JSON.stringify({ content, bar }));
	};
	await mobile.goto(base + "/today");
	await mobile.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
	await assertCurrent("今天", "/today");
	for (const item of await nav.locator("a, button").all()) {
		const box = await item.boundingBox();
		assert.ok(box && box.width >= 44 && box.height >= 44, JSON.stringify(box));
	}
	assert.equal(await nav.locator("a, button").count(), 4);
	await assertAboveNav(mobile.locator(".lh-app-content > .h-dvh"));
	await mobile.getByText("正在读取…", { exact: true }).first().waitFor({ state: "hidden" });
	await screenshot(mobile, "iphone13-today-nav");

	await nav.getByRole("link", { name: "图谱" }).tap();
	await assertCurrent("图谱", "/graph");
	const next = mobile.getByTestId("graph-next-step").getByRole("button").first();
	await next.waitFor();
	await assertAboveNav(next);
	await assertAboveNav(mobile.locator("[data-attachment-composer]"));
	await screenshot(mobile, "iphone13-graph-nav");
	await next.tap();
	const detail = mobile.getByTestId("graph-node-detail");
	await detail.waitFor();
	await assertAboveNav(detail);

	await nav.getByRole("link", { name: "会话" }).tap();
	await assertCurrent("会话", "/");
	await more.tap();
	await sidebar.locator('[data-testid="session-search"]').waitFor();
	assert.equal(await more.getAttribute("aria-expanded"), "true");
	assert.equal(await sidebar.getAttribute("inert"), null);
	for (const name of ["reader-entry", "walk-entry", "theme-toggle", "settings-entry"]) {
		assert.equal(await sidebar.getByTestId(name).count(), 1);
	}
	await mobile.keyboard.press("Escape");
	assert.equal(await more.getAttribute("aria-expanded"), "false");
	await more.tap();
	await sidebar.getByRole("link", { name: "资料库", exact: true }).tap();
	const library = mobile.getByRole("dialog", { name: "资料库" });
	await library.waitFor();
	await library.getByRole("button", { name: "关闭资料库" }).tap();
	await assertCurrent("图谱", "/graph");
	await more.tap();
	await sidebar.getByRole("link", { name: "生词本", exact: true }).tap();
	await assertCurrent("更多", "/words");
	await nav.getByRole("link", { name: "今天" }).tap();
	await assertCurrent("今天", "/today");
	await mobile.setViewportSize({ width: 639, height: 844 });
	await nav.waitFor({ state: "visible" });
	await mobile.setViewportSize({ width: 640, height: 844 });
	await nav.waitFor({ state: "hidden" });
	await mobile.close();

	const desktop = await browser.newPage({ ...common, viewport: { width: 1440, height: 900 } });
	await desktop.goto(base + "/");
	await desktop.locator("[data-sidebar-panel]:not([inert])").waitFor();
	await desktop.locator("[data-testid=graph-next-step]").waitFor();
	assert.equal(await desktop.getByTestId("mobile-bottom-nav").isVisible(), false);
	const frame = await desktop.locator(".lh-app-content").boundingBox();
	assert.ok(frame && frame.x === 288 && frame.height === 900, JSON.stringify(frame));
	await screenshot(desktop, "desktop-unchanged");
	console.log("WebKit：手机四入口、当前分区、44×44 触区、抽屉、图谱下一步和节点详情、639/640px 断点及桌面侧栏均通过。");
} finally {
	await browser.close();
}
