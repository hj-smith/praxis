import { isLanguageContext, isLessonPacing, type GraphContextPick, type LessonPacing } from "@/src/core";
import {
	backfillSessionTitles, compactionInFlight, createSeededSession, hiddenReviewId, isTurnRunning, listChatsWithUnreadable, stores,
} from "@/src/server";
import type { ChatListItem } from "@/src/core";

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
export async function GET(req?: Request) {
	try {
		const all = req && new URL(req.url).searchParams.get("scope") === "all";
		const hidden = hiddenReviewId();
		const summaries = listChatsWithUnreadable().filter(c => c.id !== hidden && (all || (!c.archivedAt && !c.trashedAt)));
		// Sessions from before automatic naming get named in the background.
		backfillSessionTitles(summaries.filter((c) => !c.unreadable));
		const chats: ChatListItem[] = summaries.map((c) => ({
			...c,
			busy: isTurnRunning(c.id),
			compacting: compactionInFlight(c.id),
		}));
		return Response.json({ chats });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}

export async function POST(req: Request) {
	let body: {
		title?: unknown;
		kind?: unknown;
		graphContext?: unknown;
		language?: unknown;
		lessonSourceId?: unknown;
		pacing?: unknown;
		budgetMinutes?: unknown;
	};
	try {
		const text = await req.text();
		body = text === "" ? {} : JSON.parse(text);
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
	}
	if (body.language !== undefined && !isLanguageContext(body.language)) {
		return Response.json({ error: "Invalid language context" }, { status: 400 });
	}
	let pacing: LessonPacing | undefined;
	if (body.pacing !== undefined) {
		if (!isLessonPacing(body.pacing)) {
			return Response.json({ error: "Invalid pacing" }, { status: 400 });
		}
		pacing = body.pacing;
	}
	let budgetMinutes: number | undefined;
	if (body.budgetMinutes !== undefined) {
		if (typeof body.budgetMinutes !== "number" || !Number.isFinite(body.budgetMinutes) || body.budgetMinutes <= 0 || body.budgetMinutes > 240) {
			return Response.json({ error: "Invalid budgetMinutes" }, { status: 400 });
		}
		budgetMinutes = Math.round(body.budgetMinutes);
	}
	const title = typeof body.title === "string" ? body.title : "";
	const kind = body.kind === "practice" ? "practice" : undefined;
	const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)?.propositions;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks.filter((p): p is GraphContextPick =>
			typeof p === "object" && p !== null && typeof p.id === "string"
			&& typeof p.name === "string" && typeof p.statement === "string")
		: [];
	const lessonSourceId = body.lessonSourceId;
	if (lessonSourceId !== undefined && (picks.length === 0 || kind === "practice" ||
		!stores.graphStore.readSources().some(({ id }) => id === lessonSourceId))) {
		return Response.json({ error: "Invalid lesson source" }, { status: 400 });
	}
	const chat = createSeededSession(
		title,
		kind,
		body.language,
		picks,
		typeof lessonSourceId === "string" ? lessonSourceId : undefined,
		pacing !== undefined || budgetMinutes !== undefined ? { pacing, budgetMinutes } : undefined,
	);
	return Response.json({ id: chat.id, title: chat.title });
}
