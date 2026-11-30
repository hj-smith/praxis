import fs from "node:fs";
import path from "node:path";
import { SOURCE_ORGANIZATION_FILE } from "../../config.ts";
import { emptySourceOrganization, splitSourceOrganization } from "../core/source-organization.ts";
import type { SourceOrganizationStore } from "../core/ports.ts";
import { emit } from "../core/events.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists, StoreFileError } from "./read-file.ts";

function readDocument() {
	assertGraphFormat();
	const document = readJsonIfExists(SOURCE_ORGANIZATION_FILE);
	try { return splitSourceOrganization(document === undefined ? emptySourceOrganization() : document); }
	catch (error) { throw new StoreFileError(SOURCE_ORGANIZATION_FILE, (error as Error).message); }
}

export const sourceOrganizationStore: SourceOrganizationStore = {
	read() {
		return readDocument().organization;
	},
	write(state) {
		const { raw, organization, folderSlots } = readDocument();
		const remaining = new Map(state.folders.map((folder) => [folder.id, folder]));
		const folders = raw.folders.flatMap((folder, index) => {
			if (!folderSlots[index]) return [folder];
			const updated = remaining.get(folder.id);
			remaining.delete(folder.id);
			return updated === undefined ? [] : [updated];
		});
		const badPlacements = Object.entries(raw.placements).filter(([id]) => !Object.hasOwn(organization.placements, id));
		for (const [id] of badPlacements) {
			if (Object.hasOwn(state.placements, id)) throw new StoreFileError(SOURCE_ORGANIZATION_FILE, `资料 ${id} 的原归属条目读不了，不能覆盖。`);
		}
		const saved = {
			...raw,
			folders: [...folders, ...remaining.values()],
			placements: { ...Object.fromEntries(badPlacements), ...state.placements },
		};
		fs.mkdirSync(path.dirname(SOURCE_ORGANIZATION_FILE), { recursive: true });
		ensureGraphFormat();
		writeFileAtomicSync(SOURCE_ORGANIZATION_FILE, JSON.stringify(saved, null, "\t") + "\n");
		removeLeftoverTemps(SOURCE_ORGANIZATION_FILE); // crash leftovers could still place deleted sources
		emit("sources-changed", {});
	},
};
