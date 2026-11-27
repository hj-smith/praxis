import assert from "node:assert/strict";
import { test } from "node:test";
import { translationChunks } from "../src/core/translation-chunks.ts";

test("long traces keep their final paragraphs, formulas and fenced code intact", () => {
 const math = "$$\\frac{1}{2}mv^2 + mgh = E$$";
 const code = "```python\n" + "print('preserved')\n".repeat(250) + "```";
 const text = ("A paragraph of reasoning about conservation of energy. ".repeat(80) + "\n\n").repeat(4) + math + "\n\n" + code + "\n\nFINAL_SECTION_MUST_SURVIVE";
 assert.ok(text.length > 12000);
 const chunks = translationChunks(text);
 assert.ok(chunks.length > 1);
 assert.equal(chunks.join(""),text);
 assert.equal(chunks.filter(c=>c.includes(math)).length,1);
 assert.equal(chunks.filter(c=>c.includes(code)).length,1);
 assert.ok(chunks.at(-1)?.endsWith("FINAL_SECTION_MUST_SURVIVE"));
});
