import { createMathPlugin } from "@streamdown/math";
import type { Element, Root } from "hast";
import type { Plugin, Transformer } from "unified";

const math = createMathPlugin({ singleDollarTextMath: true });
type KatexOptions = { output?: "html"; errorColor?: string };
type File = Parameters<Transformer<Root>>[1];
type RenderKatex = (this: ThisParameterType<Plugin>, options: KatexOptions) => (tree: Root, file: File) => void;
// @streamdown/math supplies a [rehype-katex, options] tuple. Keep its
// parsing, error recovery and defaults, changing only the output format.
const [renderKatex, options] = math.rehypePlugin as [RenderKatex, KatexOptions];

function hasClass(node: Element, name: string): boolean {
	const classes = node.properties.className;
	return Array.isArray(classes) && classes.includes(name);
}

function proseQuantity(tex: string): string | undefined {
	const source = tex.trim();
	const number = /^[+\-−]?(?:\d+(?:\.\d*)?|\.\d+)/u.exec(source)?.[0];
	if (!number) return;
	const value = number.replace(/^-/, "−");
	const suffix = source.slice(number.length).replace(/^(?:\s|\\[,;: ]|~)+/u, "");
	if (!suffix) return value;
	if (suffix === "\\%") return value + "%";

	// Upright unit notation makes the intent explicit. Bare letters can be
	// variables, and a degree sign is the only superscript we flatten.
	const unit = /^(?:(\^(?:\\circ|\{\\circ\})|°)(?:\s|\\[,;: ]|~)*)?(?:\\(?:mathrm|text)\{\s*(°?[\p{L}]+)\s*\})?$/u.exec(suffix);
	if (unit) return value + " " + (unit[1] ? "°" : "") + (unit[2] ?? "");
}

const htmlWithSource: Plugin<[], Root> = function () {
	const render = renderKatex.call(this, { ...options, output: "html" });
	return (tree, file) => {
		const sources: { parent: Root | Element; index: number; tex: string }[] = [];
		const collect = (parent: Root | Element) => {
			parent.children.forEach((node, index) => {
				if (node.type !== "element") return;
				// Display math is <pre><code class=language-math>; rehype-katex
				// swaps the whole <pre>. Inline math replaces just its own node.
				const token = node.tagName === "pre"
					? node.children.find((child): child is Element => child.type === "element" && child.tagName === "code" && hasClass(child, "language-math"))
					: node;
				if (token && (hasClass(token, "language-math") || hasClass(token, "math-inline") || hasClass(token, "math-display"))) {
					const tex = token.children.map((child) => child.type === "text" ? child.value : "").join("");
					sources.push({ parent, index, tex });
				} else collect(node);
			});
		};
		collect(tree);
		// rehype-katex replaces each token with a single span in place. Reuse
		// that span rather than keeping a second tree just to recover the TeX.
		render(tree, file);
		for (const { parent, index, tex } of sources) {
			const result = parent.children[index];
			if (result?.type !== "element") continue;
			const display = hasClass(result, "katex-display");
			const formula = display
				? result.children.find((child): child is Element => child.type === "element" && hasClass(child, "katex"))
				: result;
			if (!formula || !hasClass(formula, "katex")) continue;
			formula.properties.dataTex = tex;
			const prose = display ? undefined : proseQuantity(tex);
			if (prose === undefined) continue;
			formula.properties.dataProseMath = "";
			formula.children = [{
				type: "element", tagName: "span", properties: { className: ["katex-html"] },
				children: [{ type: "text", value: prose }],
			}];
		}
	};
};

export const transcriptMath = { ...math, rehypePlugin: htmlWithSource };
