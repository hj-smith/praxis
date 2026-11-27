import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { after, test } from "node:test";
import ts from "typescript";
import { default_w } from "ts-fsrs";
import { seedCompanionReview } from "./helpers/companion-review-fixture.ts";
import { buildLearnerProfile, defaultLearnerProfile } from "../src/core/learner-profile.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-review-parity-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = path.join(root, "empty-credentials-fixture");
after(() => { assert.ok(root.startsWith(path.join(os.tmpdir(), "lh-review-parity-"))); fs.rmSync(root, { recursive: true, force: true }); });
const { reviewView } = await import("../src/server/review.ts");
const { reviewEvidence } = await import("../src/server/review-evidence.ts");
const { readLearnerProfile, writeLearnerProfile } = await import("../src/store/learner-profile.ts");
const fileUrl = (file: string) => pathToFileURL(path.resolve(file)).href;
const asModule = (text: string) => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
function originalModule(file: string, overrides: Record<string, string> = {}) {
	const source = execFileSync("git", ["show", `3b13173:${file}`], { encoding: "utf8", windowsHide: true });
	const rewritten = source.replace(/\bfrom\s+(["'])(\.[^"']+)\1/g, (_, _quote, specifier: string) =>
		`from ${JSON.stringify(overrides[specifier] ?? fileUrl(path.join(path.dirname(file), specifier)))}`);
	return asModule(ts.transpileModule(rewritten, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
}

test("zero-companion profile and review outputs are byte-identical to executed 3b13173 source", async () => {
	const now = Date.parse("2026-11-12T12:00:00Z");
	const fixture = seedCompanionReview(root, 12, now);
	const at = now - 4 * 86400000;
	const messages = [
		{ id: "p", role: "assistant", timestamp: at - 10, content: [{ type: "toolCall", id: "pose", name: "problem", arguments: { target: [fixture.nodes[0]!.id], mode: "recall", statement: "Recall the principle" } }] },
		{ id: "pr", role: "toolResult", timestamp: at - 9, toolName: "problem", toolCallId: "pose", content: [] },
		{ id: "c", role: "assistant", timestamp: at, content: [{ type: "toolCall", id: "conclude", name: "conclude", arguments: { outcome: "solved", rung: null, missClass: null, confidence: 90 } }] },
		{ id: "cr", role: "toolResult", timestamp: at + 1, toolName: "conclude", toolCallId: "conclude", content: [] },
	] as unknown as LhMessage[];
	const practice = { ...fixture.chats[0]!, id: "baseline-practice", kind: "practice" as const, updatedAt: new Date(at).toISOString(), messages };
	fixture.chats.push(practice);
	fs.writeFileSync(path.join(root, "chats", `${practice.id}.json`), JSON.stringify(practice));
	const originalProfileUrl = originalModule("src/core/learner-profile.ts");
	const originalProfile = await import(originalProfileUrl);
	const initial = defaultLearnerProfile();
	initial.manual.dailyNewLimit = 7;
	initial.fsrs.earlyWeights = [...default_w].map((value, index) => index < 4 ? value * 1.4 : value);
	const expectedProfile = originalProfile.buildLearnerProfile(structuredClone(initial), fixture.nodes, fixture.chats, now);
	assert.equal(JSON.stringify(buildLearnerProfile(structuredClone(initial), fixture.nodes, fixture.chats, now)), JSON.stringify(expectedProfile));
	// Deliberately retain early weights in the saved profile: desktop scheduling must ignore them.
	const saved = { ...expectedProfile, fsrs: { ...expectedProfile.fsrs, weights: null, earlyWeights: initial.fsrs.earlyWeights } };
	writeLearnerProfile(saved);
	const storesModule = asModule(`import {chatStore} from ${JSON.stringify(fileUrl("src/store/chats.ts"))}; import {graphStore} from ${JSON.stringify(fileUrl("src/store/graph.ts"))}; export const stores={chatStore,graphStore};`);
	const originalServerProfile = originalModule("src/server/learner-profile.ts", { "./stores.ts": storesModule, "../core/learner-profile.ts": originalProfileUrl });
	const baselineWithRefresh = await import(originalModule("src/server/review.ts", { "./stores.ts": storesModule, "./learner-profile.ts": originalServerProfile }));
	const actual = reviewView(now);
	assert.equal(JSON.stringify(readLearnerProfile()), JSON.stringify(saved), "review reads must not refresh profile numbers");
	assert.equal(JSON.stringify(actual), JSON.stringify(baselineWithRefresh.reviewView(now)), "full original server path with zero companion events");
	assert.ok(actual.scheduled.some((card) => card.reps > 0), "fixture must exercise trained-card FSRS weights");
	writeLearnerProfile(saved);
	// For malformed-date isolation, bypass only the baseline profile refresh (which predates that guard).
	const profileModule = asModule(`export function learnerProfileView(){return ${JSON.stringify(saved)}}`);
	const baseline = await import(originalModule("src/server/review.ts", { "./stores.ts": storesModule, "./learner-profile.ts": profileModule }));
	assert.equal(JSON.stringify(reviewView(now)), JSON.stringify(baseline.reviewView(now)));
	assert.equal(JSON.stringify(readLearnerProfile()), JSON.stringify(saved), "review reads must not refresh profile numbers");
	const invalid = { ...fixture.chats[0]!, createdAt: "invalid timestamp" };
	fs.writeFileSync(path.join(root, "chats", `${invalid.id}.json`), JSON.stringify(invalid));
	assert.equal(JSON.stringify(reviewView(now)), JSON.stringify(baseline.reviewView(now)), "invalid teaching dates retain baseline filtering");
});

test("review evidence parses each chat only once and reuses listChats records", () => {
	const read = fs.readFileSync;
	let reads = 0;
	fs.readFileSync = ((file: Parameters<typeof read>[0], ...args: unknown[]) => {
		if (typeof file === "string" && path.dirname(file) === path.join(root, "chats")) reads++;
		return (read as (...args: unknown[]) => unknown)(file, ...args);
	}) as typeof read;
	syncBuiltinESMExports();
	try {
		const evidence = reviewEvidence();
		assert.equal(reads, fixtureCount());
		assert.equal(evidence.chats.length, evidence.summaries.length);
	} finally { fs.readFileSync = read; syncBuiltinESMExports(); }
});
function fixtureCount() { return fs.readdirSync(path.join(root, "chats")).filter((name) => name.endsWith(".json")).length; }
