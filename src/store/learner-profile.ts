import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { defaultLearnerProfile, type LearnerProfile } from "../core/learner-profile.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

const PROFILE_FILE = path.join(PATHS.data, "profile.json");

export function readLearnerProfile(): LearnerProfile {
	let text: string;
	try {
		text = fs.readFileSync(PROFILE_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultLearnerProfile();
		throw error;
	}
	return JSON.parse(text) as LearnerProfile;
}

export function writeLearnerProfile(profile: LearnerProfile): void {
	fs.mkdirSync(PATHS.data, { recursive: true });
	writeFileAtomicSync(PROFILE_FILE, JSON.stringify(profile, null, "\t") + "\n");
}
