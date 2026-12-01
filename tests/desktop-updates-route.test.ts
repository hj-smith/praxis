import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

test("desktop update route serves the original bytes from the resolved data directory only", async t => {
	const root = await mkdtemp(path.join(tmpdir(), "praxis-updates-"));
	const dataEnv = process.env.LH_DATA_DIR;
	t.after(async () => {
		if (dataEnv === undefined) delete process.env.LH_DATA_DIR;
		else process.env.LH_DATA_DIR = dataEnv;
		await rm(root, { recursive: true, force: true });
	});
	process.env.LH_DATA_DIR = root;
	const { GET } = await import("../app/desktop-updates/[file]/route.ts");
	const updates = path.join(root, "desktop-updates");
	await mkdir(updates);
	await writeFile(path.join(root, "outside.yml"), "outside");
	const fixtures = [
		["latest.yml", Buffer.from("version: 1.2.1\r\n"), "text/yaml; charset=utf-8"],
		["Praxis.exe", Buffer.from([0, 12, 255, 128]), "application/octet-stream"],
	] as const;
	const get = (file: string) => GET(new Request("http://localhost/desktop-updates/" + encodeURIComponent(file)), {
		params: Promise.resolve({ file }),
	});
	for (const [file, bytes, type] of fixtures) {
		await writeFile(path.join(updates, file), bytes);
		const response = await get(file);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), type);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
	}
	for (const file of ["missing.yml", "../outside.yml", "..\\outside.yml", ".."]) {
		assert.equal((await get(file)).status, 404, file);
	}
});
