/**
 * GraphStore — the fs JSONL adapter: the append-only ledgers at
 * config.LEDGER_FILES (contracts.ts "v1 emission").
 *   nodes.jsonl     GraphNode        — one line per node write: the FIRST
 *                                      line for an id defines it; a later
 *                                      line with a REPEATED id is a
 *                                      link-append (session phrasings join
 *                                      aliases, provenance unions); reads
 *                                      merge by id (core/graph.ts getGraph)
 *   chains.jsonl    GraphChain       — one line per chain ASSERTION (a second
 *                                      session asserting the same
 *                                      (premises, conclusion) appends
 *                                      another line; readers merge)
 *   sessions.jsonl  SessionCheckpoint— emission checkpoints (foldedAt)
 *   coverage.jsonl  CoverageEntry    — per-message extraction coverage
 *
 * CHAINS-PRIMARY (owner, 2026-09-30): there is NO edges ledger — the edge
 * view (implication nodes + untyped arrows) is derived in core/graph.ts on
 * every read and never persisted. A stale edges.jsonl left by a pre-chains
 * build is deleted once, here, at adapter load (same doctrine as the
 * events-ledger purge below).
 *
 * Plus config.SOURCES_FILE (sources.json): the imported-notes bookkeeping
 * (NOT a ledger) — one JSON map, src-id → NotesSource, read-modify-write
 * like a chat file. The format-agnostic front door (2026-09-13).
 *
 * Implements core/ports.ts GraphStore. data/graph/* is exclusively this
 * adapter's. Reads are strict against the contracts.ts shapes (the 2026-09-02
 * graph redesign): corrupt lines are skipped, never guessed at — the ledgers
 * are the source of truth and everything else is derived (core/graph.ts,
 * which takes this port as a parameter). Same idioms as src/store/chats.ts:
 * sync fs, no framework.
 */

import fs from "node:fs";
import path from "node:path";
import { ANALOGIES_FILE, LEDGER_FILES, POSITIONS_FILE, REGIONS_FILE, SOURCES_FILE } from "../../config.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists, readTextIfExists, StoreFileError } from "./read-file.ts";
import type {
	GraphAnalogyBridge,
	GraphChain,
	GraphNode,
	ExtractionRunUsage,
	NotesSource,
	Position,
	ProvenancePoint,
	CoverageEntry,
	SessionCheckpoint,
} from "../core/contracts.ts";
import type { RegionLabelCache } from "../core/graph-regions.ts";
import type { GraphStore } from "../core/ports.ts";
import { reorganizeRegionLayout } from "../core/layout-settle.ts";
import { applyRowChanges, graphRowChanges, prepareGraphUndo, prepareRefactor, sourceAliases, type GraphRefactorEdit, type RowChange } from "../core/graph-refactor.ts";
import {
	isGraphMutationRecord,
	newGraphMutationId,
	normalizeEpistemicRecord,
	type ArenaEpistemicLedgerRow,
	type EpistemicLedgerInput,
	type EpistemicRecord,
	type GraphMutationRecord,
} from "../core/graph-mutations.ts";

// ─── JSONL primitives + mtimeMs/size ledger memoization ─────────────────────

// Known keys from both ledger shapes. The canonical form supplies their values.
const epistemicFields = {
	nodeId: true, status: true, conflictWith: true, scopeConditions: true, rejectedFallacies: true,
	refinedStatement: true, reason: true, verifiedBy: true, arenaSessionId: true, verdict: true, updatedAt: true,
	id: true, targetNodeId: true, sourceId: true, createdAt: true,
} satisfies Record<keyof EpistemicRecord | keyof ArenaEpistemicLedgerRow, true>;

interface RawLedgerCacheEntry {
	mtimeMs: number;
	size: number;
	lines: unknown[];
	invalidLines: string[];
}

const rawLineCache = new Map<string, RawLedgerCacheEntry>();

function appendLine<T>(file: string, record: T): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf-8");
	rawLineCache.delete(file);
}

