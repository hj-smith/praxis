#!/usr/bin/env node
// Start the app on port 3107 with an isolated profile. Install playwright-core
// into a scratch prefix and pass its directory as GRAPH_BENCH_PLAYWRIGHT.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const origin = "http://127.0.0.1:3107";
const seed = 0x5eed91;
const names = ["多相催化", "界面与润湿", "高分子材料", "电化学", "传质动力学", "晶体结构", "热力学", "配位化学", "光物理"];
const longTitle = "(2R,3S)-2,3-二羟基-4-氧代丁酸 (2R,3S)-2,3-dihydroxy-4-oxobutanoic acid";

export function makeGraph(count, randomSeed = seed) {
	let state = randomSeed;
	const random = () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
	const at = Date.parse("2026-01-15T00:00:00Z");
	const createdAt = "2026-01-01T00:00:00Z";
	const nodes = [], chains = [], edges = [], logicalEdges = [], impLinks = [];
	const positions = {}, memories = {}, fileSources = {};
	const clusters = names.map((label, i) => {
		const id = `src_${i}`;
		fileSources[id] = `${label}.md`;
		return { id, label, members: [] };
	});
	const block = Math.ceil(count / clusters.length);
	const side = Math.ceil(Math.sqrt(block));
	const nodeId = (i) => `point-${i}`;
	for (let i = 0; i < count; i++) {
		const id = nodeId(i), c = Math.floor(i / block), j = i % block;
		const cluster = clusters[c];
		cluster.members.push(id);
		const name = i === 2 ? longTitle : i % 11 === 0 ? `${cluster.label} · ${longTitle} ${i}`
			: `${cluster.label} · ${["活化能", "分子构象", "reaction rate", "自由能", "phase equilibrium"][i % 5]} ${i}`;
		nodes.push({ id, name, createdAt, sourceIds: [cluster.id] });
		positions[id] = { x: (c % 3) * (side + 4) * 24 + ((j % side) + random() * 0.5) * 24,
			y: Math.floor(c / 3) * (side + 4) * 24 + (Math.floor(j / side) + random() * 0.5) * 24 };
		const recall = c % 3 === 1 ? 0.25 + 0.54 * random() : 0.75 + 0.25 * random();
		if (i % 7 < 5) memories[id] = { reps: 4, state: i % 13 === 0 ? "relearning" : "review",
			retrievability: recall, stability: i % 11 === 0 ? 40 : 12, due: recall < 0.65 ? "2026-01-14" : "2026-01-21",
			band: recall < 0.65 ? "due" : "stable" };
	}
	function edge(premiseIndexes, conclusionIndex) {
		const id = `arg_${chains.length}`, premises = premiseIndexes.map(nodeId), conclusion = nodeId(conclusionIndex);
		const sourceIds = nodes[conclusionIndex].sourceIds;
		chains.push({ id, premises, conclusion, createdAt, provenance: [{ chatId: sourceIds[0], messageId: "" }] });
		for (const from of premises) logicalEdges.push({ from, to: conclusion });
		if (premises.length === 1) edges.push({ from: premises[0], to: conclusion });
		else {
			impLinks.push({ id, premises, conclusion });
			nodes.push({ id, name: "", createdAt, sourceIds });
			const points = [...premises, conclusion].map((member) => positions[member]);
			positions[id] = { x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
				y: points.reduce((sum, p) => sum + p.y, 0) / points.length };
			for (const from of premises) edges.push({ from, to: id });
			edges.push({ from: id, to: conclusion });
		}
	}
	// Long chain, then a cycle, a superhub and an untouched tail of isolates.
	const end = Math.floor(count * 0.72);
	for (let i = 1; i < end; i++) edge([i - 1], i);
	for (let i = end; i < end + 9; i++) edge([i], i + 1);
	edge([end + 9], end);
	for (let i = end + 11; i < Math.floor(count * 0.94); i++) edge([end + 10], i);
	for (let i = 5; i < end; i += 53) edge([i - 3, i - 2], i);
	return { nodes, chains, edges, logicalEdges, impLinks, positions, clusters, fileSources, memories,
		at, sessions: {}, terrainSessions: {}, hasHistory: false };
}

const p95 = (data) => [...data].sort((a, b) => a - b)[Math.ceil(data.length * 0.95) - 1];

