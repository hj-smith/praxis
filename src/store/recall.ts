import fs from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { Worker } from "node:worker_threads";
import { PATHS } from "../../config.ts";
import type { RecallDocument, RecallFeedback, RecallIndex } from "../core/recall.ts";

export interface RecallShard {
	fingerprint: string;
	documents: RecallDocument[];
	skipped?: Array<{ filePath: string; reason: string }>;
}

export interface RecallCache extends RecallIndex {
	builtAt: string;
	shards: Record<string, RecallShard>;
	skipped: Array<{ filePath: string; reason: string }>;
	embeddings?: { identity: string; vectors: Record<string, number[]> };
}

const FORMAT = "recall-index-jsonl-v1";
const PREFIX = Buffer.from(`[${JSON.stringify(FORMAT)},`);
type IndexHeader = [typeof FORMAT, string, RecallCache["chains"], RecallCache["skipped"], string | null];
type IndexRow = IndexHeader | ["shard", string, Omit<RecallShard, "documents">] | ["document", RecallDocument] | ["vector", string, number[]];

/** Keep one document per row and use the same name for legacy and new snapshots. */
async function* encodeIndex(index: RecallCache): AsyncIterableIterator<string> {
	yield JSON.stringify([FORMAT, index.builtAt, index.chains, index.skipped, index.embeddings?.identity ?? null]) + "\n";
	let rows = 0;
	for (const [key, shard] of Object.entries(index.shards)) {
		yield JSON.stringify(["shard", key, { fingerprint: shard.fingerprint, skipped: shard.skipped }]) + "\n";
		for (const document of shard.documents) {
			yield JSON.stringify(["document", document]) + "\n";
			if (++rows % 128 === 0) await yieldTurn();
		}
	}
	if (index.embeddings) {
		for (const [key, vector] of Object.entries(index.embeddings.vectors)) {
			yield JSON.stringify(["vector", key, vector]) + "\n";
			if (++rows % 128 === 0) await yieldTurn();
		}
	}
}

class IndexDecoder {
	private shard?: RecallShard;
	index!: RecallCache;

	append(line: string): void {
		if (!line) return;
		const row = JSON.parse(line) as IndexRow;
		switch (row[0]) {
			case FORMAT:
				this.index = { builtAt: row[1], chains: row[2], skipped: row[3], documents: [], shards: {} };
				if (row[4] !== null) this.index.embeddings = { identity: row[4], vectors: {} };
				break;
			case "shard":
				this.shard = { ...row[2], documents: [] };
				this.index.shards[row[1]] = this.shard;
				break;
			case "document":
				this.shard!.documents.push(row[1]);
				this.index.documents.push(row[1]);
				break;
			case "vector":
				this.index.embeddings!.vectors[row[1]] = row[2];
				break;
		}
	}
}

function decodeLegacy(text: string): RecallCache {
	return JSON.parse(text) as RecallCache;
}

function readSnapshot(file: string): RecallCache {
	const descriptor = fs.openSync(file, "r");
	try {
		const header = Buffer.alloc(PREFIX.length);
		fs.readSync(descriptor, header, 0, header.length, 0);
		if (!header.equals(PREFIX)) return decodeLegacy(fs.readFileSync(descriptor, "utf8"));
		const buffer = Buffer.allocUnsafe(64 * 1024);
		const text = new StringDecoder("utf8");
		const decoder = new IndexDecoder();
		let pending = "";
		for (;;) {
			const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, null);
			if (!bytes) break;
			const lines = (pending + text.write(buffer.subarray(0, bytes))).split("\n");
			pending = lines.pop()!;
			for (const line of lines) decoder.append(line);
		}
		decoder.append(pending + text.end());
		return decoder.index;
	} finally {
		fs.closeSync(descriptor);
	}
}

type LegacyBatch = [path: string[], entries: Array<[string, unknown]>];

