import test from "node:test";
import assert from "node:assert/strict";
import { CACHE_BYTES, CACHE_ENTRIES, DEFAULT_SETTINGS, INSTRUCTIONS, checkSource, parseChange, parseSettings } from "../src/contract.ts";
import { RenderCache } from "../src/render.ts";

test("reads settings independently and validates specific family changes", () => {
  assert.deepEqual(parseSettings(DEFAULT_SETTINGS), DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings({ chemicalStructures: false, musicalNotation: false, technicalDiagrams: false }), {
    ...DEFAULT_SETTINGS, chemicalStructures: false, musicalNotation: false, technicalDiagrams: false,
  });
  assert.deepEqual(parseSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(parseSettings({ version: 2, revision: -1, chemicalStructures: true, musicalNotation: "false", futureOption: true }),
    { ...DEFAULT_SETTINGS, version: 2, chemicalStructures: true, futureOption: true });
  for (const invalid of [null, []]) assert.throws(() => parseSettings(invalid));
  assert.deepEqual(parseChange({ family: "technicalDiagrams", enabled: false }), { family: "technicalDiagrams", enabled: false });
  for (const invalid of [null, {}, { family: "tikz", enabled: true }, { family: "musicalNotation", enabled: 0 }, { family: "musicalNotation", enabled: true, extra: false }]) assert.throws(() => parseChange(invalid));
});

test("v1 settings tolerate and discard obsolete inkColor without changing revisions or family choices", () => {
  const settings = { ...DEFAULT_SETTINGS, revision: 4, chemicalStructures: true, technicalDiagrams: true };
  assert.deepEqual(parseSettings(settings), settings);
  for (const inkColor of ["white", "black", null, undefined, true, "auto", "", 0]) {
    assert.deepEqual(parseSettings({ ...settings, inkColor }), settings);
  }
  assert.equal("inkColor" in DEFAULT_SETTINGS, false);
  assert.deepEqual(parseSettings({ ...settings, inkColour: "black" }), { ...settings, inkColour: "black" });
});

test("technical-diagram instructions cover the observed TeX authoring failures", () => {
  const instructions = INSTRUCTIONS.technicalDiagrams;
  assert.match(instructions, /one self-contained TeX document/);
  assert.match(instructions, /supplies the standalone document class: never include \\documentclass or \\documentstyle/);
  assert.match(instructions, /package and library declarations before \\begin\{document\}, then the diagram, then \\end\{document\}/);
  for (const name of ["tikz", "circuitikz", "tikz-cd", "pgfplots", "amsmath"]) {
    assert.ok(instructions.includes(`\\usepackage{${name}}`), `Missing explicit package declaration: ${name}`);
  }
  assert.match(instructions, /\\text\{\.\.\.\} or aligned equations, also load \\usepackage\{amsmath\}/);
  assert.match(instructions, /\\usetikzlibrary in the preamble/);
  assert.match(instructions, /never rely on declarations from another block/);
  assert.ok(instructions.includes("Do not wrap the diagram in \\[...\\], $$...$$, or an equation environment."));
  assert.match(instructions, /tikzcd cells already use math mode/);
  assert.match(instructions, /bundled PGFPlots version is 1\.16/);
  assert.ok(instructions.includes("\\pgfplotsset{compat=1.16}"));
  assert.match(instructions, /do not request 1\.18 or another newer version/);
});

test("long nonempty sources reach the renderer", () => {
  for (const language of ["smiles", "abc", "tikz"] as const) checkSource(language, "é".repeat(40 * 1024));
  assert.throws(() => checkSource("abc", " \n\t"), /Empty abc source/);
});

test("volatile LRU bounds include keys, recency, replacement and clear", () => {
  const cache = new RenderCache();
  for (let i = 0; i < CACHE_ENTRIES; i++) cache.set(String(i), ["svg"]);
  assert.deepEqual(cache.get("0"), ["svg"]); cache.set("new", ["value"]);
  assert.equal(cache.get("1"), undefined); assert.deepEqual(cache.get("0"), ["svg"]);
  cache.set("new", ["replacement", "second"]); assert.deepEqual(cache.get("new"), ["replacement", "second"]);
  cache.set("big", ["x".repeat(CACHE_BYTES - 3)]);
  assert.equal(cache.get("0"), undefined); assert.equal(cache.get("big")?.[0]?.length, CACHE_BYTES - 3);
  cache.set("oversize", ["x".repeat(CACHE_BYTES)]); assert.equal(cache.get("oversize"), undefined);
  cache.clear(); assert.equal(cache.get("big"), undefined);
});
