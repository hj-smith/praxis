"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { sceneStateOf, userFacingTextOf, type LhMessage } from "@/src/core";
import type { ScenePracticeProps } from "./scene-practice";
import type { SceneCoachNote } from "./scene-coach";

interface SceneCoachRequest {
	type: "scene-coach";
	problemCallId: string;
	text: string;
}

interface SceneEndRequest {
	type: "scene-end";
	problemCallId: string;
}

interface SceneSession {
	chatId: string;
	messages: readonly LhMessage[];
	working: SceneCoachRequest | SceneEndRequest | null;
	requestTurn: (input: SceneCoachRequest | SceneEndRequest) => Promise<void>;
	onStateChange: () => void | Promise<void>;
}

const SceneSessionContext = createContext<SceneSession | null>(null);

export function SceneSessionProvider({ chatId, messages, busy, onTurnAccepted, onStateChange, children }: {
	chatId: string;
	messages: readonly LhMessage[];
	busy: boolean;
	onTurnAccepted: () => void;
	onStateChange: () => void | Promise<void>;
	children: ReactNode;
}) {
	const [working, setWorking] = useState<SceneCoachRequest | SceneEndRequest | null>(null);
	useEffect(() => {
		if (!busy) setWorking(null);
	}, [busy]);
	const requestTurn = useCallback(async (input: SceneCoachRequest | SceneEndRequest) => {
		setWorking(input);
		try {
			const response = await fetch("/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId, input }),
			});
			if (!response.ok) throw new Error(`Scene coach turn: ${response.status}`);
			// The main session owns canonical replay and the entire response stream.
			await response.body?.cancel();
			onTurnAccepted();
		} catch (error) {
			setWorking(null);
			throw error;
		}
	}, [chatId, onTurnAccepted]);
	const value = useMemo(() => ({ chatId, messages, working, requestTurn, onStateChange }),
		[chatId, messages, working, requestTurn, onStateChange]);
	return <SceneSessionContext.Provider value={value}>{children}</SceneSessionContext.Provider>;
}

/** Only prose after an explicit coach request belongs to the coach's margin. */
export function sceneCoachNotes(messages: readonly LhMessage[], problemCallId: string): SceneCoachNote[] {
	const notes: SceneCoachNote[] = [];
	let question: string | null = null;
	for (const message of messages) {
		if (message.role === "custom") {
			if (message.customType === "scene-coach") {
				const details = message.details as { problemCallId: string; text: string };
				question = details.problemCallId === problemCallId ? details.text : null;
			} else if (message.customType === "scene-line" || message.customType === "scene-end") question = null;
			continue;
		}
		if (message.role !== "assistant" || question === null) continue;
		const text = userFacingTextOf(message.content).join("\n\n");
		if (text) notes.push({ id: message.id, question, text });
		if (message.content.some((block) => block.type === "toolCall" && (block.name === "problem" || block.name === "conclude"))) {
			question = null;
		}
	}
	return notes;
}

export function useSceneSession(problemCallId: string): ScenePracticeProps | undefined {
	const session = useContext(SceneSessionContext);
	if (session === null) return undefined;
	const state = sceneStateOf(session.messages, problemCallId);
	if (state === null) return undefined;
	return {
		state,
		chatId: session.chatId,
		onCoach: (text) => session.requestTurn({ type: "scene-coach", problemCallId, text }),
		onEnd: () => session.requestTurn({ type: "scene-end", problemCallId }),
		onStateChange: () => { void session.onStateChange(); },
		coachNotes: sceneCoachNotes(session.messages, problemCallId),
		coachBusy: session.working?.type === "scene-coach" && session.working.problemCallId === problemCallId,
		disabled: session.working !== null,
	};
}
