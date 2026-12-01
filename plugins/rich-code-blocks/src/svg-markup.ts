const SVG_NS = "http://www.w3.org/2000/svg";
const nameOf = (name: string) => name.slice(name.lastIndexOf(":") + 1).toLowerCase();
const eventAttribute = (name: string) => nameOf(name).startsWith("on");
const scriptUrl = (value: string) => /(?:^|[\s('";])javascript:/i.test(value.replace(/[\u0000-\u001f\u007f]/g, ""));

/** Edit an inert SVG tree in place, retaining drawing and styling information. */
export function cleanSvgMarkup(svg: Element): void {
  for (const element of [svg, ...svg.querySelectorAll("*")]) {
    const name = nameOf(element.localName);
    // Embedded active documents are a separate execution context inside foreignObject.
    if (["script", "iframe", "object", "embed", "base", "meta"].includes(name)) {
      element.remove();
      continue;
    }
    const animated = element.getAttribute("attributeName");
    if (animated && (eventAttribute(animated) || ["href", "src", "srcdoc"].includes(nameOf(animated)))) {
      element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      if (eventAttribute(attribute.name) || nameOf(attribute.name) === "srcdoc" || scriptUrl(attribute.value)) {
        element.removeAttribute(attribute.name);
      }
    }
  }
}

export function fitSvgWithoutWidth(svg: Element): void {
  if (!svg.hasAttribute("xmlns")) svg.setAttribute("xmlns", SVG_NS);
  const style = (svg as SVGSVGElement).style;
  if (!svg.hasAttribute("width") && !style.getPropertyValue("width") && !style.getPropertyValue("max-width")) {
    style.setProperty("max-width", "100%");
  }
}

/** Prefix IDs and their local references without changing external links. */
export function prefixSvgIds(svg: Element, prefix: string): void {
  const elements = [svg, ...svg.querySelectorAll("*")];
  const ids = new Map<string, string>();
  for (const element of elements) {
    const id = element.getAttribute("id");
    if (id) {
      const next = prefix + id;
      ids.set(id, next);
      element.setAttribute("id", next);
    }
  }
  if (!ids.size) return;
  const fragments = (value: string) => value.replace(/url\(\s*(['"]?)#([^\s'"()]+)\1\s*\)/gi, (whole, quote, id) => {
    const mapped = ids.get(id);
    return mapped ? `url(${quote}#${mapped}${quote})` : whole;
  });
  for (const element of elements) {
    for (const attribute of Array.from(element.attributes)) {
      const value = attribute.value;
      let next = fragments(value);
      if (nameOf(attribute.name) === "href" && value.startsWith("#")) {
        const mapped = ids.get(value.slice(1));
        if (mapped) next = `#${mapped}`;
      } else if (attribute.name === "aria-labelledby" || attribute.name === "aria-describedby") {
        next = value.replace(/\S+/g, id => ids.get(id) ?? id);
      } else if (attribute.name === "begin" || attribute.name === "end") {
        next = value.replace(/(^|;\s*)([^;.\s]+)(?=\.)/g, (_, start, id) => start + (ids.get(id) ?? id));
      }
      if (next !== value) attribute.value = next;
    }
    if (nameOf(element.localName) === "style") {
      const css = fragments(element.textContent ?? "");
      element.textContent = css.replace(/([^{}]+)(?=\{)/g, selector => selector.replace(/#([\w-]+)/g, (whole, id) => {
        const mapped = ids.get(id);
        return mapped ? `#${mapped}` : whole;
      }));
    }
  }
}
