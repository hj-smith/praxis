import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-glossary-tests-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
const { readGlossary, writeGlossary, matchGlossary } = await import("../src/server/language-translate.ts");
const { StoreFileError } = await import("../src/store/read-file.ts");
const { PATCH } = await import("../app/api/language/glossary/route.ts");
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("unfinished rows and recycled rows are kept; only finished, live terms reach translation", () => {
	writeGlossary([
		{ source: "latency", target: "延迟" },
		{ source: "resin", target: "" },
		{ source: "  curing  ", target: "固化", trashedAt: "2026-11-30T07:00:00.000Z" },
		{ source: "latency", target: "时延", note: "通信里" },
	]);
	const terms = readGlossary();
	assert.equal(terms.length, 4, "a draft without a translation and a recycled term both stay");
	assert.equal(terms[2]!.source, "curing");
	assert.equal(terms[2]!.trashedAt, "2026-11-30T07:00:00.000Z");
	assert.deepEqual(matchGlossary("Latency of the resin during curing").map((t) => t.target), ["延迟", "时延"]);
});

test("a broken glossary file is reported, not read as empty", () => {
	const file = path.join(root, "data", "language", "glossary.json");
	fs.writeFileSync(file, '{"terms":[');
	assert.throws(() => readGlossary(), StoreFileError);
	assert.equal(fs.readFileSync(file, "utf8"), '{"terms":[');
});

test("phone glossary operations address one row and preserve neighboring edits", async () => {
	const term = { source: "cure", target: "固化" };
	writeGlossary([term, term, { source: "glass transition", target: "玻璃化转变" }]);
	const patch = (body: unknown) => PATCH(new Request("http://localhost/api/language/glossary", {
		method: "PATCH", body: JSON.stringify(body),
	}));
	const trashedAt = "2026-12-05T00:00:00.000Z";
	assert.equal((await patch({ index: 1, before: term, after: { ...term, trashedAt } })).status, 200);
	assert.equal((await patch({ index: 1, before: term, after: null })).status, 409);
	assert.equal(readGlossary().length, 3);
	assert.equal(readGlossary()[0]?.trashedAt, undefined);
	assert.equal(readGlossary()[1]?.trashedAt, trashedAt);
	assert.equal((await patch({ append: [{ source: "crosslink", target: "" }] })).status, 200);
	assert.equal(readGlossary().at(-1)?.target, "");
});
