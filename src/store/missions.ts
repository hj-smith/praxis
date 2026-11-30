/**
 * MissionStore — atomic JSON file store under `PATHS.missions` (`data/missions/<id>.json`).
 *
 * Uses `writeFileAtomicSync` and `removeLeftoverTemps` from `./atomic-write.ts`
 * so concurrent readers never observe half-written JSON.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import {
	CURRENT_MISSION_VERSION,
	isMissionDeliverableType,
	type MissionFrontierItem,
	type MissionFrontierReadiness,
	type MissionRecord,
} from "../core/mission.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists, StoreFileError } from "./read-file.ts";

const VALID_ID = /^[A-Za-z0-9_-]+$/;

function resolveDefaultMissionsDir(): string {
	if (process.env.LH_DATA_DIR) {
		return path.join(path.resolve(process.env.LH_DATA_DIR), "missions");
	}
	return PATHS.missions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReadiness(value: unknown): value is MissionFrontierReadiness {
	return (
		value === "verified" ||
		value === "unverified_source" ||
		value === "due_or_weak" ||
		value === "missing_gap"
	);
}

function isFrontierItem(value: unknown): value is MissionFrontierItem {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		(value.nodeId === undefined || typeof value.nodeId === "string") &&
		typeof value.title === "string" &&
		typeof value.statement === "string" &&
		typeof value.depth === "number" &&
		Array.isArray(value.dependsOn) &&
		value.dependsOn.every((d) => typeof d === "string") &&
		isReadiness(value.readiness)
	);
}

function parseMissionRecord(raw: unknown, expectedId?: string): MissionRecord | null {
	if (!isRecord(raw)) return null;
	const version = raw.version;
	if (typeof version === "number" && version > CURRENT_MISSION_VERSION) {
		console.error(
			`[mission ${expectedId ?? String(raw.id ?? "?")}] schema version ${version} > ${CURRENT_MISSION_VERSION} — refusing to read newer record`,
		);
		return null;
	}
	if (
		typeof raw.id !== "string" ||
		!VALID_ID.test(raw.id) ||
		(expectedId !== undefined && raw.id !== expectedId) ||
		typeof raw.title !== "string" ||
		typeof raw.objective !== "string" ||
		!isMissionDeliverableType(raw.deliverableType) ||
		typeof raw.createdAt !== "string" ||
		typeof raw.updatedAt !== "string" ||
		!Array.isArray(raw.sourceIds) ||
		!raw.sourceIds.every((s) => typeof s === "string") ||
		!Array.isArray(raw.frontier) ||
		!raw.frontier.every(isFrontierItem) ||
		typeof raw.draftMarkdown !== "string"
	) {
		return null;
	}

	return {
		id: raw.id,
		title: raw.title,
		objective: raw.objective,
		deliverableType: raw.deliverableType,
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt,
		sourceIds: [...raw.sourceIds],
		frontier: raw.frontier,
		draftMarkdown: raw.draftMarkdown,
		...(typeof raw.prunedOutCount === "number" ? { prunedOutCount: raw.prunedOutCount } : {}),
		version: typeof version === "number" ? version : CURRENT_MISSION_VERSION,
	};
}

export interface MissionStore {
	listMissions(): MissionRecord[];
	getMission(id: string): MissionRecord | null;
	saveMission(record: MissionRecord): MissionRecord;
	deleteMission(id: string): boolean;
}

export function createMissionStore(customDir?: string): MissionStore {
	const dirOf = () => customDir ?? resolveDefaultMissionsDir();

	function missionFile(id: string): string {
		if (!VALID_ID.test(id)) {
			throw new Error(`Invalid mission id: ${id}`);
		}
		return path.join(dirOf(), `${id}.json`);
	}

	function getMission(id: string): MissionRecord | null {
		if (!VALID_ID.test(id)) return null;
		const file = missionFile(id);
		const raw = readJsonIfExists(file);
		if (raw === undefined) return null;
		const record = parseMissionRecord(raw, id);
		if (record !== null) return record;
		if (isRecord(raw) && typeof raw.version === "number" && raw.version > CURRENT_MISSION_VERSION) return null;
		throw new StoreFileError(file, "内容格式不对");
	}

	function listMissions(): MissionRecord[] {
		const dir = dirOf();
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new StoreFileError(dir, error instanceof Error ? error.message : String(error));
		}
		return names
			.filter((name) => name.endsWith(".json") && !name.includes(".tmp-"))
			.flatMap((name) => {
				try {
					const record = getMission(name.slice(0, -5));
					return record === null ? [] : [record];
				} catch (error) {
					if (error instanceof StoreFileError) return [];
					throw error;
				}
			})
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt));
	}

	function saveMission(record: MissionRecord): MissionRecord {
		const file = missionFile(record.id);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const stamped: MissionRecord = {
			...record,
			version: CURRENT_MISSION_VERSION,
		};
		writeFileAtomicSync(file, JSON.stringify(stamped, null, "\t"), { allowInPlaceFallback: true });
		return stamped;
	}

	function deleteMission(id: string): boolean {
		if (!VALID_ID.test(id)) return false;
		const file = missionFile(id);
		try {
			fs.unlinkSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				removeLeftoverTemps(file);
				return false;
			}
			throw error;
		}
		removeLeftoverTemps(file);
		return true;
	}

	return {
		listMissions,
		getMission,
		saveMission,
		deleteMission,
	};
}

export const missionStore = createMissionStore();

export function listMissions(): MissionRecord[] {
	return missionStore.listMissions();
}

export function getMission(id: string): MissionRecord | null {
	return missionStore.getMission(id);
}

export function saveMission(record: MissionRecord): MissionRecord {
	return missionStore.saveMission(record);
}

export function deleteMission(id: string): boolean {
	return missionStore.deleteMission(id);
}
