"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

const PREFIX = "lh:composer-draft:";

export function readComposerDraft(chatId: string): string | null {
	return window.localStorage.getItem(PREFIX + chatId);
}

function writeComposerDraft(chatId: string, text: string): boolean {
	try {
		const storage = window.localStorage;
		if (text === "") storage.removeItem(PREFIX + chatId);
		else storage.setItem(PREFIX + chatId, text);
		return true;
	} catch { return false; } // The in-memory editor remains usable when storage is unavailable.
}

export function useComposerDraft(chatId: string) {
	const [draftError, setDraftError] = useState<"read" | "write" | null>(null);
	const [composerDraftRevision, setComposerDraftRevision] = useState(0);
	// Sends and dictation read the latest text without rerendering Chat on every edit.
	const textRef = useRef("");
	const composerEditRevision = useRef(0);
	const persisted = useRef<string | null>(null);
	const persist = useCallback((text: string) => {
		if (writeComposerDraft(chatId, text)) {
			persisted.current = text === "" ? null : text;
			setDraftError(null);
		} else setDraftError("write");
	}, [chatId]);
	const updateComposer = useCallback((text: string) => {
		textRef.current = text;
		composerEditRevision.current++;
		setComposerDraftRevision(revision => revision + 1);
	}, []);
	useLayoutEffect(() => {
		try {
			persisted.current = readComposerDraft(chatId);
			setDraftError(null);
		} catch {
			persisted.current = null;
			setDraftError("read");
		}
		const saved = persisted.current ?? "";
		if (textRef.current !== saved) updateComposer(saved);
	}, [chatId, updateComposer]);
	const applyText = useCallback((text: string) => {
		persist(text);
		updateComposer(text);
	}, [persist, updateComposer]);
	const recordComposerText = useCallback((text: string) => {
		textRef.current = text;
		composerEditRevision.current++;
		persist(text);
	}, [persist]);
	const clearSentComposerText = useCallback((text: string, revision: number) => {
		if (composerEditRevision.current !== revision || textRef.current.trim() !== text) return;
		// A different tab may already have saved newer text while this send was pending.
		try {
			if (readComposerDraft(chatId) === persisted.current) persist("");
		} catch { setDraftError("write"); }
		updateComposer("");
	}, [chatId, persist, updateComposer]);
	return { draftError, textRef, composerEditRevision, composerDraftRevision, applyText, recordComposerText, clearSentComposerText };
}
