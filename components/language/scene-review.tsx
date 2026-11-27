"use client";

import type { SceneState } from "@/src/core";
import { useSpeechLanguage } from "./language-context";
import { SceneRecap, type SceneConclusion } from "./scene-recap";
import { SceneVoicesProvider, useSceneVoices } from "./scene-voices";

export function SceneReview({ state, ...conclusion }: SceneConclusion & { state: SceneState }) {
	const lang = useSpeechLanguage(state.spec.opening.text);
	const { voices } = useSceneVoices(state.spec.cast, lang);
	return <SceneVoicesProvider cast={state.spec.cast} voices={voices}>
		<SceneRecap {...conclusion} learnerLines={state.lines.filter((line) => line.role === "learner").map((line) => line.text)} />
	</SceneVoicesProvider>;
}
