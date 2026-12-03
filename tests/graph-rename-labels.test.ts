/**
 * Rename-shuffle fix tests (2026-09-23 fix wave): the live-rename label
 * path must be LABEL-ONLY — it can never build a new snapshot object,
 * because the [snapshot]-keyed data feed (renderer.setData) treats any
 * identity change as "the server spoke": the geometry rebuild makes the
 * last-fetched ledger authoritative and cancels any pending drag
 * commit, rewinding the graph whenever display had drifted.
 *
 * The pinned contracts here:
 *   - renameSessionsPatch changes display state IN PLACE (no identity
 *     change → the data feed cannot re-fire);
 *   - applyClusterLabels (the renderer's label-only channel) has its own
 *     suite in graph-canvas.test.ts.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renameSessionsPatch } from "../components/graph-view.tsx";

const snapshot = (): {
	sessions: Record<string, string>;
	fileSources: Record<string, string>;
	clusters: { id: string; label: string | null; members: string[] }[];
	nodes: { id: string }[];
	edges: never[];
	nodeSessions: Record<string, string[]>;
	nodeObservations: Record<string, Record<string, string>>;
} => ({
	sessions: { chat_a: "Old title", seedplan: "Orbital mechanics" },
	fileSources: {},
	clusters: [
		{ id: "chat_a", label: "Old title", members: ["n1"] },
		{ id: "chat_b", label: null, members: ["n2"] },
	],
	nodes: [{ id: "n1" }, { id: "n2" }],
	edges: [],
	nodeSessions: {},
	nodeObservations: {},
});

describe("renameSessionsPatch (in-place, identity-preserving)", () => {
	it("writes the title into the sessions map and keeps EVERY object identity", () => {
		const snap = snapshot();
		const sessionsRef = snap.sessions;
		const clustersRef = snap.clusters;
		renameSessionsPatch(snap, "chat_a", "New title");
		// display state changed...
		assert.equal(snap.sessions.chat_a, "New title");
		// ...but nothing was rebuilt: same map, same array, same snapshot.
		// This is the contract that keeps the [snapshot]-keyed setData
		// feed from firing (and the pending drag commit from dying).
		assert.equal(snap.sessions, sessionsRef, "sessions map identity preserved");
		assert.equal(snap.clusters, clustersRef, "clusters array identity preserved");
		assert.equal(snap.clusters[0]!.label, "Old title", "react-side cluster label untouched (renderer channel owns it)");
	});

	it("adds an unknown session id harmlessly (renames outside the graph)", () => {
		const snap = snapshot();
		renameSessionsPatch(snap, "chat_other", "Some other chat");
		assert.equal(snap.sessions.chat_other, "Some other chat");
		assert.equal(snap.sessions.chat_a, "Old title");
	});
});
