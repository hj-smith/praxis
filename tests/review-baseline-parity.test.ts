import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-parity-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
after(() => { assert.ok(root.startsWith(path.join(os.tmpdir(), "lh-review-parity-"))); fs.rmSync(root, { recursive: true, force: true }); });
const { reviewEvidence } = await import("../src/server/review-evidence.ts");

test("review evidence includes a summary and a record for every fixture chat", () => {
	const fixture = seedCompanionReview(root, 12, Date.parse("2026-11-12T12:00:00Z"));
	const evidence = reviewEvidence();
	assert.equal(evidence.chats.length, fixture.chats.length);
	assert.equal(evidence.chats.length, evidence.summaries.length);
});
