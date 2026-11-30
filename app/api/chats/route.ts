import { chainsForSelection, formatChainLine, isLanguageContext } from "@/src/core";
import { newGraphContextMessage, type GraphContextPick } from "@/src/core";
import {
	purposeDefault, backfillSessionTitles, compactionInFlight, createChat, isTurnRunning, readSettingsRecord, reviewView, stores, titleFromPrompt,
} from "@/src/server";
import type { ChatListItem } from "@/src/core";
import { listChatsWithUnreadable } from "@/src/store/chats";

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
		const summaries = listChatsWithUnreadable().filter(c => all || (!c.archivedAt && !c.trashedAt));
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
	let body: { title?: unknown; kind?: unknown; graphContext?: unknown; language?: unknown };
	try {
		const text = await req.text();
		body = text === "" ? {} : JSON.parse(text);
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
	}
	if (body.language !== undefined && !isLanguageContext(body.language)) {
		return Response.json({ error: "Invalid language context" }, { status: 400 });
	}
	const title = typeof body.title === "string" ? body.title : "";
	// Practice sessions (owner, 2026-10-04): kind "practice" marks the
	// record — the practice agent + its tools from turn 1, no extraction.
	const kind = body.kind === "practice" ? ("practice" as const) : undefined;
	const chat = createChat(titleFromPrompt(title || "Untitled session"), kind, body.language);
	// PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
	// thinking level from birth — stamped verbatim from the STRONG slot,
	// the new-session default. From here the strong slot never reaches
	// this session again: in-session picks write the session's own record
	// (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
	// boot) → no stamp; the turn gate's 503 models_not_configured envelope
	// refuses honestly until the setup flow fills the slot.
	const purpose = purposeDefault(body.language ? "language" : kind === "practice" ? "practice" : "teaching");
 const strong = purpose ? { model: { provider: purpose.provider, id: purpose.id }, thinkingLevel: purpose.thinkingLevel } : readSettingsRecord()?.models?.strong;
	if (strong?.model) {
		stores.chatStore.saveSettings(chat.id, {
			model: { provider: strong.model.provider, id: strong.model.id },
			thinkingLevel: strong.thinkingLevel,
		});
	}
	// The session's map context (owner, 2026-10-04): the picked
	// propositions ride the CREATION — message[0] is a graph-context
	// marker (a separate custom message BEFORE the learner's first user
	// message), carrying the picks plus the reasoning chains among them.
	// The picks carry their own name/statement (what the learner saw at
	// pick time); the chains derive from the CURRENT graph snapshot.
	const rawPicks = (body.graphContext as { propositions?: unknown } | undefined)?.propositions;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks
				.filter(
						(p): p is GraphContextPick =>
							typeof p === "object" &&
							p !== null &&
							typeof (p as GraphContextPick).id === "string" &&
							typeof (p as GraphContextPick).name === "string" &&
							typeof (p as GraphContextPick).statement === "string",
					)
			: [];
	if (picks.length > 0) {
		if (body.language !== undefined) {
			const review = new Map(reviewView().scheduled.map((item) => [item.id, item]));
			for (const pick of picks) {
				const lastChannel = review.get(pick.id)?.lastChannel;
				if (lastChannel !== undefined) pick.lastChannel = lastChannel;
			}
		}
		const byId = new Map(stores.graphStore.readNodes().map((n) => [n.id, n]));
		const pickedNodes = picks.map((p) => byId.get(p.id)).filter((n) => n !== undefined);
		const chainLines = chainsForSelection(pickedNodes, stores.graphStore.readChains()).map((c) =>
			formatChainLine(c, Object.fromEntries(byId)),
		);
		stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, chainLines)]);
	}
	return Response.json({ id: chat.id, title: chat.title });
}
