import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PATHS } from "../../config.ts";
import type { LibraryFile, LibraryRoot } from "../core/recall.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { comparisonPath, resolvePolicy, type FileAccessPolicy } from "../agent/tools/file-access.ts";
import { fileAccessPolicy } from "./file-access.ts";

export interface LibraryIndexSummary {
	filePath: string;
	chunks: number;
	embedded?: number;
	reason?: string;
}

interface LibraryDependencies {
	file: string;
	policy: () => FileAccessPolicy;
	readSource?: (filePath: string) => Promise<Buffer>;
	indexer: (changedPaths: string[], extract: boolean) => Promise<LibraryIndexSummary[]>;
}

export type NamedLibraryRoot = LibraryRoot & { displayName?: string };
type StoredLibraryFile = LibraryFile & { extracted?: boolean };
type StoredLibraryRoot = Omit<NamedLibraryRoot, "files"> & { files: StoredLibraryFile[] };

const scanInProgress = (root: LibraryRoot) => root.status === "scanning" || root.status === "embedding";
const FORMATS = new Set([".md", ".txt", ".html", ".htm", ".pdf", ".docx", ".pptx", ".epub", ".xlsx"]);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sourceId = (filePath: string) => `src_${hash(filePath).slice(0, 12)}`;
const excludedDirectory = (name: string) => name.startsWith(".") || name === "node_modules";