async function newGraph(browser, payload, backend, mobile = false, instrument = false) {
	const context = await browser.newContext(mobile ? {
		viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: "zh-CN",
	} : { viewport: { width: 1440, height: 900 }, locale: "zh-CN" });
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.route("**/api/graph?view=overview", (route) => route.fulfill({ contentType: "application/json", body: payload }));
	await page.route("**/api/graph/nodes/*/detail", (route) => {
		const id = route.request().url().split("/").at(-2);
		return route.fulfill({ json: { node: { id, name: longTitle, statement: longTitle, aliases: [], provenance: [] }, reviewEvents: [] } });
	});
	await page.addInitScript(({ disableGpu, instrument }) => {
		const prototype = HTMLCanvasElement.prototype;
		const getContext = prototype.getContext;
		prototype.getContext = function (type, ...args) {
			if (disableGpu && type === "webgl2" && this.dataset.testid === "graph-gpu") return null;
			return getContext.call(this, type, ...args);
		};
		if (!instrument) return;
		const gl = WebGL2RenderingContext.prototype;
		const lookup = gl.getUniformLocation, scalar = gl.uniform1f, draw = gl.drawArraysInstanced;
		const names = new WeakMap();
		window.graphGpu = { edges: 0, nodes: 0, routeAlpha: 1 };
		gl.getUniformLocation = function (program, name) {
			const location = lookup.call(this, program, name);
			if (location) names.set(location, name);
			return location;
		};
		gl.uniform1f = function (location, value) {
			if (this.canvas.dataset.testid === "graph-gpu" && names.get(location) === "u_dim") window.graphGpu.routeAlpha = value;
			return scalar.call(this, location, value);
		};
		gl.drawArraysInstanced = function (mode, first, vertices, count) {
			if (this.canvas.dataset.testid === "graph-gpu") window.graphGpu[vertices === 9 ? "edges" : "nodes"] = count;
			return draw.call(this, mode, first, vertices, count);
		};
		const ctx = CanvasRenderingContext2D.prototype;
		const fillText = ctx.fillText, clearRect = ctx.clearRect;
		window.graphLabels = [];
		ctx.clearRect = function (...args) {
			if (this.canvas.dataset.testid === "graph-stage") window.graphLabels = [];
			return clearRect.apply(this, args);
		};
		ctx.fillText = function (text, x, y, ...args) {
			if (this.canvas.dataset.testid === "graph-stage" && this.textBaseline === "top") {
				const metrics = this.measureText(text);
				window.graphLabels.push({ text, x, y, width: metrics.width,
					height: metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent, alpha: this.globalAlpha });
			}
			return fillText.call(this, text, x, y, ...args);
		};
	}, { disableGpu: backend === "canvas2d", instrument });
	const start = performance.now();
	await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 120_000 });
	const region = page.getByTestId("graph-region").first();
	await region.click({ timeout: 120_000 });
	const clickable = performance.now() - start;
	await page.waitForFunction((expected) => document.querySelector('[data-testid="graph-stage"]')?.dataset.renderer === expected, backend);
	await page.waitForFunction(() => document.querySelector('[data-testid="graph-region-overview"]')?.parentElement.inert);
	assert.deepEqual(errors, []);
	return { page, context, errors, clickable };
}

async function motion(page, seconds) {
	const samples = await page.evaluate(async (duration) => {
		const canvas = document.querySelector('[data-testid="graph-stage"]');
		const box = canvas.getBoundingClientRect();
		const x = box.x + box.width * 0.52, y = box.y + box.height * 0.49;
		const events = (type, offset) => new MouseEvent(type, {
			clientX: x + offset, clientY: y, view: window, bubbles: true, button: 0, buttons: type === "mouseup" ? 0 : 1,
		});
		performance.clearMeasures("terrain:frame");
		const start = performance.now();
		canvas.dispatchEvent(events("mousedown", 0));
		let lastZoom = -Infinity, zoomDirection = -1;
		await new Promise((resolve) => {
			function frame(now) {
				const elapsed = now - start;
				window.dispatchEvent(events("mousemove", 88 * Math.sin(elapsed / 630)));
				if (now - lastZoom >= 350) {
					canvas.dispatchEvent(new WheelEvent("wheel", { clientX: x, clientY: y, deltaY: 140 * zoomDirection, bubbles: true, cancelable: true }));
					lastZoom = now;
					zoomDirection *= -1;
				}
				if (elapsed < duration) requestAnimationFrame(frame);
				else resolve();
			}
			requestAnimationFrame(frame);
		});
		window.dispatchEvent(events("mouseup", 0));
		return performance.getEntriesByName("terrain:frame").map((frame) => frame.startTime).filter((t) => t >= start);
	}, seconds * 1000);
	const intervals = samples.slice(1).map((time, i) => time - samples[i]).filter((time) => time > 0);
	assert.ok(intervals.length, "No graph frames captured");
	return { fps: 1000 * intervals.length / intervals.reduce((a, b) => a + b, 0), intervalP95: p95(intervals) };
}

