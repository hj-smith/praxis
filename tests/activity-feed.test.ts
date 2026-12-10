/**
 * Activity-feed tests — the dock's composition (server/observability.ts).
 *
 * Real stores with fixture chats/jobs, cleaned up in a top-level test.
 * Verifies the cross-chat gathering, running-only filtering, title joins,
 * stable oldest-first ordering, and busy-chat reporting.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";
import { PATHS } from "../config.ts";
import { activityFeed, extractionStatusRuns, type RunningExtraction } from "../src/server/observability.ts";

test("activityFeed: resolves chat and registered library links, but no unregistered note link", (t) => {
	const chat = chatStore.createChat("extraction chat");
	t.after(() => fs.unlinkSync(path.join(PATHS.chats, `${chat.id}.json`)));
	const folder = fs.mkdtempSync(path.join(PATHS.data, "activity-library-"));
	t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
	const report = path.join(folder, "报告 #1 & 结果.html");
	fs.writeFileSync(report, "<h1>报告</h1>");
	const filePath = fs.realpathSync(report);
	const libraryId = `src_${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
	const noteId = "src_0123456789ab";
	const libraryFile = path.join(PATHS.data, "recall", "libraries.json");
	fs.mkdirSync(path.dirname(libraryFile), { recursive: true });
	fs.writeFileSync(libraryFile, JSON.stringify({ roots: [{
		id: "lib_fixture", path: folder, sync: false, status: "idle",
		files: [{ filePath, status: "ready", hash: "fixture" }],
	}] }));
	t.after(() => fs.unlinkSync(libraryFile));
	const runs: RunningExtraction[] = [
		{ chatId: chat.id, kind: "chat", phase: "extracting", startedAt: 1, usage: {}, controller: new AbortController() },
		{ chatId: libraryId, kind: "notes", label: filePath, part: { i: 2, n: 3 }, phase: "extracting", startedAt: 2, usage: {}, controller: new AbortController() },
		{ chatId: noteId, kind: "notes", label: "N:\\Claude\\learnharness\\data\\attachments\\量子力学讲义.pdf", phase: "extracting", startedAt: 3, usage: {}, controller: new AbortController() },
	];
	const previous = Object.getOwnPropertyDescriptor(globalThis, "__lhExtractionRuns");
	Object.defineProperty(globalThis, "__lhExtractionRuns", { configurable: true, value: {
		running: new Map(runs.map((run) => [run.chatId, run])), inFlight: new Set(), lastStartedAt: 3,
	} });
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, "__lhExtractionRuns", previous);
		else Reflect.deleteProperty(globalThis, "__lhExtractionRuns");
	});

	assert.deepEqual(activityFeed().extractions.map(({ id, chatId, openHref, title }) => [id, chatId, openHref, title]), [
		[chat.id, chat.id, `/chat/${chat.id}`, "extraction chat"],
		[`${libraryId}#2`, libraryId, `/read?filePath=${encodeURIComponent(filePath)}`, "报告 · 2/3"],
		[noteId, noteId, null, "量子力学讲义"],
	]);
	assert.deepEqual(extractionStatusRuns().map(({ id, title }) => [id, title]), [
		[chat.id, "extraction chat"],
		[`${libraryId}#2`, "报告 · 2/3"],
		[noteId, "量子力学讲义"],
	]);
});

test("activityFeed & extractionStatusRuns: prefer library displayName over raw file paths", (t) => {
	const folder = fs.mkdtempSync(path.join(PATHS.data, "activity-display-name-"));
	t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
	const doc = path.join(folder, "draft_v2.pdf");
	fs.writeFileSync(doc, "%PDF-1.4");
	const filePath = fs.realpathSync(doc);
	const sourceId = `src_${createHash("sha256").update(filePath).digest("hex").slice(0, 12)}`;
	const libraryFile = path.join(PATHS.data, "recall", "libraries.json");
	fs.mkdirSync(path.dirname(libraryFile), { recursive: true });
	fs.writeFileSync(libraryFile, JSON.stringify({ roots: [{
		id: "lib_named", path: filePath, displayName: "光刻胶分子动力学报告", sync: false, status: "idle",
		files: [{ filePath, status: "ready", hash: "named" }],
	}] }));
	t.after(() => fs.unlinkSync(libraryFile));
	const run: RunningExtraction = {
		chatId: sourceId, kind: "notes", label: filePath, phase: "extracting", startedAt: 10, usage: {}, controller: new AbortController(),
	};
	const previous = Object.getOwnPropertyDescriptor(globalThis, "__lhExtractionRuns");
	Object.defineProperty(globalThis, "__lhExtractionRuns", { configurable: true, value: {
		running: new Map([[run.chatId, run]]), inFlight: new Set(), lastStartedAt: 10,
	} });
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, "__lhExtractionRuns", previous);
		else Reflect.deleteProperty(globalThis, "__lhExtractionRuns");
	});
	assert.equal(activityFeed().extractions[0]?.title, "光刻胶分子动力学报告");
	assert.equal(extractionStatusRuns()[0]?.title, "光刻胶分子动力学报告");
});

test("activityFeed: running jobs across ALL chats, running-only, title-joined, oldest first", () => {
	const chatA = chatStore.createChat("feed chat A");
	const chatB = chatStore.createChat("feed chat B");
	// job ids tracked as created — the finally cleanup stays scoped to them even
	// if the test throws mid-way (test files run as concurrent processes over
	// the shared data/ scratch; wiping the whole jobs dir would delete other
	// processes' live fixtures — the wave-4 flake lesson)
	const createdJobs: string[] = [];
	try {
		const jobA = jobStore.createJob({ kind: "research", chatId: chatA.id, toolCallId: "tc_a" });
		const jobB = jobStore.createJob({ kind: "demo", chatId: chatB.id, toolCallId: "tc_b" });
		const jobDone = jobStore.createJob({ kind: "research", chatId: chatA.id, toolCallId: "tc_done" });
		createdJobs.push(jobA.id, jobB.id, jobDone.id);
		jobStore.updateJob(jobDone.id, { status: "done" });
		const jobB2 = jobStore.createJob({ kind: "research", chatId: chatB.id, toolCallId: "tc_b2" });
		createdJobs.push(jobB2.id);
		// make jobB2 the MOST recently active → should still sort AFTER jobA/jobB (oldest-first).
		// Explicit later timestamp: the real bump can land in the same ms as creation.
		jobStore.updateJob(jobB2.id, { activity: "second step", updatedAt: new Date(Date.now() + 10).toISOString() });

		const feed = activityFeed();
		const feedJobs = feed.jobs.filter((j) => [jobA.id, jobB.id, jobB2.id].includes(j.id));
		assert.equal(feedJobs.length, 3); // done job filtered out
		for (const j of feedJobs) {
			assert.ok(j.title.length > 0, "title joined onto every job");
			assert.equal(typeof j.chatId, "string");
		}
		// title join is the chat's title
		assert.equal(feedJobs.find((j) => j.id === jobA.id)?.title, "feed chat A");
		// oldest-first on updatedAt: jobA/jobB created before jobB2's bump
		const order = feedJobs.map((j) => j.id);
		assert.equal(order.indexOf(jobB2.id), order.length - 1);

		// extraction runs are absent when the pipeline is idle (registry empty)
		assert.deepEqual(feed.extractions, []);
	} finally {
		fs.unlinkSync(`${PATHS.chats}/${chatA.id}.json`);
		fs.unlinkSync(`${PATHS.chats}/${chatB.id}.json`);
		const jobsDir = path.join(PATHS.data, "jobs");
		for (const id of createdJobs) {
			fs.unlinkSync(path.join(jobsDir, `${id}.json`));
		}
	}
});

test("activityFeed: contextLimit is the server's live-catalog join (owner amendment, 2026-09-23)", () => {
	// keyed-provider federation — the same env-key pattern as the
	// model-catalog tests; file-local (each test file is its own process)
	process.env.OPENROUTER_API_KEY ??= "test-key-openrouter-catalog";
	const chat = chatStore.createChat("limit join chat");
	const createdJobs: string[] = [];
	const usageFor = (model: string) => ({
		model,
		inputTokens: 1_000,
		outputTokens: 100,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		steps: 1,
	});
	try {
		const known = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "tc_known" });
		const unknown = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "tc_unknown" });
		const bare = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "tc_bare" });
		createdJobs.push(known.id, unknown.id, bare.id);
		jobStore.updateJob(known.id, { usage: usageFor("openrouter:z-ai/glm-5.3-flash") });
		jobStore.updateJob(unknown.id, { usage: usageFor("nope/unknown") });

		const feed = activityFeed();
		const knownJob = feed.jobs.find((j) => j.id === known.id)!;
		// pi 1.0.2's catalog: glm-5.3-flash contextWindow 1_048_575 (was
		// 1_048_576 at 0.87.1 — upstream models.dev refresh).
		assert.equal(knownJob.contextLimit, 1_048_575, "pi's catalog, joined server-side onto the feed");
		assert.ok(knownJob.costUsd !== null && Math.abs(knownJob.costUsd - 0.0002) < 1e-12, "Pi's price is projected on the server");
		const unknownJob = feed.jobs.find((j) => j.id === unknown.id)!;
		assert.equal(unknownJob.contextLimit, null, "missing from the live catalog → null, never a guessed window");
		assert.equal(unknownJob.costUsd, null);
		const bareJob = feed.jobs.find((j) => j.id === bare.id)!;
		assert.equal(bareJob.contextLimit, null, "no usage yet → no context line");
		assert.equal(bareJob.costUsd, null);
	} finally {
		fs.unlinkSync(`${PATHS.chats}/${chat.id}.json`);
		const jobsDir = path.join(PATHS.data, "jobs");
		for (const id of createdJobs) {
			fs.unlinkSync(path.join(jobsDir, `${id}.json`));
		}
	}
});
