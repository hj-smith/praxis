"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { OrganizationAction, SourceDirectory } from "@/src/core";
import { useServerEvent, useServerResync } from "@/components/server-events";

export async function sourceResponseError(response: Response): Promise<Error> {
	const text = await response.text();
	if (text && response.headers.get("content-type")?.includes("application/json")) {
		try {
			const body = JSON.parse(text) as { error?: unknown } | null;
			if (typeof body?.error === "string") return new Error(body.error);
		} catch { /* A malformed error response still has its original text. */ }
	}
	return new Error(text || `HTTP ${response.status}`);
}

/**
 * The shared source organization (folders + placements), read and changed
 * through the existing /api/graph/sources route. The session sidebar and the
 * graph's folder filter use this; Chains keeps its own established reader
 * over the same route. Operation-based writes only — never whole-state.
 *
 * The last successful directory remains available during a failed refresh.
 */
export function useSourceDirectory(enabled: boolean) {
	const [directory, setDirectory] = useState<SourceDirectory>();
	const [failure, setFailure] = useState("");
	const [readFailure, setReadFailure] = useState("");
	const version = useRef(0);
	const request = useRef<AbortController | null>(null);
	const tail = useRef<Promise<unknown>>(Promise.resolve());

	const read = useCallback(async () => {
		const current = ++version.current;
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		try {
			const response = await fetch("/api/graph/sources", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw await sourceResponseError(response);
			const body = await response.json() as SourceDirectory;
			if (!controller.signal.aborted && current === version.current) {
				setDirectory(body);
				setReadFailure("");
			}
		} catch (error) {
			if (!controller.signal.aborted && current === version.current) setReadFailure(error instanceof Error ? error.message : String(error));
		}
	}, []);

	useEffect(() => {
		if (!enabled) return;
		void read();
		return () => { version.current++; request.current?.abort(); request.current = null; };
	}, [enabled, read]);
	useServerEvent("sources-changed", () => { if (enabled) void read(); });
	useServerEvent("chats-changed", () => { if (enabled) void read(); });
	useServerResync(() => { if (enabled) void read(); });

	const change = useCallback((action: OrganizationAction): Promise<string | undefined> => {
		const operation = tail.current.catch(() => {}).then(async () => {
			try {
				const response = await fetch("/api/graph/sources", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(action),
				});
				if (!response.ok) throw await sourceResponseError(response);
				const body = await response.json() as { createdFolderId?: unknown };
				// The acknowledgement describes the directory at commit time; a
				// later window's write may already be reflected in an SSE read.
				// Never install the POST snapshot. Reconcile with a fresh GET.
				await read();
				setFailure("");
				return typeof body.createdFolderId === "string" ? body.createdFolderId : undefined;
			} catch (error) {
				setFailure(error instanceof Error ? error.message : String(error));
				throw error;
			}
		});
		tail.current = operation;
		return operation;
	}, [read]);

	return { directory, failure: failure || readFailure, readFailure, clearFailure: () => setFailure(""), reportFailure: setFailure, change };
}