async function capture(browser, output, data) {
	await mkdir(output, { recursive: true });
	const payload = JSON.stringify(data);
	const desktop = await newGraph(browser, payload, "webgl2", false, true);
	const page = desktop.page;
	const renderer = await page.getByTestId("graph-gpu").evaluate((canvas) => {
		const gl = canvas.getContext("webgl2");
		const info = gl.getExtension("WEBGL_debug_renderer_info");
		return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
	});
	await page.getByTestId("graph-region-toggle").filter({ visible: true }).click();
	await page.waitForFunction(() => !document.querySelector('[data-testid="graph-region-overview"]').parentElement.inert);
	await page.screenshot({ path: join(output, "desktop-region-overview.png"), animations: "disabled" });
	await page.getByTestId("graph-region").first().click();
	await page.waitForFunction(() => document.querySelector('[data-testid="graph-region-overview"]').parentElement.inert);
	const stage = page.getByTestId("graph-stage");
	const box = await stage.boundingBox();
	// Wheel at the cluster center until the field is rendered at 4× the
	// region focus scale. Read d3's camera to check the ratio on the real app.
	const scale = () => stage.evaluate((canvas) => canvas.__zoom.k);
	await page.waitForTimeout(350);
	const before = await scale();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(0, -Math.log(4) / 0.002);
	await page.waitForTimeout(850);
	const zoomRatio = (await scale()) / before;
	assert.ok(Math.abs(zoomRatio - 4) <= 0.08, `Expected 4× terrain, got ${zoomRatio}`);
	await page.getByTestId("terrain-filter-toggle").click();
	await page.getByTestId("terrain-memory-weakness").check();
	await page.waitForTimeout(950);
	await page.screenshot({ path: join(output, "desktop-memory-weakness-terrain.png"), animations: "disabled" });
	await page.getByTestId("terrain-filter-toggle").click();
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
	await page.mouse.wheel(0, Math.log(2) / 0.002);
	await page.waitForTimeout(650);
	const labels = await page.evaluate(() => window.graphLabels);
	assert.ok(labels.length > 0, "No ordinary labels painted");
	let overlaps = 0;
	for (const [i, a] of labels.entries()) for (const b of labels.slice(i + 1)) {
		if (Math.abs(a.x - b.x) < (a.width + b.width) / 2 && a.y < b.y + b.height && b.y < a.y + a.height) overlaps++;
	}
	assert.equal(overlaps, 0);
	const gpu = await page.evaluate(() => window.graphGpu);
	assert.ok(gpu.edges > 0 && gpu.nodes > 0, "GPU node and edge draws must both contain instances");
	const conclusions = new Set(data.chains.map(({ conclusion }) => conclusion));
	const candidates = data.nodes.filter((node) => conclusions.has(node.id) && node.name.length > 40 && data.positions[node.id])
		.map((node) => ({ ...data.positions[node.id], name: node.name }));
	const target = await stage.evaluate((canvas, candidates) => {
		const { x, y, k } = canvas.__zoom, rect = canvas.getBoundingClientRect();
		return candidates.map((node) => ({ name: node.name, x: node.x * k + x, y: node.y * k + y }))
			.filter((point) => point.x > rect.width * 0.32 && point.x < rect.width * 0.76 && point.y > rect.height * 0.29 && point.y < rect.height * 0.67)
			.sort((a, b) => Math.hypot(a.x - rect.width / 2, a.y - rect.height / 2) - Math.hypot(b.x - rect.width / 2, b.y - rect.height / 2))
			.map((point) => ({ name: point.name, x: point.x + rect.x, y: point.y + rect.y }))[0];
	}, candidates);
	assert.ok(target, "No long conclusion title in the zoomed region");
	await page.mouse.click(target.x, target.y);
	const title = page.getByRole("heading", { name: target.name, exact: true });
	await title.waitFor({ timeout: 5000 });
	const selectedTitle = (await title.getAttribute("title")) === target.name;
	assert.ok(selectedTitle, "Selected heading must retain the full title");
	const label = await page.evaluate(() => {
		const labels = window.graphLabels;
		const x = labels.at(-1)?.x;
		return labels.filter((line) => line.x === x).map((line) => line.text).join("");
	});
	assert.ok(label.replace(/\s/g, "").includes(target.name.replace(/\s/g, "")), "Canvas must paint the full selected name");
	await page.screenshot({ path: join(output, "desktop-webgl-zoomed.png"), animations: "disabled" });
	const plan = page.getByRole("button", { name: /Plan a route here|规划到这的路线/i });
	await plan.click();
	await page.getByTestId("graph-route-bar").waitFor();
	await page.waitForFunction(() => window.graphGpu.routeAlpha === 0.15);
	await page.screenshot({ path: join(output, "desktop-webgl-route.png"), animations: "disabled" });
	await page.evaluate(() => {
		const gl = document.querySelector('[data-testid="graph-gpu"]').getContext("webgl2");
		window.graphContextLoss = gl.getExtension("WEBGL_lose_context");
		window.graphContextLoss.loseContext();
	});
	await page.waitForFunction(() => document.querySelector('[data-testid="graph-stage"]').dataset.renderer === "canvas2d");
	await page.evaluate(() => window.graphContextLoss.restoreContext());
	await page.waitForFunction(() => document.querySelector('[data-testid="graph-stage"]').dataset.renderer === "webgl2");
	assert.deepEqual(desktop.errors, []);
	await desktop.context.close();

	const mobile = await newGraph(browser, payload, "webgl2", true);
	await mobile.page.getByTestId("graph-region-toggle").filter({ visible: true }).tap();
	await mobile.page.waitForFunction(() => !document.querySelector('[data-testid="graph-region-overview"]').parentElement.inert);
	await mobile.page.screenshot({ path: join(output, "iphone13-graph-overview.png"), scale: "css", animations: "disabled" });
	await mobile.page.getByTestId("graph-region").first().tap();
	await mobile.page.waitForFunction(() => document.querySelector('[data-testid="graph-region-overview"]').parentElement.inert);
	await mobile.page.waitForTimeout(550);
	await mobile.page.screenshot({ path: join(output, "iphone13-graph-zoomed.png"), scale: "css", animations: "disabled" });
	assert.deepEqual(mobile.errors, []);
	await mobile.context.close();
	return { renderer, labels: labels.length, overlaps, zoomRatio, selectedTitle, routeDimmed: true, contextLossFallback: true, contextRestored: true };
}

