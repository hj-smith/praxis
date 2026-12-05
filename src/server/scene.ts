import { isDeepStrictEqual } from "node:util";
import type { ChatStore } from "../core/ports.ts";
import type { SceneLine, SceneTurnRequest, SceneTurnResponse } from "../core/contracts/language.ts";
import { activeProblemOf, newSceneLineMessage } from "../core/native-messages.ts";
import { sceneStateOf } from "../core/scene.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { withQuotaBackup } from "../agent/quota-backup.ts";
import { quotaBackupEngine } from "./quota-backup.ts";
import { runSceneCharacter, type CharacterCall } from "../agent/scene/character.ts";
import { stores } from "./stores.ts";
import { beginTurn, endTurn } from "./turn-liveness.ts";
import { compactionInFlight } from "./compaction.ts";

export class SceneTurnError extends Error {
	constructor(public readonly status: 400 | 404 | 409 | 502 | 503, message: string) {
		super(message);
	}
}

export interface SceneTurnDeps {
	chatStore: Pick<ChatStore, "getChat" | "saveMessages">;
	character: () => CharacterCall;
	begin: (chatId: string) => boolean;
	end: (chatId: string) => void;
	compacting: (chatId: string) => boolean;
}

export function createSceneTurnService(deps: SceneTurnDeps) {
	return async (chatId: string, request: SceneTurnRequest): Promise<SceneTurnResponse> => {
		const record = deps.chatStore.getChat(chatId);
		if (record === null) throw new SceneTurnError(404, "No such session");
		const receipt = record.messages.find((message) => message.role === "custom" &&
			message.sceneTurn?.request.clientRequestId === request.clientRequestId);
		if (receipt?.role === "custom" && receipt.sceneTurn) {
			if (!isDeepStrictEqual(receipt.sceneTurn.request, request)) {
				throw new SceneTurnError(409, "clientRequestId already used for different scene input");
			}
			return receipt.sceneTurn.response;
		}
		const active = activeProblemOf(record.messages);
		const state = sceneStateOf(record.messages, request.problemCallId);
		if (record.kind !== "practice" || active?.toolCallId !== request.problemCallId || state === null || state.finished) {
			throw new SceneTurnError(409, "No active unfinished scene for this problem");
		}
		if (record.language === undefined) throw new SceneTurnError(400, "Scene sessions require language context");
		if (deps.compacting(chatId) || !deps.begin(chatId)) throw new SceneTurnError(409, "A turn is already running");
		try {
			const index = state.spec.beats.findIndex((beat) => beat.id === state.activeBeat);
			const beat = state.spec.beats[index]!;
			const next = state.spec.beats[index + 1];
			const learner: SceneLine = {
				problemCallId: request.problemCallId, role: "learner", text: request.text, via: request.via,
				beat: beat.id, ...(request.assessment === undefined ? {} : { assessment: request.assessment }),
			};
			const lines: SceneLine[] = [learner];
			try {
				const character = deps.character();
				const reply = await character({
					language: record.language, spec: state.spec, beat, nextBeat: next,
					character: state.spec.cast.find((member) => member.id === beat.speaker)!,
					lines: [...state.lines, learner], opening: false,
				});
				lines.push({
					problemCallId: request.problemCallId, role: "character", speaker: beat.speaker,
					text: reply.text, beat: beat.id, ...(reply.modelFallback ? { modelFallback: reply.modelFallback } : {}),
					beatStatus: reply.beatStatus === "advance" && next === undefined ? "done" : reply.beatStatus,
				});
				if (reply.beatStatus === "advance" && next !== undefined && next.speaker !== beat.speaker) {
					const opening = await character({
						language: record.language, spec: state.spec, beat: next, nextBeat: state.spec.beats[index + 2],
						character: state.spec.cast.find((member) => member.id === next.speaker)!,
						lines: [...state.lines, ...lines], opening: true,
					});
					lines.push({
						problemCallId: request.problemCallId, role: "character", speaker: next.speaker,
						text: opening.text, beat: next.id, beatStatus: "hold",
						...(opening.modelFallback ? { modelFallback: opening.modelFallback } : {}),
					});
				}
			} catch (error) {
				if (error instanceof SceneTurnError) throw error;
				throw new SceneTurnError(502, error instanceof Error ? error.message : String(error));
			}
			const markers = lines.map(newSceneLineMessage);
			const updated = sceneStateOf([...record.messages, ...markers], request.problemCallId)!;
			const response: SceneTurnResponse = {
				lines, activeBeat: updated.activeBeat, goalsDone: updated.goalsDone, finished: updated.finished,
			};
			markers[0]!.sceneTurn = { request, response };
			// A background worker can append while the role call awaits; preserve those messages.
			const latest = deps.chatStore.getChat(chatId)!;
			deps.chatStore.saveMessages(chatId, [...latest.messages, ...markers]);
			return response;
		} finally {
			deps.end(chatId);
		}
	};
}

function cheapCharacter(): CharacterCall {
	const settings = stores.settingsStore.readSettings();
	const cheap = resolveSlot(settings?.models?.cheap);
	if (cheap === null) throw new SceneTurnError(503, "Cheap model slot is not configured");
	const primary = piEngineForSpec(cheap, false, undefined, () => stores.settingsStore.readSettings()?.models?.cheap?.cacheRetention);
	const { engine } = withQuotaBackup(primary, quotaBackupEngine);
	return (input) => runSceneCharacter(engine, input);
}

export const runSceneTurn = createSceneTurnService({
	chatStore: stores.chatStore, character: cheapCharacter, begin: beginTurn, end: endTurn, compacting: compactionInFlight,
});

export async function sceneTurnResponse(
	chatId: string, req: Request, run: ReturnType<typeof createSceneTurnService> = runSceneTurn,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body !== "object" || body === null) {
		return Response.json({ error: "Scene turn must be an object" }, { status: 400 });
	}
	const request = body as SceneTurnRequest;
	if (typeof request.problemCallId !== "string" || typeof request.clientRequestId !== "string" ||
		!request.clientRequestId.trim() || typeof request.text !== "string" || !request.text.trim() ||
		(request.via !== "speech" && request.via !== "typed")) {
		return Response.json({ error: "Scene turn requires problemCallId, clientRequestId, text, and via" }, { status: 400 });
	}
	try {
		return Response.json(await run(chatId, request));
	} catch (error) {
		if (error instanceof SceneTurnError) return Response.json({ error: error.message }, { status: error.status });
		throw error;
	}
}