export function createLibraryService(options: Partial<LibraryDependencies> = {}) {
	const deps: LibraryDependencies = {
		file: path.join(PATHS.data, "recall", "libraries.json"),
		policy: fileAccessPolicy,
		indexer: async (changedPaths, extract) => {
			const { refreshLibraryIndex } = await import("./recall.ts");
			return refreshLibraryIndex(changedPaths, extract);
		},
		...options,
	};
	let opened = false;
	let queue = Promise.resolve();
	const exclusionsFile = path.join(path.dirname(deps.file), "library-exclusions.json");

	function exclusions(): string[] {
		try {
			return JSON.parse(fs.readFileSync(exclusionsFile, "utf8")) as string[];
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	function read(): StoredLibraryRoot[] {
		try {
			const { roots } = JSON.parse(fs.readFileSync(deps.file, "utf8")) as {
				roots: Array<Omit<StoredLibraryRoot, "files"> & { files?: StoredLibraryFile[] }>;
			};
			return roots.map((root) => ({ ...root, files: root.files ?? [] }));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}

	function write(roots: StoredLibraryRoot[]): void {
		fs.mkdirSync(path.dirname(deps.file), { recursive: true });
		fs.writeFileSync(deps.file, JSON.stringify({ roots }) + "\n");
	}

	function update(id: string, change: (root: StoredLibraryRoot) => StoredLibraryRoot): void {
		write(read().map((root) => root.id === id ? change(root) : root));
	}

	function enqueue(task: () => Promise<void>): Promise<void> {
		queue = queue.then(task, task);
		return queue;
	}

	function readDisplayNames(): Map<string, string> {
		return new Map(read().flatMap(({ path: rootPath, displayName }) => {
			const name = displayName?.trim();
			return name ? [[comparisonPath(rootPath), name]] : [];
		}));
	}

	function readSources(): Array<{ id: string; filePath: string; contentFp: string }> {
		const roots = list();
		const policy = resolvePolicy(deps.policy());
		return roots.flatMap((root) => root.files.flatMap((file) => {
			if (!FORMATS.has(path.extname(file.filePath).toLowerCase())) return [];
			if (file.status === "skipped" && file.reason !== "Scanned PDF: no text layer") return [];
			try {
				const filePath = resolveSourcePath(file.filePath, policy);
				return [{ id: sourceId(filePath), filePath, contentFp: file.hash }];
			} catch {
				return []; // Access was revoked or the canonical path is now protected.
			}
		}));
	}

	async function sourceHash(filePath: string): Promise<string> {
		if (deps.readSource) return hash(await deps.readSource(filePath));
		const digest = createHash("sha256");
		for await (const bytes of fs.createReadStream(filePath)) digest.update(bytes);
		return digest.digest("hex");
	}

	async function scanRoot(id: string, restoreExclusions: boolean): Promise<void> {
		const root = read().find((candidate) => candidate.id === id);
		if (root === undefined) return; // Removal can precede a queued scan.
		const extract = root.extract ?? false;
		update(id, (current) => ({ ...current, status: "scanning", processed: 0, total: 0, changed: 0, error: undefined }));
		const files: StoredLibraryFile[] = [];
		const changed: string[] = [];
		const previous = new Map(root.files.map((file) => [file.filePath, file]));
		try {
			const policy = resolvePolicy(deps.policy());
			const visited = new Set<string>();
			async function visit(namedPath: string): Promise<void> {
				let filePath: string;
				try {
					filePath = resolveSourcePath(namedPath, policy);
				} catch (error) {
					files.push({
						filePath: namedPath, mtimeMs: 0, size: 0, hash: "", status: "skipped",
						reason: (error as Error).message, chunks: 0, embedded: 0,
					});
					update(id, (current) => ({ ...current, processed: files.length, total: files.length }));
					return;
				}
				if (visited.has(filePath)) return;
				visited.add(filePath);
				let stat: fs.Stats;
				try {
					stat = await fsp.stat(filePath);
				} catch (error) {
					files.push({
						filePath, mtimeMs: 0, size: 0, hash: "", status: "failed",
						reason: (error as Error).message, chunks: 0, embedded: 0,
					});
					return;
				}
				if (stat.isDirectory()) {
					if (excludedDirectory(path.basename(filePath))) return;
					const entries = await fsp.readdir(filePath, { withFileTypes: true });
					for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
						if (entry.isDirectory() && excludedDirectory(entry.name)) continue;
						await visit(path.join(filePath, entry.name));
					}
					return;
				}
				const old = previous.get(filePath);
				let file: StoredLibraryFile = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, hash: "", status: "ready", chunks: 0, embedded: 0 };
				if (!FORMATS.has(path.extname(filePath).toLowerCase())) {
					file = { ...file, status: "skipped", reason: "Unsupported format" };
				} else if (old !== undefined && old.mtimeMs === stat.mtimeMs && old.size === stat.size && old.hash !== "") {
					file = old;
				} else {
					try {
						const contentHash = await sourceHash(filePath);
						file = old !== undefined && old.hash === contentHash
							? { ...old, mtimeMs: stat.mtimeMs, size: stat.size }
							: { ...file, hash: contentHash };
						if (old === undefined || old.hash !== contentHash) changed.push(filePath);
					} catch (error) {
						file = { ...file, status: "failed", reason: (error as Error).message };
					}
				}
				files.push(file);
				update(id, (current) => ({
					...current, processed: files.length, total: files.length, changed: changed.length,
				}));
			}
			await visit(root.path);
			if (restoreExclusions && read().some((current) => current.id === id)) {
				const excluded = exclusions();
				const restored = new Set(files.map((file) => file.filePath));
				const remaining = excluded.filter((filePath) => !restored.has(filePath));
				if (remaining.length !== excluded.length) fs.writeFileSync(exclusionsFile, JSON.stringify(remaining) + "\n");
			}
			update(id, (current) => ({
				...current, status: "embedding", files, processed: files.length, total: files.length, changed: changed.length,
			}));
			// The file snapshot is saved before indexing. Track completed extraction separately so an
			// unchanged file can still be extracted after interruption or when extraction is enabled later.
			const pendingExtraction = new Set(extract ? files.filter((file) => file.hash && !file.extracted)
				.map((file) => file.filePath) : []);
			const summaries = await deps.indexer(extract ? [...pendingExtraction] : changed, extract);
			const indexed = new Map(summaries.map((summary) => [summary.filePath, summary]));
			update(id, (current) => ({
				...current, status: "idle", lastScan: new Date().toISOString(),
				files: current.files.map((file) => {
					const summary = indexed.get(file.filePath);
					if (summary === undefined) return file;
					const status = summary.chunks > 0 || summary.reason === undefined ? "ready"
						: summary.reason === "Scanned PDF: no text layer" ? "skipped" : "failed";
					return {
						...file, status, chunks: summary.chunks, embedded: summary.embedded ?? 0, reason: summary.reason,
						...(summary.chunks > 0 && pendingExtraction.has(file.filePath) ? { extracted: true } : {}),
					};
				}),
			}));
		} catch (error) {
			update(id, (current) => ({
				...current, status: "failed", lastScan: new Date().toISOString(), error: (error as Error).message,
			}));
		}
	}

	function queueScan(id: string, restoreExclusions = false): void {
		update(id, (current) => ({ ...current, status: "scanning" }));
		void enqueue(() => scanRoot(id, restoreExclusions));
	}

	function open(): void {
		if (opened) return;
		const roots = read();
		opened = true;
		for (const root of roots) {
			if (root.sync || scanInProgress(root)) queueScan(root.id);
		}
	}

	function scan(id?: string): void {
		open();
		for (const root of read()) {
			if ((id === undefined || root.id === id) && !scanInProgress(root)) queueScan(root.id);
		}
	}

	function list(): NamedLibraryRoot[] {
		open();
		return read();
	}

	function register(paths: string[], extract: boolean) {
		const policy = resolvePolicy(deps.policy());
		const selected = paths.map((namedPath) => resolveSourcePath(namedPath, policy));
		open();
		const roots = read();
		const added: string[] = [];
		const duplicates = new Set<string>();
		for (const filePath of selected) {
			if (roots.some((root) => root.path === filePath)) {
				duplicates.add(filePath);
				continue;
			}
			const id = `lib_${hash(filePath).slice(0, 12)}`;
			added.push(id);
			roots.push({
				id, path: filePath, addedAt: new Date().toISOString(), sync: true, extract,
				lastScan: null, status: "idle", processed: 0, total: 0, changed: 0, files: [],
			});
		}
		if (added.length > 0) write(roots);
		for (const id of added) queueScan(id, true);
		return { roots: read(), added, duplicates: [...duplicates] };
	}

	function add(paths: string[], extract = false): NamedLibraryRoot[] {
		return register(paths, extract).roots;
	}

	async function renameResponse(request: Request): Promise<Response> {
		const { id, displayName, extract } = await request.json() as { id: string; displayName?: string; extract?: boolean };
		if (extract !== undefined) open();
		const root = read().find((item) => item.id === id);
		if (!root) return Response.json({ error: "这条资料已移出资料库。" }, { status: 404 });
		update(id, (current) => ({
			...current,
			...(displayName === undefined ? {} : { displayName: displayName.trim() }),
			...(extract === undefined ? {} : { extract }),
		}));
		if (extract && !root.extract) {
			if (scanInProgress(root)) void enqueue(() => scanRoot(id, false));
			else queueScan(id);
		}
		return Response.json({ roots: read() });
	}

	async function remove(id: string): Promise<void> {
		const roots = read();
		const removed = roots.find((root) => root.id === id);
		if (removed === undefined) return;
		const excluded = new Set([...exclusions(), ...removed.files.map((file) => file.filePath)]);
		fs.writeFileSync(exclusionsFile, JSON.stringify([...excluded]) + "\n");
		write(roots.filter((root) => root.id !== id));
		await enqueue(async () => { await deps.indexer([], false); });
	}

	function response(): Response {
		return Response.json({ roots: list() });
	}

	async function addResponse(request: Request): Promise<Response> {
		const { paths, extract = false } = await request.json() as { paths: string[]; extract?: boolean };
		const result = register(paths, extract);
		return Response.json(result, { status: result.added.length ? 202 : 200 });
	}

	async function scanResponse(request: Request): Promise<Response> {
		const { id } = await request.json() as { id?: string };
		scan(id);
		return Response.json({ ok: true }, { status: 202 });
	}

	async function removeResponse(request: Request): Promise<Response> {
		const id = new URL(request.url).searchParams.get("id");
		if (id !== null) await remove(id);
		return Response.json({ ok: true, roots: read() });
	}

	return {
		list, add, scan, remove, readLibrarySources: readSources, readDisplayNames, exclusions, settled: () => { open(); return queue; },
		response, addResponse, renameResponse, scanResponse, removeResponse,
	};
}

const service = createLibraryService();
export const readLibrarySources = service.readLibrarySources;
export const readLibraryDisplayNames = service.readDisplayNames;
export const libraryExclusions = service.exclusions;
export const libraryResponse = service.response;
export async function settledLibraryResponse(): Promise<Response> {
	await service.settled();
	return service.response();
}
export const addLibrary = service.addResponse;
export const renameLibrary = service.renameResponse;
export const scanLibrary = service.scanResponse;
export const removeLibrary = service.removeResponse;
