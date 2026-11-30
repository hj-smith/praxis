import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AUTH_KEYS, isKnownAuthKey, maskKey } from "../src/core/auth-keys.ts";

describe("the catalog", () => {
	it("lists the curated app-service keys (provider keys live in the provider table)", () => {
		assert.deepEqual(
			AUTH_KEYS.map((k) => k.id),
			["DEEPGRAM_API_KEY", "TAVILY_API_KEY", "BRAVE_API_KEY", "EXA_API_KEY", "FIRECRAWL_API_KEY", "OLLAMA_API_KEY"],
		);
		for (const k of AUTH_KEYS) {
			assert.ok(isKnownAuthKey(k.id));
			assert.ok(k.label.length > 0, `${k.id} has a label`);
			assert.ok(k.description.length > 0, `${k.id} has a description`);
			assert.ok(k.docsUrl.startsWith("https://"), `${k.id} has a docs link`);
		}
		assert.ok(!isKnownAuthKey("OPENAI_API_KEY"));
		assert.ok(!isKnownAuthKey("GOOGLE_CSE_ID"));
		assert.ok(!isKnownAuthKey("OLLAMA_BASE_URL"));
	});
});

describe("maskKey", () => {
	it("only shows a suffix when the key is longer than the suffix", () => {
		assert.equal(maskKey("  demo-1234  "), "…1234");
		assert.equal(maskKey("abcde"), "…bcde");
		assert.equal(maskKey("abcd"), "••••");
		assert.equal(maskKey("a"), "••••");
	});
});
