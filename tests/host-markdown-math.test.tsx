import React from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { HostMarkdown } from "../components/host-markdown.tsx";
import { ToolContentResponse } from "../components/ai-elements/message.tsx";

// Exact learner-facing strings from the reported determinant question. Recovery
// is display-only: neither persisted source nor option/answer identities change.
const determinant = String.raw`Expand the determinant $\\det\\begin{pmatrix} 1-\\lambda & 2 \\\\ 3 & 4-\\lambda \\end{pmatrix}$ and simplify.`;
const options = [String.raw`$\lambda^2 - 5\lambda + 4$`, String.raw`$\lambda^2 + 5\lambda + 2$`,
  String.raw`$\lambda^2 - 5\lambda + 14$`, String.raw`$\lambda^2 - 5\lambda - 2$`];
function render(text: string, host = true) {
  return parseHTML(`<html><body>${renderToStaticMarkup(host ? <HostMarkdown text={text} />
    : <ToolContentResponse mode="static" controls={false} isAnimating={false} linkSafety={{ enabled: false }}>{text}</ToolContentResponse>)}</body></html>`).document;
}
const annotations = (doc: Document) => [...doc.querySelectorAll(".katex[data-tex]")].map(node => node.getAttribute("data-tex"));
function displayOnly(doc: Document) {
  assert.equal(doc.querySelector("button,details,summary,input,[role='button'],[data-plugin-renderer]"), null);
}
it("plugin Markdown matches native question presentation for the exact overescaped determinant and all four normally escaped options", () => {
  const source = [determinant, ...options].join("\n\n");
  const host = render(source), native = render(source, false);
  assert.equal(native.querySelectorAll(".katex").length, 5);
  assert.equal(host.querySelectorAll(".katex").length, 5);
  assert.equal(host.querySelector(".katex-error"), null);
  assert.deepEqual(annotations(host), annotations(native));
  assert.equal(annotations(host)[0], String.raw`\det\begin{pmatrix} 1-\lambda & 2 \\ 3 & 4-\lambda \end{pmatrix}`);
  displayOnly(host);
});
it("valid matrix rows, inline/display math and literal code retain the existing shared Markdown behavior", () => {
  const valid = String.raw`Compute the determinant $\det\begin{pmatrix} 3 & 1 \\ 2 & 4 \end{pmatrix}$.

$x^2$ and \(y^2\).

$$
\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}
$$`;
  const literal = String.raw`$\\det\\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}$`;
  const host = render(valid + "\n\n`" + literal + "`\n\n```text\n" + literal + "\n```"), native = render(valid, false);
  assert.equal(host.querySelectorAll(".katex").length, 4); assert.equal(host.querySelector(".katex-error"), null);
  assert.deepEqual(annotations(host), annotations(native));
  assert.equal(host.querySelector("[data-streamdown='inline-code']")?.textContent, literal);
  assert.ok(host.querySelector("[data-streamdown='code-block-body']")?.textContent?.includes(literal));
  displayOnly(host);
});

it("renders inline quantities as readable text and keeps exact TeX on native and host Markdown", () => {
  const quantities = [
    [String.raw`5.000\ \mathrm{g}`, "5.000 g"],
    [String.raw`8\%`, "8%"],
    [String.raw`25\ ^\circ\mathrm{C}`, "25 °C"],
    [String.raw`-0.50\,\text{kg}`, "−0.50 kg"],
    ["12.00", "12.00"],
  ];
  const source = [
    "数量 $" + quantities[0]![0] + "$。",
    "- 体积缩小 $" + quantities[1]![0] + "$；",
    "> 温度 $" + quantities[2]![0] + "$。",
    "",
    "| 项目 | 数值 |",
    "| --- | --- |",
    "| 质量变化 | $" + quantities[3]![0] + "$ |",
    "| 读数 | $" + quantities[4]![0] + "$ |",
  ].join("\n");
  for (const host of [true, false]) {
    const doc = render(source, host);
    const math = [...doc.querySelectorAll(".katex[data-prose-math]")];
    assert.deepEqual(math.map(node => [node.getAttribute("data-tex"), node.textContent]), quantities);
    assert.equal(doc.querySelector(".katex-strut, .katex-error"), null);
    assert.equal(doc.querySelectorAll("td .katex[data-prose-math]").length, 2);
  }
});

it("keeps variables, fractions, scripts, and display quantities as KaTeX", () => {
  const formulas = [String.raw`5x`, String.raw`\frac{V_2}{V_1}`, String.raw`x_i^2`, String.raw`3\ \mathrm{cm}^2`];
  const display = String.raw`5.000\ \mathrm{g}`;
  const source = formulas.map(tex => "$" + tex + "$").join("，") + "\n\n$$\n" + display + "\n$$";
  const doc = render(source);
  assert.equal(doc.querySelector(".katex[data-prose-math], .katex-error"), null);
  assert.deepEqual(annotations(doc), [...formulas, display]);
  assert.equal(doc.querySelectorAll(".katex .katex-base").length, 5);
  assert.equal(doc.querySelector(".katex-display .katex")?.getAttribute("data-tex"), display);
});

it("promotes bare chemistry/physics script formulas (including user-reported t[cat]_T^n) to KaTeX without touching code identifiers or URLs", () => {
  const source = [
    "要把 t[cat]_T^n 当作积分浓度–时间函数中的单一合并参数，且 `[cat]_T^n` 可分离。",
    "翻盘能垒 ΔG‡_翻盘 = G(TS_Y) − G(X)，观测速率常数 k_obs 与体积 V_后 有关。",
    "标识符 spot_error、node_id 与链接 https://example.com/a_1 保持原样。",
  ].join("\n\n");
  const doc = render(source);
  assert.equal(doc.querySelector(".katex-error"), null);
  const texList = annotations(doc);
  assert.ok(texList.includes(String.raw`t[\text{cat}]_T^n`), `got ${JSON.stringify(texList)}`);
  assert.ok(texList.includes(String.raw`[\text{cat}]_T^n`), `got ${JSON.stringify(texList)}`);
  assert.ok(texList.includes(String.raw`\Delta G^\ddagger_{\text{翻盘}}`), `got ${JSON.stringify(texList)}`);
  assert.ok(texList.includes(String.raw`G(\text{TS}_Y)`), `got ${JSON.stringify(texList)}`);
  assert.ok(texList.includes(String.raw`k_{\text{obs}}`), `got ${JSON.stringify(texList)}`);
  assert.ok(texList.includes(String.raw`V_{\text{后}}`), `got ${JSON.stringify(texList)}`);
  assert.ok(doc.body.textContent?.includes("spot_error"));
  assert.ok(doc.body.textContent?.includes("node_id"));
  assert.ok(!texList.some((tex) => tex?.includes("spot") || tex?.includes("node") || tex?.includes("a_1")));
});