function readRawLines(file: string, invalidLines?: string[]): unknown[] {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch (error) {
		rawLineCache.delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw new StoreFileError(file, error instanceof Error ? error.message : String(error));
	}
	const hit = rawLineCache.get(file);
	if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
		for (const line of hit.invalidLines) invalidLines?.push(line);
		return structuredClone(hit.lines);
	}
	const raw = readTextIfExists(file);
	if (raw === undefined) {
		rawLineCache.delete(file);
		return [];
	}
	const out: unknown[] = [];
	const unparsed: string[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			out.push(JSON.parse(trimmed));
		} catch {
			unparsed.push(line);
			invalidLines?.push(line);
		}
	}
	rawLineCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, lines: out, invalidLines: unparsed });
	return structuredClone(out);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null;
}

const isString = (v: unknown): v is string => typeof v === "string";

/** Strict shape guards — anything not matching a W4 ledger shape is skipped. */
function readValid<T>(file: string, isValid: (v: unknown) => v is T): T[] {
	assertGraphFormat();
	return readRawLines(file).filter(isValid);
}

/** Provenance points are (chatId, messageId) pairs — message-granular. */
const isProvenancePoint = (v: unknown): v is ProvenancePoint =>
	isRecord(v) && isString(v.chatId) && isString(v.messageId);


const isGraphNode = (v: unknown): v is GraphNode =>
	isRecord(v) &&
	isString(v.id) &&
	isString(v.name) &&
	isString(v.statement) &&
	Array.isArray(v.aliases) &&
	v.aliases.every(isString) &&
	isString(v.createdAt) &&
	Array.isArray(v.provenance) &&
	v.provenance.every(isProvenancePoint);

/** A chain line: premises ≥ 1 (a chain IS an argument — bare propositions
 *  ride the node ledger alone), every member a string, conclusion a string.
 *  Endpoint EXISTENCE is the derivation's concern (it drops dangling
 *  chains); the store only shapes. */
const isGraphChain = (v: unknown): v is GraphChain =>
	isRecord(v) &&
	isString(v.id) &&
	Array.isArray(v.premises) &&
	v.premises.length > 0 &&
	v.premises.every(isString) &&
	isString(v.conclusion) &&
	Array.isArray(v.provenance) &&
	v.provenance.every(isProvenancePoint) &&
	isString(v.createdAt);

const isCheckpoint = (v: unknown): v is SessionCheckpoint =>
	isRecord(v) && isString(v.chatId) && isString(v.foldedAt);

const isCoverageEntry = (v: unknown): v is CoverageEntry =>
	isRecord(v) && isString(v.chatId) && isString(v.fp) && typeof v.tokens === "number" && isString(v.foldedAt);

function structurePatches() {
	return graphStore.readMutations!().flatMap(({ changes }) => changes ? [changes] : []);
}

function appendStructureRows(changes: NonNullable<GraphMutationRecord["changes"]>) {
	graphStore.appendMutation!({ id: newGraphMutationId(), kind: "structure-rows", at: new Date().toISOString(), changes });
}

function sourcePatches() {
	return new Map(structurePatches().flatMap(({ sources }) => (sources ?? []).map((row) => [row.id, row] as const)));
}

function writeSourceChanges(changes: RowChange<NotesSource>[]) {
	const patches = sourcePatches();
	const base = changes.filter(({ id }) => !patches.has(id));
	const overlay = changes.filter(({ id }) => patches.has(id));
	if (base.length) {
		const sources = readSourceMap();
		for (const { id, after } of base) {
			if (after[0]) sources[id] = after[0];
			else delete sources[id];
		}
		writeSourceMap(sources);
	}
	if (overlay.length) appendStructureRows({ nodes: [], chains: [], sources: overlay });
}

function canonicalSourceCheckpoints<T extends SessionCheckpoint>(rows: T[]): T[] {
	if (!sourcePatches().size) return rows;
	const redirects = sourceAliases(graphStore.readSources());
	return rows.map((row) => redirects.has(row.chatId) ? { ...row, chatId: redirects.get(row.chatId)! } : row);
}

