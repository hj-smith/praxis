import { createRequire } from "node:module";
import path from "node:path";
import { withBrowserPage } from "../agent/subagents/headless.ts";

const require = createRequire(import.meta.url);
type Diagram = { uri: string; width: number; height: number };
const renders = new Map<string, Promise<Diagram>>();

export function renderMobileDiagram(source: string, dark: boolean) {
	const key = `${dark}:${source}`;
	const cached = renders.get(key);
	if (cached) return cached;
	const render = withBrowserPage(async (page) => {
		const mermaidScript = path.join(path.dirname(require.resolve("mermaid/package.json")), "dist", "mermaid.min.js");
		await page.setViewport({ width: 1160, height: 850, deviceScaleFactor: 2 });
		await page.setContent("<!doctype html><meta charset=utf-8><meta http-equiv=Content-Security-Policy content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:\"><main></main>");
		await page.addScriptTag({ path: mermaidScript });
		const dimensions = await page.evaluate(async (chart, night) => {
			const api = (globalThis as unknown as { mermaid: typeof import("mermaid").default }).mermaid;
			api.initialize({ startOnLoad: false, securityLevel: "strict", theme: night ? "dark" : "default",
				fontFamily: "sans-serif", flowchart: { htmlLabels: false } });
			const { svg } = await api.render("praxis-diagram", chart);
			const main = document.querySelector("main")!;
			main.innerHTML = svg;
			const diagram = main.querySelector("svg")!;
			diagram.style.width = "100%";
			diagram.style.height = "auto";
			const box = diagram.getBoundingClientRect();
			return { width: box.width, height: box.height };
		}, source, dark);
		const element = await page.$("main > svg");
		if (!element) throw new Error("Mermaid returned no diagram");
		const png = await element.screenshot({ encoding: "base64", omitBackground: true });
		return { uri: `data:image/png;base64,${png}`, ...dimensions };
	}).catch((error) => { renders.delete(key); throw error; });
	if (renders.size >= 32) renders.delete(renders.keys().next().value!);
	renders.set(key, render);
	return render;
}
