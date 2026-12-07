import assert from "node:assert/strict";
import { test } from "node:test";
import { indexHtmlSource } from "../src/server/library-preview.ts";
import { readSourceFigure, readSourceFigures } from "../src/server/source-figures.ts";
import { evaluatePlot, renderPlotSvg, type PlotSpec } from "../src/server/plot.ts";

test("HTML figure numbers stop at the caption's bold label, even when the prose starts with a number", async () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRtsAAAAASUVORK5CYII=";
	const html = `<h2>摘要</h2><figure><img src="data:image/png;base64,${png}">
		<figcaption><b>图 0.1</b>110 °C 能垒对照</figcaption></figure>
		<h2>溶剂层次</h2><svg viewBox="0 0 70 20"><rect width="70" height="20"/></svg><p>Fig. 2  三种表示法</p>`;
	const id = "src_html_figure_test";
	const markdown = await indexHtmlSource(id, Buffer.from(html));
	assert.match(markdown, /〔图 0\.1：110 °C 能垒对照〕/);
	assert.match(markdown, /〔Fig\. 2：三种表示法〕/);
	assert.deepEqual(readSourceFigures(id).map(({ file, ...figure }) => figure), [
		{ figureId: "fig_0_1", label: "图 0.1", caption: "110 °C 能垒对照", heading: "摘要", width: 1, height: 1 },
		{ figureId: "fig_2", label: "Fig. 2", caption: "三种表示法", heading: "溶剂层次", width: 70, height: 20 },
	]);
	assert.equal((await readSourceFigure(id, "fig_0_1"))?.bytes.toString("base64"), png);
	assert.match((await readSourceFigure(id, "fig_2"))!.bytes.toString(), /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
});

test("Eyring reference points are evaluated at exact x on a true logarithmic y scale", () => {
	const spec: PlotSpec = {
		x: { label: "活化自由能", min: 10, max: 35 },
		y: { label: "半衰期 / 天", log: true },
		series: [{
			label: "25 ℃", expr: "ln(2)*h/(kB*T)*exp(x/(R*T))/86400",
			params: { T: 298.15, R: 0.00198720425864, h: 6.62607015e-34, kB: 1.380649e-23 },
		}],
		marks: [{ x: 20, label: "20 kcal/mol · 约 51 s" }, { x: 25, label: "25 kcal/mol · 约 2.7 天" }],
	};
	const [low, high] = evaluatePlot(spec)[0]!.marks;
	assert.equal((low!.y! * 86400).toFixed(2), "51.01");
	assert.equal(high!.y!.toFixed(4), "2.7301");
	const svg = renderPlotSvg(spec, { dark: true, compact: true });
	assert.match(svg, /10[⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+<\/text>/u);
	assert.match(svg, /data-x="25" data-y="2\.7300/);
	assert.match(svg, /viewBox="0 0 420 /);
	assert.match(svg, /y="18" text-anchor="middle">20 kcal\/mol · 约 51 s/);
	assert.match(svg, /y="37" text-anchor="middle">25 kcal\/mol · 约 2\.7 天/);
});
