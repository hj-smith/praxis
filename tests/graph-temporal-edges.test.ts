import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterGraphAtTime, terrainViewEdges } from "../src/core/graph-terrain.ts";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const DAY = 86_400_000;
const node = (id: string): GraphNode => ({ id, name: id, statement: id, aliases: [], provenance: [], createdAt: new Date(T0).toISOString() });
const chain = (id: string, premises: string[], conclusion: string, at: number): GraphChain => ({
	id, premises, conclusion, createdAt: new Date(at).toISOString(), provenance: [],
});

describe("time-correct edges shared by flat and 3D views", () => {
	it("does not reveal a future direct relation merely because both endpoints already exist", () => {
		const nodes = [node("a"), node("b")];
		const chains = [chain("later", ["a"], "b", T0 + DAY)];
		const before = filterGraphAtTime(nodes, chains, T0 + DAY - 1);
		assert.equal(before.nodes.length, 2);
		assert.deepEqual(terrainViewEdges(before.chains), []);
		assert.deepEqual(terrainViewEdges(filterGraphAtTime(nodes, chains, T0 + DAY).chains), [{ from: "a", to: "b" }]);
	});

	it("preserves joint-premise junction geometry at the recorded boundary without changing the stored chain", () => {
		const nodes = [node("a"), node("b"), node("c")];
		const chains = [chain("arg_later", ["a", "b"], "c", T0 + DAY)];
		const original = structuredClone(chains);
		assert.deepEqual(terrainViewEdges(filterGraphAtTime(nodes, chains, T0).chains), []);
		assert.deepEqual(terrainViewEdges(filterGraphAtTime(nodes, chains, T0 + DAY).chains), [
			{ from: "a", to: "arg_later" }, { from: "b", to: "arg_later" }, { from: "arg_later", to: "c" },
		]);
		assert.deepEqual(chains, original);
	});
});
