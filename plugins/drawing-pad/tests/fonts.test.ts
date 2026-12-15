import assert from "node:assert/strict";
import { it } from "node:test";
import { cssUrls, fontFamilies, referenceFontCSS } from "../src/fonts.ts";

it("normalizes ordinary, quoted-comma and escaped font families without splitting strings", () => {
  assert.deepEqual(fontFamilies('KaTeX_Main, "Drawing Fixture, Nested", serif'), ["katex_main", "drawing fixture, nested", "serif"]);
  assert.deepEqual(fontFamilies("'One\\'s Font', Other\\,Font, \\46 ont"), ["one's font", "other,font", "font"]);
  assert.deepEqual(fontFamilies('"A  B", A   B, ,'), ["a  b", "a b"]);
});
it("reads quoted/unquoted URL tokens and resolves escaped characters", () => {
  const css = 'local("System Font"), url("../font file.woff2") format("woff2"), URL(plain\\)name.ttf)';
  const tokens = cssUrls(css);
  assert.deepEqual(tokens.map(token => token.url), ["../font file.woff2", "plain)name.ttf"]);
  assert.deepEqual(tokens.map(token => css.slice(token.start, token.end)), ['url("../font file.woff2")', "URL(plain\\)name.ttf)"]);
});
it("does not read URL lookalikes inside local names/strings or other identifiers", () => {
  assert.deepEqual(cssUrls('local("url(not-a-resource)"), local(\'url(nope)\'), noturl(nope), url(real.woff2)').map(token => token.url), ["real.woff2"]);
});
it("retains data URLs and tolerates empty or incomplete declarations without looping", () => {
  assert.deepEqual(cssUrls('url("data:font/woff2;base64,AAAA")').map(token => token.url), ["data:font/woff2;base64,AAAA"]);
  assert.deepEqual(cssUrls(""), []); assert.deepEqual(cssUrls("url("), []); assert.deepEqual(cssUrls('url("unfinished'), []);
});
it("skips unreadable cross-origin stylesheets instead of aborting font inspection", async () => {
  const unreadableSheet = {
    disabled: false,
    media: { mediaText: "" },
    href: "https://external.example/theme.css",
    get cssRules() { throw new Error("SecurityError: Cannot access rules"); },
  };
  const fakeWindow = {
    getComputedStyle: () => ({ fontFamily: "sans-serif", content: "none" }),
    matchMedia: () => ({ matches: true }),
    CSS: { supports: () => true },
  };
  const fakeDoc = {
    defaultView: fakeWindow,
    fonts: { ready: Promise.resolve() },
    styleSheets: [unreadableSheet],
    adoptedStyleSheets: [],
    baseURI: "http://localhost/",
  };
  const fakeRoot = { ownerDocument: fakeDoc, querySelectorAll: () => [] } as unknown as HTMLElement;
  const css = await referenceFontCSS(fakeRoot, new AbortController().signal);
  assert.equal(css, "");
});
