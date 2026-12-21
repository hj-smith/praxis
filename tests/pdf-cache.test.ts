import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-cache-data-"));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-cache-work-"));
process.env.LH_DATA_DIR = dataDir;
const { pdfExtract, pdfInfo, pdfSearch } = await import("../src/agent/subagents/pdf-ops.ts");

after(() => {
	fs.rmSync(dataDir, { recursive: true, force: true });
	fs.rmSync(workDir, { recursive: true, force: true });
});

describe("stat-bound persistent PDF disk cache", () => {
	it("persists pdfInfo and per-page markdown in cache/pdf and serves hits without reparsing", async () => {
		const file = path.join(workDir, "lesson.pdf");
		fs.writeFileSync(file, tinyPdf([
			{ runs: [{ text: "Chapter 1 Kinematics", x: 72, y: 700, size: 20 }, { text: "Velocity is the derivative of position.", x: 72, y: 650 }] },
			{ runs: [{ text: "Chapter 2 Dynamics", x: 72, y: 700, size: 20 }, { text: "Force equals mass times acceleration.", x: 72, y: 650 }] },
		]));
		const fixedTime = new Date(1700000000000);
		fs.utimesSync(file, fixedTime, fixedTime);

		const info1 = await pdfInfo(file);
		assert.equal(info1.page_count, 2);
		const cacheDir = path.join(dataDir, "cache", "pdf");
		const cacheFiles = fs.readdirSync(cacheDir).filter((name) => name.endsWith(".json"));
		assert.equal(cacheFiles.length, 1, "one cache entry written atomically");

		const extracted1 = await pdfExtract(file, "1");
		assert.match(extracted1, /Kinematics/);

		const search1 = await pdfSearch(file, "acceleration", { literal: true });
		assert.equal(search1.hits.length, 1);
		assert.equal(search1.hits[0]!.page, 2);

		// Replace file contents with garbage of the EXACT same byte size and mtimeMs:
		// a cache hit returns the cached info/markdown/search without invoking pdfjs.
		const origStat = fs.statSync(file);
		const cacheFile = path.join(cacheDir, cacheFiles[0]!);
		const cachedJson = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { allMarkdownCached?: boolean };
		assert.equal(cachedJson.allMarkdownCached, true);

		const sameSizeGarbage = Buffer.alloc(origStat.size, 0x20);
		fs.writeFileSync(file, sameSizeGarbage);
		fs.utimesSync(file, fixedTime, fixedTime);

		const infoHit = await pdfInfo(file);
		assert.deepEqual(infoHit, info1);
		assert.equal(await pdfExtract(file, "1-2"), "--- Page 1 ---\n# Chapter 1 Kinematics\n\nVelocity is the derivative of position.\n--- Page 2 ---\n# Chapter 2 Dynamics\n\nForce equals mass times acceleration.");
		const searchHit = await pdfSearch(file, "acceleration", { literal: true });
		assert.equal(searchHit.hits.length, 1);

		// Mutate size/mtime -> cache invalidates -> corrupt bytes must fail honestly!
		fs.writeFileSync(file, "not a pdf at all");
		await assert.rejects(() => pdfInfo(file));
		await assert.rejects(() => pdfExtract(file, "1"));
		await assert.rejects(() => pdfSearch(file, "acceleration", { literal: true }));
	});

	it("does not write a cache entry for corrupt PDFs and recovers from corrupt cache files", async () => {
		const bad = path.join(workDir, "corrupt.pdf");
		fs.writeFileSync(bad, "definitely-not-a-pdf");
		await assert.rejects(() => pdfInfo(bad));

		const good = path.join(workDir, "recover.pdf");
		fs.writeFileSync(good, tinyPdf([{ runs: [{ text: "Entropy increases", x: 72, y: 700 }] }]));
		await pdfExtract(good, "1");
		const cacheDir = path.join(dataDir, "cache", "pdf");
		for (const f of fs.readdirSync(cacheDir)) {
			fs.writeFileSync(path.join(cacheDir, f), "{ broken cache");
		}
		const again = await pdfExtract(good, "1");
		assert.match(again, /Entropy increases/);
	});
});
