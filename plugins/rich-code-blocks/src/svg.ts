import type { Language } from "./contract.ts";
import { prepareInk } from "./appearance.ts";
import { cleanSvgMarkup, prefixSvgIds } from "./svg-markup.ts";

const NS = "http://www.w3.org/2000/svg";
let serial = 0;

export function sanitizeSvg(source: string, label: string, language?: Language): SVGSVGElement {
  const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
  const root = parsed.documentElement;
  const problem = parsed.querySelector("parsererror");
  if (problem) throw new Error(problem.textContent?.trim());
  if (root.localName !== "svg" || root.namespaceURI !== NS) throw new Error("The renderer did not produce an SVG document.");

  cleanSvgMarkup(root);
  prefixSvgIds(root, `rich-code-blocks-${++serial}-`);
  const svg = document.importNode(root, true) as unknown as SVGSVGElement;
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  if (language && !svg.hasAttribute("viewBox")) {
    const width = parseFloat(svg.getAttribute("width") ?? "");
    const height = parseFloat(svg.getAttribute("height") ?? "");
    if (width > 0 && height > 0) svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  if (language === "tikz") {
    // Match TeX's 10-unit normal font to the host's 1.21em math labels.
    const width = svg.viewBox.baseVal.width;
    if (width) svg.setAttribute("width", `${width * (1.21 / 10)}em`);
    for (const element of svg.querySelectorAll("[font-family]")) {
      const family = element.getAttribute("font-family")!;
      if (/^(?:cm[a-z\d]+|msam\d+|msbm\d+|eu[a-z\d]+|line\d+|lcircle\d+)$/i.test(family)) {
        element.setAttribute("font-family", `rich-code-blocks-font-${family}`);
      }
    }
  }
  if (language) {
    // Renderer sizing uses the viewBox's aspect ratio at the chosen display width.
    if (svg.hasAttribute("viewBox")) svg.removeAttribute("height");
    prepareInk(svg, language);
  }
  return svg;
}