async function main() {
	const require = createRequire(import.meta.url);
	const { chromium } = require(process.env.GRAPH_BENCH_PLAYWRIGHT ?? "playwright-core");
	const browser = await chromium.launch({ channel: "chrome", args: ["--disable-background-timer-throttling"] });
	const results = [];
	try {
		// Warm the isolated Next compilation before timing a browser navigation.
		const welcome = await fetch(origin, { signal: AbortSignal.timeout(120_000) });
		assert.ok(welcome.ok, `Graph app returned ${welcome.status}`);
		await welcome.arrayBuffer();
		if (process.env.GRAPH_BENCH_SCREENSHOTS) {
			const fixture = process.env.GRAPH_BENCH_OVERVIEW;
			const data = fixture ? JSON.parse(await readFile(fixture, "utf8")) : makeGraph(525);
			const visual = await capture(browser, process.env.GRAPH_BENCH_SCREENSHOTS, data);
			console.log(JSON.stringify({ visual, points: data.nodes.length - data.impLinks.length, fixture: fixture ? "supplied" : "synthetic" }));
		}
		if (process.env.GRAPH_BENCH_CAPTURE_ONLY === "1") return;
		const repeats = Number(process.env.GRAPH_BENCH_REPEATS ?? 5);
		const sizes = (process.env.GRAPH_BENCH_SIZES ?? "5000,20000,50000").split(",").map(Number);
		for (const size of sizes) {
			const data = makeGraph(size);
			const payload = JSON.stringify(data);
			for (const backend of ["canvas2d", "webgl2"]) {
				const runs = [];
				for (let run = 0; run < repeats; run++) {
					const { page, context, clickable, errors } = await newGraph(browser, payload, backend);
					await page.waitForTimeout(600);
					runs.push({ clickable, ...await motion(page, 10) });
					assert.deepEqual(errors, []);
					await context.close();
				}
				const fps = runs.reduce((sum, run) => sum + run.fps, 0) / repeats;
				const result = { size, edges: data.edges.length, backend, openP95: p95(runs.map((run) => run.clickable)),
					fps, worstRunIntervalP95: Math.max(...runs.map((run) => run.intervalP95)), runs };
				results.push(result);
				console.log(JSON.stringify(result));
				if (process.env.GRAPH_BENCH_RESULTS) await writeFile(process.env.GRAPH_BENCH_RESULTS, JSON.stringify(results, null, 2));
			}
		}
	} finally {
		await browser.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
