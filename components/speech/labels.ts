import { useMemo } from "react";
import { useT } from "@/lib/i18n";

export function useSpeechLabels() {
	const t = useT();
	return useMemo(() => ({
		play: t("lang.play"), stopPlayback: t("lang.stop"), loading: t("lang.loading"),
		record: t("lang.shadow"), stopRecording: t("lang.stopRecording"), cancelRecording: t("lang.cancelRecording"),
		requestingMicrophone: t("lang.microphoneWaiting"), recording: t("lang.recording"),
		processingRecording: t("lang.processing"), playbackFailed: t("lang.playbackFailed"),
		speechUnsupported: t("lang.speechUnsupported"), microphoneUnsupported: t("lang.microphoneUnsupported"),
		microphoneDenied: t("lang.microphoneDenied"), recordingFailed: t("lang.recordingFailed"),
		emptyRecording: t("lang.emptyRecording"), pitchTitle: t("lang.pitchTitle"),
		pitchDescription: t("lang.pitchDescription"), learner: t("lang.learner"), reference: t("lang.reference"),
		pitchEmpty: t("lang.pitchEmpty"), pitchTime: t("lang.pitchTime"), pitchFrequency: t("lang.pitchFrequency"),
	}), [t]);
}
