import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { parseFilePaths, quoteFilePath } from "../src/core/file-paths.ts";

it("stores original bytes under the Beijing date and returns ordered absolute paths without overwriting names", async (t) => {
	const root = await mkdtemp(path.join(tmpdir(), "attachments-"));
	const previous = process.env.LH_DATA_DIR;
	t.after(async () => {
		if (previous === undefined) delete process.env.LH_DATA_DIR;
		else process.env.LH_DATA_DIR = previous;
		await rm(root, { recursive: true, force: true });
	});
	process.env.LH_DATA_DIR = root;
	const { POST } = await import("../app/api/attachments/route.ts");
	const { readTool } = await import("../src/agent/tools/read.ts");
	function upload(...files: File[]) {
		const body = new FormData();
		for (const file of files) body.append("files", file);
		return POST(new Request("http://localhost/api/attachments", { method: "POST", body }));
	}
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T17:00:00Z") });
	const day = path.join(root, "attachments", "2026-12-01");
	const first = path.join(day, "讲义.pdf");
	const bytes = new Uint8Array([0, 255, 32, 128]);
	const initial = await upload(new File([bytes], "讲义.pdf"));
	assert.equal(initial.status, 200);
	assert.deepEqual(await initial.json(), { paths: [first] });

	const next = await upload(new File(["second"], "讲义.pdf"), new File(["课上笔记"], "README"), new File(["third"], "讲义.pdf"));
	const remaining = ["讲义 (2).pdf", "README", "讲义 (3).pdf"].map((name) => path.join(day, name));
	assert.equal(next.status, 200);
	const returned = await next.json();
	assert.deepEqual(returned, { paths: remaining });
	assert.deepEqual(await readFile(first), Buffer.from(bytes));
	assert.deepEqual(await Promise.all(remaining.map((file) => readFile(file, "utf8"))), ["second", "课上笔记", "third"]);

	const attachment = returned.paths[1];
	assert.ok(attachment);
	const part = parseFilePaths(quoteFilePath(attachment))[0];
	assert.ok(part?.kind === "path");
	assert.equal((await readTool.execute!("uploaded-attachment", { path: part.path })).details, "课上笔记");

	const odd = await upload(new File(["odd"], "a:b?.txt"));
	assert.deepEqual(await odd.json(), { paths: [path.join(day, "a_b_.txt")] });

	t.mock.timers.setTime(Date.parse("2026-12-01T17:00:00Z"));
	const blocked = path.join(root, "attachments", "2026-12-02");
	await writeFile(blocked, "not a directory");
	const failed = await upload(new File(["new"], "讲义.pdf"));
	assert.equal(failed.status, 500);
	const { error } = await failed.json();
	assert.match(error, /^(ENOTDIR|ENOENT|EEXIST): .+, mkdir /);
	assert.ok(error.includes(blocked));
});