// ─── the port implementation ────────────────────────────────────────────────

export const graphStore: GraphStore & Required<Pick<GraphStore,
	"readRegionLabels" | "writeRegionLabels" | "readAnalogies" | "readAnalogyTrash" | "writeAnalogies"
>> = {
	appendNode(node: GraphNode): void {
		if (structurePatches().some(({ nodes }) => nodes.some(({ id }) => id === node.id))) {
			const before = graphStore.readNodes().filter(({ id }) => id === node.id);
			appendStructureRows({ nodes: [{ id: node.id, before, after: [...before, node] }], chains: [] });
			return;
		}
		appendLine(LEDGER_FILES.nodes, node);
	},
	/** Raw node lines in append order. A node id may appear on more than
	 *  one line (a later session's LINK-append: phrasings + provenance); the
	 *  derivation (core/graph.ts getGraph) merges lines by id. */
	readNodes(): GraphNode[] {
		const changes = new Map(structurePatches().flatMap(({ nodes }) => nodes.map((row) => [row.id, row] as const)));
		return applyRowChanges(readValid(LEDGER_FILES.nodes, isGraphNode), [...changes.values()]);
	},

	/** Append one chain ASSERTION; readers merge lines by (premises,
	 *  conclusion). */
	appendChain(assertion: GraphChain): void {
		if (structurePatches().some(({ chains }) => chains.some(({ id }) => id === assertion.id))) {
			const before = graphStore.readChains().filter(({ id }) => id === assertion.id);
			appendStructureRows({ nodes: [], chains: [{ id: assertion.id, before, after: [...before, assertion] }] });
			return;
		}
		appendLine(LEDGER_FILES.chains, assertion);
	},
	readChains(): GraphChain[] {
		const changes = new Map(structurePatches().flatMap(({ chains }) => chains.map((row) => [row.id, row] as const)));
		return applyRowChanges(readValid(LEDGER_FILES.chains, isGraphChain), [...changes.values()]);
	},

	appendCheckpoint(checkpoint: SessionCheckpoint): void {
		appendLine(LEDGER_FILES.sessions, checkpoint);
	},
	readCheckpoints(): SessionCheckpoint[] {
		return canonicalSourceCheckpoints(readValid(LEDGER_FILES.sessions, isCheckpoint));
	},

	appendCoverage(entry: CoverageEntry): void {
		appendLine(LEDGER_FILES.coverage, entry);
	},
	readCoverage(): CoverageEntry[] {
		return canonicalSourceCheckpoints(readValid(LEDGER_FILES.coverage, isCoverageEntry));
	},

	appendMutation(mutation: GraphMutationRecord): void {
		appendLine(LEDGER_FILES.mutations, mutation);
	},
	readMutations(): GraphMutationRecord[] {
		return readValid(LEDGER_FILES.mutations, isGraphMutationRecord);
	},

	appendEpistemic(record: EpistemicLedgerInput): void {
		appendLine(LEDGER_FILES.epistemic, record);
	},
	readEpistemic(): EpistemicRecord[] {
		assertGraphFormat();
		const out: EpistemicRecord[] = [];
		for (const raw of readRawLines(LEDGER_FILES.epistemic)) {
			const normalized = normalizeEpistemicRecord(raw);
			if (normalized === null) continue;
			const additionalFields = Object.fromEntries(Object.entries(raw as Record<string, unknown>)
				.filter(([key]) => !Object.hasOwn(epistemicFields, key)));
			out.push({ ...additionalFields, ...normalized });
		}
		return out;
	},

	// ── imported-notes bookkeeping (config.SOURCES_FILE — a JSON map) ──

	/** Upsert: keeps the existing record's usage log when re-importing. */
	upsertSource(source: NotesSource): void {
		const prev = graphStore.readSources().find(({ id }) => id === source.id);
		writeSourceChanges([{ id: source.id, before: prev ? [prev] : [],
			after: [{ ...prev, ...source, contentFp: source.contentFp, coveredTextFp: source.coveredTextFp,
				extractions: prev?.extractions ?? source.extractions }] }]);
	},
	readSources(): NotesSource[] {
		return applyRowChanges(Object.values(readSourceMap()), [...sourcePatches().values()]);
	},
	deleteSources(ids: ReadonlySet<string>): number {
		const changes = graphStore.readSources().filter(({ id }) => ids.has(id)).map((source) => ({ id: source.id, before: [source], after: [] }));
		writeSourceChanges(changes);
		if (changes.length) removeLeftoverTemps(SOURCES_FILE);
		return changes.length;
	},
	/** Idempotent per startedAt — same discipline as chats.appendExtractionUsage. */
	appendSourceUsage(id: string, entry: ExtractionRunUsage): void {
		const source = graphStore.readSources().find((row) => row.id === id);
		if (!source) return; // no such source — nothing to bill against
		if (source.extractions?.some((r) => r.startedAt === entry.startedAt)) return;
		writeSourceChanges([{ id, before: [source], after: [{ ...source, extractions: [...(source.extractions ?? []), entry] }] }]);
	},

	// ── the layout ledger (config.POSITIONS_FILE — a JSON map) ──
	readPositions(): Record<string, Position> {
		return readPositionMap();
	},
	writePositions(positions: Record<string, Position>): void {
		writePositionMap(positions);
	},

	readRegionLabels(locale: "zh-CN" | "en" = "zh-CN"): RegionLabelCache | null {
		return readRegionLabelCache(regionLabelFile(locale));
	},
	writeRegionLabels(cache: RegionLabelCache, locale: "zh-CN" | "en" = "zh-CN"): void {
		writeRegionLabelCache(regionLabelFile(locale), cache);
	},

	readAnalogies(): GraphAnalogyBridge[] {
		return readAnalogyLedger().bridges;
	},
	readAnalogyTrash(): TrashedAnalogyBridge[] {
		return readAnalogyLedger().trash;
	},
	writeAnalogies(bridges: GraphAnalogyBridge[], trash = readAnalogyLedger().trash): void {
		fs.mkdirSync(path.dirname(ANALOGIES_FILE), { recursive: true });
		writeFileAtomicSync(ANALOGIES_FILE, JSON.stringify({ version: 1, bridges, trash, updatedAt: new Date().toISOString() }, null, "\t"));
	},

	/** THE DESTRUCTIVE SEAM (wave 6 session deletion): atomic full-content
	 *  replacement per provided ledger (atomic-write.ts: crashes mid-write
	 *  leave the original ledger and orphan .tmp-* files, never torn
	 *  ledger). Empty arrays write an empty file — a purged ledger reads
	 *  as "nothing yet", same as never-emitted. */
	rewriteLedgers(next: {
		nodes?: GraphNode[];
		chains?: GraphChain[];
		coverage?: CoverageEntry[];
		checkpoints?: SessionCheckpoint[];
		mutations?: GraphMutationRecord[];
		epistemic?: EpistemicLedgerInput[];
	}): void {
		if ((next.nodes !== undefined || next.chains !== undefined) && structurePatches().length) {
			const before = { nodes: graphStore.readNodes(), chains: graphStore.readChains() };
			const { nodes = before.nodes, chains = before.chains, ...rest } = next;
			const changes = graphRowChanges(before, { nodes, chains });
			if (changes.nodes.length || changes.chains.length) appendStructureRows(changes);
			next = rest;
		}
		const files = {
			nodes: LEDGER_FILES.nodes,
			chains: LEDGER_FILES.chains,
			coverage: LEDGER_FILES.coverage,
			checkpoints: LEDGER_FILES.sessions,
			mutations: LEDGER_FILES.mutations,
			epistemic: LEDGER_FILES.epistemic,
		} as const;
		for (const [key, records] of Object.entries(next) as [keyof typeof files, unknown[] | undefined][]) {
			if (records === undefined) continue;
			const file = files[key];
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const invalidLines: string[] = [];
			readRawLines(file, invalidLines);
			const lines = records.map((record) => JSON.stringify(record));
			const body = lines.concat(invalidLines).map((line) => `${line}\n`).join("");
			writeFileAtomicSync(file, body);
			removeLeftoverTemps(file); // crash leftovers would still hold the purged records
			rawLineCache.delete(file);
		}
	},
};

