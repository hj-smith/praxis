/**
 * Server-side observability surface — the barrel-approved exports the
 * transport layer (app/api/*) reads for background-process status.
 *
 * THE ACTIVITY FEED (2026-09 observability design): the bottom-right dock is
 * visible in every view, so it needs the complete running-process picture —
 * sub-agent jobs across ALL chats (not just the open one) plus the global
 * extraction runs — in one poll. The dock is BACKGROUND PROCESSES ONLY
 * (user decision, 2026-09-11): teaching sessions already have their own
 * observability, so in-flight teacher turns are deliberately NOT in the
 * feed. /api/jobs stays chat-scoped untouched: it is the transcript
 * machinery's poll and carries turnInFlight for the re-attach seam
 * (chat-transport); the dock is a different consumer with a different
 * shape, served here. Single sources of truth are unchanged: the job
 * store and the pipeline registry — this file only composes them.
 *
 * The extraction side of the dock's controls also surfaces here:
 * abortExtraction (true mid-run cancellation, user-decided) is exported
 * from the pipeline's module for the abort route to call.
 */

import { extractionStatuses, type ExtractionPhase, type RunningExtraction } from "../agent/subagents/extraction.ts";
import { chatStore } from "../store/chats.ts";
import { graphRevision } from "./graph.ts";
import { catalogContextLimits } from "./model-catalog.ts";
import { listJobs } from "./jobs.ts";
import { readLibraryDisplayNames, readLibrarySources } from "./library.ts";
import { jobCost } from "./pricing.ts";
import { pluginWorkerActivities, type PluginWorkerActivity } from "./plugin-worker-activity.ts";
import { sourceDisplayName } from "./source-name.ts";
import { stores } from "./stores.ts";
import type { JobRecord } from "../core/contracts.ts";

export { abortExtraction, extractionStatuses, type ExtractionPhase, type RunningExtraction } from "../agent/subagents/extraction.ts";
export { chatStore } from "../store/chats.ts";

/** A running sub-agent job, joined with its chat's title for the dock.
 *  contextLimit (context-meter amendment, owner 2026-09-23): the model's
 *  live catalog limit, resolved SERVER-SIDE from pi's catalog — the dock
 *  reads it off the feed instead of any client-side table. Null when the
 *  model is missing from the catalog (the blob then renders no context
 *  line — never a fake window). */
export interface ActivityJob extends JobRecord {
	costUsd: number | null;
	title: string;
	contextLimit: number | null;
}

/** Standalone plugin task; deliberately has no session identity or result payload. */
export interface ActivityPluginWorker extends PluginWorkerActivity {
	costUsd: number | null;
	contextLimit: number | null;
}

/** One extraction-pipeline JOB (title joined), oldest first. Per-chunk
 *  jobs (owner, 2026-09-28): a multi-chunk source owns SEVERAL rows — id
 *  is the unique job key (source id, or "src#i"), chatId stays the SOURCE
 *  id for aborts, and the title carries the "· i/N" part suffix. */
export interface ActivityExtraction {
	id: string;
	chatId: string;
	openHref: string | null;
	part?: { i: number; n: number };
	title: string;
	phase: ExtractionPhase;
	startedAt: number;
}

/** The dock's whole world in one payload: every running process, every view.
 *  Jobs are RUNNING-ONLY — finished jobs belong to their chat's transcript;
 *  the blob disappears when the process ends. Costs are joined here through
 *  the server-side Pi pricing adapter; clients never reconstruct rates. */
/** The dock's whole world + the graph's version stamp (wave 6 session
 *  deletion): the payload carries graphRevision (max mtime across the
 *  graph data files — see server/graph.ts) so any view can detect "the
 *  graph changed underneath me" (a merge landed, a deletion purged) and
 *  refetch clusters/layout. Reads never move it; the DELETE response
 *  returns the same stamp. */
type ActivityFailure = { id: string; title: string; error: string; at: string; openHref: string | null };

function customSourceNames(): Record<string, string> {
	const organization = stores.sourceOrganizationStore.read();
	return Object.fromEntries(
		Object.entries(organization.placements).flatMap(([id, placement]) =>
			placement.name === undefined ? [] : [[id, placement.name]],
		),
	);
}

function resolveExtractionTitle(
	run: RunningExtraction,
	chatTitle: string | undefined,
	libraryNames: Map<string, string>,
	libraryPaths: ReadonlyMap<string, string>,
	customNames: Readonly<Record<string, string>>,
): string {
	let base: string;
	if (run.kind === "notes") {
		const rawPath = run.label ?? libraryPaths.get(run.chatId);
		base = customNames[run.chatId] || (rawPath ? sourceDisplayName(rawPath, libraryNames) : run.chatId);
	} else {
		base = chatTitle ?? run.label ?? run.chatId;
	}
	return base + (run.part ? ` · ${run.part.i}/${run.part.n}` : "");
}

