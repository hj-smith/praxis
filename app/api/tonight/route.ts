import { isNightStatus, toTonightPayload, type TonightLogStatus, type TonightNote } from "@/src/core/tonight-focus";
import { tonightFocusStore } from "@/src/store/tonight-focus";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
	const includeTrashed = new URL(req.url).searchParams.get("include_trashed") === "1";
	const state = tonightFocusStore.read();
	return Response.json(toTonightPayload(state, { includeTrashed }), {
		headers: { "Cache-Control": "no-store" },
	});
}

export async function POST(req: Request) {
	let body: Record<string, unknown>;
	try {
		body = (await req.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "invalid_json" }, { status: 400 });
	}
	const action = typeof body.action === "string" ? body.action : "capture";
	const includeTrashed = body.include_trashed === true;
	const nowMs = Date.now();

	try {
		switch (action) {
			case "update_focus": {
				const { mode, reason, reviewDate, muteUntil } = body;
				if (mode !== undefined && mode !== "active" && mode !== "paused" && mode !== "released") {
					throw new Error("invalid_tonight: mode");
				}
				const state = tonightFocusStore.updateFocus({
					...(mode !== undefined ? { mode } : {}),
					...(typeof reason === "string" ? { reason } : {}),
					...(typeof reviewDate === "string" ? { reviewDate } : {}),
					...(typeof muteUntil === "string" ? { muteUntil } : {}),
					...(typeof body.title === "string" ? { title: body.title } : {}),
					...(typeof body.ordinaryAction === "string" ? { ordinaryAction: body.ordinaryAction } : {}),
					...(typeof body.fallbackAction === "string" ? { fallbackAction: body.fallbackAction } : {}),
					...(typeof body.reminderTime === "string" ? { reminderTime: body.reminderTime } : {}),
					...(typeof body.reminderEnabled === "boolean" ? { reminderEnabled: body.reminderEnabled } : {}),
				}, nowMs);
				return Response.json(toTonightPayload(state, { includeTrashed, nowMs }), {
					headers: { "Cache-Control": "no-store" },
				});
			}
			case "log": {
				const rawStatus = body.status;
				const status: TonightLogStatus | null =
					isNightStatus(rawStatus) ? rawStatus
					: rawStatus === null || rawStatus === "unknown" || rawStatus === "" ? null
					: (() => { throw new Error("invalid_tonight: status"); })();
				const date = typeof body.date === "string" ? body.date : undefined;
				const state = tonightFocusStore.logDay(status, date, nowMs);
				return Response.json(toTonightPayload(state, { includeTrashed, nowMs }), {
					headers: { "Cache-Control": "no-store" },
				});
			}
			case "ack_reminder": {
				const date = typeof body.date === "string" ? body.date : undefined;
				const current = tonightFocusStore.read(nowMs);
				const snapshot = toTonightPayload(current, { includeTrashed, nowMs });
				const claimed = snapshot.reminderDue && (!date || date === snapshot.today);
				const state = claimed ? tonightFocusStore.ackReminder(snapshot.today, nowMs) : current;
				return Response.json({ ...toTonightPayload(state, { includeTrashed, nowMs }), claimed }, {
					headers: { "Cache-Control": "no-store" },
				});
			}
			case "capture": {
				const text = typeof body.text === "string" ? body.text : "";
				const url = typeof body.url === "string" ? body.url : undefined;
				const source: TonightNote["source"] =
					body.source === "mobile" || body.source === "shortcut" ? body.source : "web";
				const { state, note } = tonightFocusStore.captureNote({ text, url, source }, nowMs);
				return Response.json(
					{ ...toTonightPayload(state, { includeTrashed, nowMs }), note },
					{ status: 201, headers: { "Cache-Control": "no-store" } },
				);
			}
			case "edit_note": {
				if (typeof body.id !== "string" || typeof body.text !== "string") {
					return Response.json({ error: "invalid_tonight: id_or_text" }, { status: 400 });
				}
				const { state, note } = tonightFocusStore.editNote(body.id, body.text, nowMs);
				if (!note) return Response.json({ error: "note_not_found" }, { status: 404 });
				return Response.json(
					{ ...toTonightPayload(state, { includeTrashed, nowMs }), note },
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "trash_note": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_tonight: id" }, { status: 400 });
				const { state, note } = tonightFocusStore.trashNote(body.id, nowMs);
				if (!note) return Response.json({ error: "note_not_found" }, { status: 404 });
				return Response.json(
					{ ...toTonightPayload(state, { includeTrashed, nowMs }), note },
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			case "restore_note": {
				if (typeof body.id !== "string") return Response.json({ error: "invalid_tonight: id" }, { status: 400 });
				const { state, note } = tonightFocusStore.restoreNote(body.id, nowMs);
				if (!note) return Response.json({ error: "note_not_found" }, { status: 404 });
				return Response.json(
					{ ...toTonightPayload(state, { includeTrashed, nowMs }), note },
					{ headers: { "Cache-Control": "no-store" } },
				);
			}
			default:
				return Response.json({ error: `unknown_action: ${action}` }, { status: 400 });
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const status = message.startsWith("invalid_tonight:") ? 400 : 500;
		return Response.json({ error: message }, { status });
	}
}