// A legacy snapshot is one JSON value. Decode it off the server thread and
// send large collections back in batches, with one message in flight.
function readLegacyAsync(fd: number): Promise<RecallCache> {
	const worker = new Worker(`
		const { parentPort, workerData } = require('node:worker_threads');
		const { once } = require('node:events');
		const { readFileSync } = require('node:fs');
		async function send(path, entries) {
			const received = once(parentPort, 'message');
			parentPort.postMessage([path, entries]);
			await received;
		}
		async function sendCollection(path, collection) {
			let batch = [];
			for (const key in collection) {
				batch.push([key, collection[key]]);
				if (batch.length === 128) { await send(path, batch); batch = []; }
			}
			if (batch.length) await send(path, batch);
		}
		async function run() {
			const { documents, shards, embeddings, chains, skipped, ...header } = JSON.parse(readFileSync(workerData, 'utf8'));
			await send([], Object.entries({ ...header, documents: [], chains: [], skipped: [], shards: {} }));
			await sendCollection(['documents'], documents);
			await sendCollection(['chains'], chains);
			await sendCollection(['skipped'], skipped);
			for (const [name, { documents, ...shard }] of Object.entries(shards)) {
				await send(['shards'], [[name, { ...shard, documents: [] }]]);
				await sendCollection(['shards', name, 'documents'], documents);
			}
			if (embeddings) {
				const { vectors, ...metadata } = embeddings;
				await send([], [['embeddings', { ...metadata, vectors: {} }]]);
				await sendCollection(['embeddings', 'vectors'], vectors);
			}
			parentPort.postMessage(null);
		}
		void run();
	`, { eval: true, workerData: fd });
	return new Promise<RecallCache>((resolve, reject) => {
		const index: Record<string, unknown> = {};
		worker.on("message", (batch: LegacyBatch | null) => {
			if (batch === null) {
				resolve(index as unknown as RecallCache);
				return;
			}
			const [path, entries] = batch;
			const target = path.reduce((object, key) => object[key] as Record<string, unknown>, index);
			for (const [key, value] of entries) {
				Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
			}
			worker.postMessage(true);
		});
		worker.once("error", reject);
		worker.once("exit", code => reject(new Error(`Legacy recall reader exited with code ${code}`)));
	}).finally(async () => { await worker.terminate(); });
}

async function readSnapshotAsync(file: string): Promise<RecallCache> {
	const handle = await open(file, "r");
	try {
		const header = Buffer.alloc(PREFIX.length);
		await handle.read(header, 0, header.length, 0);
		if (!header.equals(PREFIX)) return await readLegacyAsync(handle.fd);
		const decoder = new IndexDecoder();
		const input = handle.createReadStream({ autoClose: false });
		const text = new StringDecoder("utf8");
		let pending = "", rows = 0;
		try {
			for await (const chunk of input) {
				const lines = (pending + text.write(chunk)).split("\n");
				pending = lines.pop()!;
				for (const line of lines) {
					decoder.append(line);
					if (++rows % 128 === 0) await yieldTurn();
				}
			}
			decoder.append(pending + text.end());
			return decoder.index;
		} finally {
			input.destroy();
		}
	} finally {
		await handle.close();
	}
}

export function createRecallStore(directory = path.join(PATHS.data, "recall")) {
	const indexFile = path.join(directory, "index.json");
	const feedbackFile = path.join(directory, "feedback.jsonl");
	const stamp = (file: fs.Stats) => `${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`;
	let current: { stamp: string; index: RecallCache } | undefined;
	return {
		committedIndex: () => current?.index,
		readIndex(): RecallCache | null {
			try {
				const before = stamp(fs.statSync(indexFile));
				if (current?.stamp === before) return current.index;
				const index = readSnapshot(indexFile);
				current = { stamp: before, index };
				return index;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		},
		async readIndexAsync(): Promise<RecallCache | null> {
			try {
				const before = stamp(await stat(indexFile));
				if (current?.stamp === before) return current.index;
				const index = await readSnapshotAsync(indexFile);
				current = { stamp: before, index };
				return index;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		},
		async writeIndex(index: RecallCache): Promise<void> {
			await mkdir(directory, { recursive: true });
			const temp = `${indexFile}.tmp-${randomUUID()}`;
			try {
				await pipeline(Readable.from(encodeIndex(index)), fs.createWriteStream(temp, { flags: "wx" }));
				await rename(temp, indexFile);
				current = { stamp: stamp(fs.statSync(indexFile)), index };
			} catch (error) {
				await unlink(temp).catch(() => {});
				throw error;
			}
		},
		readFeedback(): RecallFeedback[] {
			let text: string;
			try {
				text = fs.readFileSync(feedbackFile, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as RecallFeedback);
		},
		appendFeedback(feedback: RecallFeedback): void {
			fs.mkdirSync(directory, { recursive: true });
			fs.appendFileSync(feedbackFile, JSON.stringify(feedback) + "\n");
		},
	};
}

export const recallStore = createRecallStore();
