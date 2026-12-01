import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePluginManifest } from "../src/core/plugins.ts";

const manifest = { apiVersion: 1, id: "example-plugin", name: "Example", version: "1.0.0", minAppVersion: "0.3.7", main: "main.js", backend: "backend.cjs", styles: "styles.css" };
describe("plugin package contract", () => {
	it("accepts frontend, backend, or combined packages, dropping unsupported fields", () => {
		assert.deepEqual(parsePluginManifest({ ...manifest, future: true }, "example-plugin", "0.3.7"), manifest);
		assert.equal(parsePluginManifest({ ...manifest, main: undefined, styles: undefined }, "example-plugin", "0.4.0").backend, "backend.cjs");
		assert.equal(parsePluginManifest({ ...manifest, backend: undefined }, "example-plugin", "1.0.0").main, "main.js");
	});
	it("accepts other declared API versions and resolves package-relative entries", () => {
		const plugin = parsePluginManifest({ ...manifest, apiVersion: 2, version: "1.2", main: "ui/main.js", backend: "server/backend.cjs" }, "other-folder", "0.3.6");
		assert.equal(plugin.id, manifest.id);
		assert.equal(plugin.apiVersion, 1);
		assert.equal(plugin.version, "1.2");
		assert.equal(plugin.main, "ui/main.js");
		assert.equal(plugin.backend, "server/backend.cjs");
	});
	it("rejects invalid IDs and manifest field types", () => {
		for (const bad of [null, [], {}, { ...manifest, id: "../example-plugin" }, { ...manifest, name: " " }, { ...manifest, description: 4 }, { ...manifest, main: undefined, backend: undefined, styles: undefined }]) {
			assert.throws(() => parsePluginManifest(bad, "example-plugin", "0.3.7"));
		}
	});
	it("keeps package entry files out of data, traversal, and absolute paths", () => {
		for (const main of ["../main.js", "data/main.js", "/main.js", "main.cjs", "main.js?x", ".env.js", "main\\x.js"]) {
			assert.throws(() => parsePluginManifest({ ...manifest, main }, "example-plugin", "0.3.7"));
		}
		assert.throws(() => parsePluginManifest({ ...manifest, backend: "backend.js" }, "example-plugin", "0.3.7"));
		assert.throws(() => parsePluginManifest({ ...manifest, main: undefined }, "example-plugin", "0.3.7"), /styles/);
	});
});