export function refactorGraph(edits: readonly GraphRefactorEdit[]) {
	const result = prepareRefactor({ nodes: graphStore.readNodes(), chains: graphStore.readChains(),
		...(edits.some(({ kind }) => kind === "merge-sources") && { sources: graphStore.readSources() }) }, edits);
	const { changes } = result.mutation;
	if (changes && (changes.nodes.length || changes.chains.length || changes.sources?.length)) graphStore.appendMutation!(result.mutation);
	else return { focus: result.focus };
	return { mutationId: result.mutation.id, focus: result.focus };
}

export function undoGraphRefactor(id?: string) {
	const result = prepareGraphUndo({ nodes: graphStore.readNodes(), chains: graphStore.readChains(), sources: graphStore.readSources() }, graphStore.readMutations!(), id);
	graphStore.appendMutation!(result.mutation);
	return { mutationId: result.mutation.id, focus: result.focus };
}

/** positions.json — { positions, layoutVersion, updatedAt }. Read-modify-write, NOT
 *  append-only: the settle is a full-graph computation, so it replaces the
 *  whole map. The updatedAt stamp exists for future live-physics conflict
 *  handling (a browser commit must be able to detect "the graph changed
 *  underneath me"); reads just return the map. */
interface CachedPositions {
	mtimeMs: number;
	size: number;
	positions: Record<string, Position>;
}
let positionsCache: CachedPositions | undefined;
const REGION_LAYOUT_VERSION = 3;

