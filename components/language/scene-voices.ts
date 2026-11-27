"use client";

import { createContext, createElement, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { SceneCastMember } from "@/src/core";
import type { SpeechVoice } from "@/components/speech/types";
import { sceneVoiceQuality, type SceneVoiceQuality } from "@/components/speech/voice-preferences";

export const SceneVoicesContext = createContext<Readonly<Record<string, string | undefined>>>({});

export function SceneVoicesProvider({ cast, voices, children }: {
	cast: readonly SceneCastMember[];
	voices: Readonly<Record<string, string | undefined>>;
	children: ReactNode;
}) {
	const value = useMemo(() => Object.fromEntries(cast.flatMap((member) => [
		[member.id, voices[member.id]],
		[member.name, voices[member.id]],
	])), [cast, voices]);
	return createElement(SceneVoicesContext.Provider, { value }, children);
}

export function useSceneVoice(speaker?: string): string | undefined {
	const voices = useContext(SceneVoicesContext);
	return speaker ? voices[speaker] : undefined;
}

export function useSceneVoices(cast: readonly SceneCastMember[], lang: string) {
	const [voices, setVoices] = useState<SpeechVoice[] | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		void fetch("/api/speech/voices", { signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error("Voice list unavailable");
				setVoices(await response.json() as SpeechVoice[]);
			})
			.catch(() => {
				if (controller.signal.aborted) return;
				// An unavailable voice list uses the speech service's default voice.
				setVoices([]);
			});
		return () => controller.abort();
	}, []);
	return {
		voices: useMemo(() => assignSceneVoices(cast, voices ?? [], lang, sceneVoiceQuality()), [cast, voices, lang]),
		ready: voices !== null,
	};
}

function voiceGender(voice: SpeechVoice): "f" | "m" | undefined {
	const description = `${voice.id} ${voice.description}`.toLowerCase();
	if (/female|woman|feminine|女|^[a-z]f_/.test(description)) return "f";
	if (/\bmale\b|\bman\b|masculine|男|^[a-z]m_/.test(description)) return "m";
}

/** Cast order chooses distinct voices; sorting makes service response order irrelevant. */
export function assignSceneVoices(
	cast: readonly SceneCastMember[],
	voices: readonly SpeechVoice[],
	lang: string,
	quality: SceneVoiceQuality = "fast",
): Record<string, string | undefined> {
	const base = lang.toLowerCase().split("-")[0];
	const preferVox = quality === "natural";
	const matching = voices
		.filter((voice) => !voice.custom && voice.lang.some((tag) => tag.toLowerCase().split("-")[0] === base))
		.sort((a, b) => {
			const rank = (voice: SpeechVoice) => Number((voice.engine === "kokoro") === preferVox);
			return rank(a) - rank(b) || a.id.localeCompare(b.id);
		});
	const assigned: Record<string, string | undefined> = {};
	const used = new Set(cast.flatMap((member) => member.voice ? [member.voice] : []));
	for (const member of cast) {
		if (member.voice) {
			assigned[member.id] = member.voice;
			continue;
		}
		const gendered = member.gender ? matching.filter((voice) => voiceGender(voice) === member.gender) : matching;
		const voice = gendered.find((candidate) => !used.has(candidate.id))
			?? matching.find((candidate) => !used.has(candidate.id))
			?? gendered[0]
			?? matching[0];
		assigned[member.id] = voice?.id;
		if (voice) used.add(voice.id);
	}
	return assigned;
}
