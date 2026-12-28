import { moveChat, compactionInFlight, deleteChatSession, ensureQuestionPreparation, getChat, isTurnRunning, sessionCoverage, sessionCost, stores, turnFailure, pluginQuestionAvailabilityOf, reconcilePluginQuestionCompatibility, type QuestionTypeResolver, getPluginQuestionTypeResolver, getPluginHost, pluginProblemAvailabilityOf, type ProblemTypeResolver } from "@/src/server";
import { pendingPluginQuestionOf, activeProblemOf, buildLessonMemoryView, isLessonCompleted, isPracticeCompleted } from "@/src/core";
import { isPluginHostError } from "@/src/server/plugin-host";
import { storeFileErrorResponse } from "@/src/store/read-file";
import { planIllustrations } from "@/src/server";

function sessionError(error: unknown, status = 500): Response {
	return storeFileErrorResponse(error) ?? Response.json({ error: error instanceof Error ? error.message : String(error) }, {
		status: isPluginHostError(error) ? error.status : status,
	});
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try { return await readSession(req, id); }
	catch (error) { return sessionError(error); }
}

async function readSession(req: Request, id: string) {
	const view = new URL(req.url).searchParams.get("view");
	if (view === "coverage") {
		return getChat(id) ? Response.json({ coverage: sessionCoverage(id) })
			: Response.json({ error: "Not found" }, { status: 404 });
	}
	if (view === "stats") {
		// Stats refreshes don't adopt history or need plugin availability.
		const chat = getChat(id);
		return chat ? Response.json({ turns: chat.turns, pricing: sessionCost(chat) })
			: Response.json({ error: "Not found" }, { status: 404 });
	}
	if (view === "memory") {
		const chat = getChat(id);
		return chat ? Response.json({ memory: buildLessonMemoryView(chat) })
			: Response.json({ error: "Not found" }, { status: 404 });
	}
	await reconcilePluginQuestionCompatibility(stores.chatStore, id);
	let chat = getChat(id);
	if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
	let questionResolver: QuestionTypeResolver | undefined;
	if (pendingPluginQuestionOf(chat.messages)) {
		questionResolver = await getPluginQuestionTypeResolver();
		// No awaited plugin startup may separate this read from the response projection.
		chat = getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
	}
	let problemResolver: ProblemTypeResolver | undefined;
	if (activeProblemOf(chat.messages)?.pluginProblem) {
		problemResolver = (await getPluginHost()).resolveProblemType;
		chat = getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404 });
	}
	// turnInFlight lets a returning client re-attach to a running turn
	// (chat-handler write-ahead + registry — see src/server/turn-liveness.ts).
	// coverage (extraction-UX redesign, 2026-09-24): the chat view's ring
	// meter + sidebar block — THE coverage surface (the all-sessions GET
	// route died with the redesign; the Extract POST stays). getChat
	// already 404'd, so the block exists.
	// Wave D (owner-approved 2026-09-26): the record's messages are native
	// agent history with read-only prepared figure references on plan results — the client derives its view
	// (core/view.ts projectView). turnInFlight lets a returning client
	// re-attach to a running turn; coverage is the chat view's ring meter.
	// Snapshot bytes have a session-scoped endpoint; do not resend the whole image pool on every poll.
	ensureQuestionPreparation(chat);
	const { imageSnapshots: _imageSnapshots, ...record } = chat;
	return Response.json({
		...record,
		messages: planIllustrations.forView(chat),
		pluginQuestionAvailability: pluginQuestionAvailabilityOf(chat, questionResolver),
		pluginProblemAvailability: pluginProblemAvailabilityOf(chat, problemResolver),
		pricing: sessionCost(chat),
		turnInFlight: isTurnRunning(id),
		// Also reaches idle views that missed the failing turn's stream.
		turnError: turnFailure(id),
		compacting: compactionInFlight(id),
		coverage: sessionCoverage(id),
		memoryView: buildLessonMemoryView(chat),
		completed: isLessonCompleted(chat),
		...(isPracticeCompleted(chat) ? { practiceCompleted: true } : {}),
	});
}

/** A rename leaves updatedAt alone to preserve sidebar order. */
function renameSession(id: string, title: unknown): Response {
	if (typeof title !== "string") return Response.json({ error: "title must be a string" }, { status: 400 });
	try {
		if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });
		return Response.json({ title: stores.chatStore.renameChat(id, title).title });
	} catch (error) {
		return sessionError(error);
	}
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const body = await req.json();
		return renameSession(id, body?.title);
	} catch (error) {
		return sessionError(error, 400);
	}
}

/**
 * DELETE /api/chats/[id]?mode=preserve-graph|delete-nodes — session deletion
 * The default preserve-graph mode drops the record, jobs and extraction
 * bookkeeping while keeping graph contributions. The explicit delete-nodes
 * mode also removes those contributions and any orphaned nodes.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const mode = new URL(req.url).searchParams.get("mode") ?? "preserve-graph";
	if (mode !== "preserve-graph" && mode !== "delete-nodes") {
		return Response.json(
			{
				error: 'mode must be "preserve-graph" or "delete-nodes"',
				code: "bad_mode",
			},
			{ status: 400 },
		);
	}
	try {
		const outcome = deleteChatSession(id, mode);
		if (!outcome.ok) {
			return Response.json({ error: outcome.error, code: outcome.code }, { status: outcome.status });
		}
		return Response.json(outcome);
	} catch (error) {
		return sessionError(error);
	}
}


/** Rename or change reversible organization. */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	let body: { action?: string; title?: unknown } | null;
	try { body = await req.json(); }
	catch (error) { return sessionError(error, 400); }
	const { action, title } = body ?? {};
	if (action === undefined && title !== undefined) return renameSession(id, title);
	if (action !== "archive" && action !== "unarchive" && action !== "trash" && action !== "restore") return Response.json({ error: "Unknown action" }, { status: 400 });
	try {
		const record = moveChat(id, action);
		return record ? Response.json({ ok: true, archivedAt: record.archivedAt, trashedAt: record.trashedAt }) : Response.json({ error: "Not found" }, { status: 404 });
	} catch (error) { return sessionError(error); }
}