function readPositionMap(): Record<string, Position> {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(POSITIONS_FILE);
	} catch (error) {
		positionsCache = undefined;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new StoreFileError(POSITIONS_FILE, error instanceof Error ? error.message : String(error));
	}
	if (positionsCache && positionsCache.mtimeMs === stat.mtimeMs && positionsCache.size === stat.size) {
		return { ...positionsCache.positions };
	}
	const parsed = readJsonIfExists(POSITIONS_FILE);
	if (parsed === undefined) {
		positionsCache = undefined;
		return {};
	}
	if (!isRecord(parsed) || !isRecord(parsed.positions)) throw new StoreFileError(POSITIONS_FILE, "内容格式不对");
	const out: Record<string, Position> = {};
	for (const [id, value] of Object.entries(parsed.positions)) {
		if (isPosition(value)) out[id] = { x: value.x, y: value.y };
	}
	const version = typeof parsed.layoutVersion === "number" ? parsed.layoutVersion : 0;
	if (version < REGION_LAYOUT_VERSION && Object.keys(out).length) {
		const { positions: reorganized } = reorganizeRegionLayout(graphStore);
		const merged = { ...out, ...reorganized };
		writePositionMap(merged);
		return merged;
	}
	positionsCache = { mtimeMs: stat.mtimeMs, size: stat.size, positions: out };
	return { ...out };
}

function writePositionMap(positions: Record<string, Position>): void {
	fs.mkdirSync(path.dirname(POSITIONS_FILE), { recursive: true });
	writeFileAtomicSync(POSITIONS_FILE, JSON.stringify({ positions, layoutVersion: REGION_LAYOUT_VERSION, updatedAt: new Date().toISOString() }, null, "\t"));
	positionsCache = undefined;
}

const regionsCache = new Map<string, { mtimeMs: number; size: number; data: RegionLabelCache }>();

function regionLabelFile(locale: "zh-CN" | "en"): string {
	return locale === "en" ? path.join(path.dirname(REGIONS_FILE), "regions.en.json") : REGIONS_FILE;
}