export function extractionStatusRuns() {
	const runs = extractionStatuses();
	const hasNotes = runs.some((run) => run.kind === "notes");
	const libraryNames = hasNotes ? readLibraryDisplayNames() : new Map<string, string>();
	const libraryPaths = new Map(hasNotes ? readLibrarySources().map((source) => [source.id, source.filePath] as const) : []);
	const customNames = hasNotes ? customSourceNames() : {};
	return runs.map((run) => ({
		id: run.part ? `${run.chatId}#${run.part.i}` : run.chatId,
		chatId: run.chatId,
		title: resolveExtractionTitle(
			run,
			run.kind === "chat" ? chatStore.getChat(run.chatId)?.title : undefined,
			libraryNames,
			libraryPaths,
			customNames,
		),
		phase: run.phase,
		startedAt: run.startedAt,
		usage: run.usage,
	}));
}

export function activityFeed(includeFailures = false): {
	jobs: ActivityJob[];
	pluginWorkers: ActivityPluginWorker[];
	extractions: ActivityExtraction[];
	graphRevision: number;
	failures?: ActivityFailure[];
} {
	const chats = chatStore.listChats();
	const limits = catalogContextLimits();
	const jobs: ActivityJob[] = [];
	const failures: ActivityFailure[] = [];
	for (const chat of chats) {
		for (const job of listJobs(chat.id)) {
			if (job.status === "running") {
				jobs.push({
					...job,
					costUsd: jobCost(job),
					title: chat.title ?? chat.id,
					contextLimit: job.usage ? (limits.get(job.usage.model) ?? null) : null,
				});
			} else if (includeFailures && job.status === "error" && job.error && job.delivery?.kind !== "abort") {
				failures.push({ id: job.id, title: chat.title ?? chat.id, error: job.error, at: job.updatedAt,
					openHref: `/chat/${encodeURIComponent(chat.id)}` });
			}
		}
	}
	const runs = extractionStatuses();
	const chatById = new Map(chats.map((chat) => [chat.id, chat]));
	// Library extraction uses the notes pipeline. Its source id matches the
	// registered library file's id, so plain note imports need no chat link.
	const hasNotes = runs.some((run) => run.kind === "notes");
	const libraryNames = hasNotes ? readLibraryDisplayNames() : new Map<string, string>();
	const libraryPaths = new Map(hasNotes
		? readLibrarySources().map((source) => [source.id, source.filePath] as const)
		: []);
	const customNames = hasNotes ? customSourceNames() : {};
	const extractions: ActivityExtraction[] = runs.map((run) => {
		const chat = run.kind === "chat" ? chatById.get(run.chatId) : undefined;
		const filePath = run.kind === "notes" ? libraryPaths.get(run.chatId) : undefined;
		return {
			id: run.part ? `${run.chatId}#${run.part.i}` : run.chatId,
			chatId: run.chatId,
			openHref: chat ? `/chat/${encodeURIComponent(chat.id)}`
				: filePath ? `/read?filePath=${encodeURIComponent(filePath)}` : null,
			part: run.part,
			title: resolveExtractionTitle(run, chat?.title, libraryNames, libraryPaths, customNames),
			phase: run.phase,
			startedAt: run.startedAt,
		};
	});
	// A native createBackgroundTool job already owns its worker row and durable END.
	// Acceptance and job linkage are synchronous, so the queued→running bridge
	// cannot briefly expose both representations.
	const linked = new Set(jobs.flatMap(job => job.kind === "plugin" && job.plugin?.taskId
		? [`${job.plugin.pluginId}:${job.plugin.taskId}`] : []));
	const pluginWorkers: ActivityPluginWorker[] = pluginWorkerActivities()
		.filter(task => !linked.has(task.id))
		.map(task => ({ ...task, costUsd: jobCost(task),
			contextLimit: task.usage ? (limits.get(task.usage.model) ?? null) : null }))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	// oldest-first on last activity: the stable blob order (ISO strings sort chronologically)
	jobs.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
	return {
		jobs,
		pluginWorkers,
		extractions: extractions.sort((a, b) => a.startedAt - b.startedAt),
		graphRevision: graphRevision(),
		...(includeFailures ? { failures: failures.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20) } : {}),
	};
}
