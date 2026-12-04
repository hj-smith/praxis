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

function parseMissionRecord(raw: Record<string, unknown>, expectedId?: string): MissionRecord | null {
	const { version, trashedAt, prunedOutCount, ...fields } = raw;
	const id = raw.id ?? expectedId;
	if (typeof id !== "string" || !VALID_ID.test(id) || (expectedId !== undefined && id !== expectedId)) return null;
	const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString();
	return {
		...fields,
		id,
		title: typeof raw.title === "string" ? raw.title : id,
		objective: typeof raw.objective === "string" ? raw.objective : "",
		deliverableType: isMissionDeliverableType(raw.deliverableType) ? raw.deliverableType : "technical_memo",
		createdAt,
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt,
		...(typeof trashedAt === "string" ? { trashedAt } : {}),
		sourceIds: Array.isArray(raw.sourceIds) ? raw.sourceIds.filter((s): s is string => typeof s === "string") : [],
		frontier: Array.isArray(raw.frontier) ? raw.frontier.filter(isFrontierItem) : [],
		draftMarkdown: typeof raw.draftMarkdown === "string" ? raw.draftMarkdown : "",
		...(typeof prunedOutCount === "number" ? { prunedOutCount } : {}),
		version: typeof version === "number" ? version : CURRENT_MISSION_VERSION,
	};
}

export interface MissionStore {
	listMissions(options?: { trashed?: boolean }): MissionRecord[];
	getMission(id: string): MissionRecord | null;
	saveMission(record: MissionRecord): MissionRecord;
	deleteMission(id: string): boolean;
	restoreMission(id: string): MissionRecord | null;
	purgeMission(id: string): boolean;
}

export function createMissionStore(customDir?: string): MissionStore {
	const dirOf = () => customDir ?? resolveDefaultMissionsDir();

	function missionFile(id: string): string {
		if (!VALID_ID.test(id)) {
			throw new Error(`Invalid mission id: ${id}`);
		}
		return path.join(dirOf(), `${id}.json`);
	}

	function readMission(id: string): { raw: Record<string, unknown>; record: MissionRecord } | null {
		if (!VALID_ID.test(id)) return null;
		const file = missionFile(id);
		const raw = readJsonIfExists(file);
		if (raw === undefined) return null;
		if (isRecord(raw)) {
			const record = parseMissionRecord(raw, id);
			if (record) return { raw, record };
		}
		throw new StoreFileError(file, "内容格式不对");
	}

	function getMission(id: string): MissionRecord | null {
		return readMission(id)?.record ?? null;
	}

	function listMissions({ trashed = false }: { trashed?: boolean } = {}): MissionRecord[] {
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
					return record && Boolean(record.trashedAt) === trashed ? [record] : [];
				} catch (error) {
					if (error instanceof StoreFileError) {
						console.warn(error.message);
						if (trashed) return [];
						const id = name.slice(0, -5);
						const placeholder = parseMissionRecord({ title: "无法读取：" + id, objective: error.reason }, id);
						return placeholder ? [placeholder] : [];
					}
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
			version: Math.max(typeof record.version === "number" ? record.version : CURRENT_MISSION_VERSION, CURRENT_MISSION_VERSION),
		};
		writeFileAtomicSync(file, JSON.stringify(stamped, null, "\t"));
		return stamped;
	}

	function deleteMission(id: string): boolean {
		const stored = readMission(id);
		if (!stored) return false;
		stored.raw.trashedAt = new Date().toISOString();
		writeFileAtomicSync(missionFile(id), JSON.stringify(stored.raw, null, "\t"));
		return true;
	}

	function restoreMission(id: string): MissionRecord | null {
		const stored = readMission(id);
		if (!stored) return null;
		delete stored.raw.trashedAt;
		delete stored.record.trashedAt;
		writeFileAtomicSync(missionFile(id), JSON.stringify(stored.raw, null, "\t"));
		return stored.record;
	}

	function purgeMission(id: string): boolean {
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
		restoreMission,
		purgeMission,
	};
}

export const missionStore = createMissionStore();

export function listMissions(options?: { trashed?: boolean }): MissionRecord[] {
	return missionStore.listMissions(options);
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

export function restoreMission(id: string): MissionRecord | null {
	return missionStore.restoreMission(id);
}

export function purgeMission(id: string): boolean {
	return missionStore.purgeMission(id);
}