function readRegionLabelCache(file: string): RegionLabelCache | null {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch (error) {
		regionsCache.delete(file);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		return null;
	}
	const cached = regionsCache.get(file);
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		return structuredClone(cached.data);
	}
	const parsed = readJsonIfExists(file);
	if (!isRecord(parsed)) return null;
	const data: RegionLabelCache = {
		version: typeof parsed.version === "number" ? parsed.version : 1,
		fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : undefined,
		continents: isRecord(parsed.continents) ? parsed.continents as RegionLabelCache["continents"] : {},
		plates: isRecord(parsed.plates) ? parsed.plates as RegionLabelCache["plates"] : {},
		updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
	};
	regionsCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data });
	return structuredClone(data);
}

function writeRegionLabelCache(file: string, cache: RegionLabelCache): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify({ ...cache, updatedAt: new Date().toISOString() }, null, "\t"), { allowInPlaceFallback: true });
	regionsCache.delete(file);
}

const isAnalogyBridge = (v: unknown): v is GraphAnalogyBridge =>
	isRecord(v) &&
	isString(v.id) &&
	isString(v.from) &&
	isString(v.to) &&
	isString(v.title) &&
	isString(v.mapping) &&
	isString(v.evidence) &&
	isString(v.source) &&
	isString(v.createdAt);

type TrashedAnalogyBridge = GraphAnalogyBridge & { trashedAt: string };

function readAnalogyLedger(): { bridges: GraphAnalogyBridge[]; trash: TrashedAnalogyBridge[] } {
	const parsed = readJsonIfExists(ANALOGIES_FILE);
	return {
		bridges: isRecord(parsed) && Array.isArray(parsed.bridges) ? parsed.bridges.filter(isAnalogyBridge) : [],
		trash: isRecord(parsed) && Array.isArray(parsed.trash) ? parsed.trash.filter((entry): entry is TrashedAnalogyBridge =>
			isRecord(entry) && isString(entry.trashedAt) && isAnalogyBridge(entry)) : [],
	};
}

const isPosition = (v: unknown): v is Position =>
	isRecord(v) && typeof v.x === "number" && Number.isFinite(v.x) && typeof v.y === "number" && Number.isFinite(v.y);

interface CachedSources {
	mtimeMs: number;
	size: number;
	sources: Record<string, NotesSource>;
}
let sourcesCache: CachedSources | undefined;

/** sources.json — { id: NotesSource }. Read-modify-write, NOT append-only:
 *  the usage log lives inside the record (like a chat's JSON file). */
function readSourceMap(): Record<string, NotesSource> {
	assertGraphFormat();
	let stat: fs.Stats;
	try {
		stat = fs.statSync(SOURCES_FILE);
	} catch (error) {
		sourcesCache = undefined;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new StoreFileError(SOURCES_FILE, error instanceof Error ? error.message : String(error));
	}
	if (sourcesCache && sourcesCache.mtimeMs === stat.mtimeMs && sourcesCache.size === stat.size) {
		return { ...sourcesCache.sources };
	}
	const parsed = readJsonIfExists(SOURCES_FILE);
	if (parsed === undefined) {
		sourcesCache = undefined;
		return {};
	}
	if (!isRecord(parsed)) throw new StoreFileError(SOURCES_FILE, "内容格式不对");
	const out: Record<string, NotesSource> = {};
	for (const [id, value] of Object.entries(parsed)) {
		if (isNotesSource(value)) out[id] = value;
	}
	sourcesCache = { mtimeMs: stat.mtimeMs, size: stat.size, sources: out };
	return { ...out };
}

function writeSourceMap(map: Record<string, NotesSource>): void {
	fs.mkdirSync(path.dirname(SOURCES_FILE), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	writeFileAtomicSync(SOURCES_FILE, JSON.stringify(map, null, "\t"), { allowInPlaceFallback: true });
	sourcesCache = undefined;
}

const isNotesSource = (v: unknown): v is NotesSource =>
	isRecord(v) && isString(v.id) && isString(v.filePath) && isString(v.importedAt);
