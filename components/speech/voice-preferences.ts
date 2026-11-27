"use client";

/**
 * Which voice reads what. Per-device choices (localStorage), like the audio
 * devices: the voice library itself lives with the local speech service.
 *
 *   default voice   examples in lessons and answers; "" = the service's default
 *   scene voices    "fast" (Kokoro, about 2 s a line) or "natural" (VoxCPM2
 *                   designed voices, slower, needs the GPU model loaded)
 */

const DEFAULT_KEY = "lh.voice.default";
const SCENE_KEY = "lh.voice.scene";

function read(key: string): string {
	try {
		return window.localStorage.getItem(key) ?? "";
	} catch {
		return "";
	}
}

function write(key: string, value: string) {
	try {
		if (value) window.localStorage.setItem(key, value);
		else window.localStorage.removeItem(key);
	} catch {
		/* private window: holds for this page only */
	}
}

export const defaultVoice = () => read(DEFAULT_KEY);
export const setDefaultVoice = (voiceId: string) => write(DEFAULT_KEY, voiceId);

export type SceneVoiceQuality = "fast" | "natural";
export const sceneVoiceQuality = (): SceneVoiceQuality => (read(SCENE_KEY) === "natural" ? "natural" : "fast");
export const setSceneVoiceQuality = (quality: SceneVoiceQuality) => write(SCENE_KEY, quality === "natural" ? quality : "");
