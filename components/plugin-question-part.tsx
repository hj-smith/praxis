"use client";
import { useT } from "@/lib/i18n";


import type { LhViewPart } from "@/src/core";
import { readPluginQuestionAnswer, readPluginQuestionCancellation } from "@/src/core";
import { usePlugins } from "./plugins";
import { SubmittedImages } from "./submitted-images";
import { PluginQuestionAnswered } from "./plugin-question-slots";

/** Visibility boundary precedes all generic tool/input/error rendering. */
export function PluginQuestionPart({ part, chatId }: { part: LhViewPart; chatId: string }) {
	const t = useT();
	const { snapshot: plugins } = usePlugins();
	const annotation = part.pluginQuestion;
	if (!annotation) return null;
	if (annotation.status === "posed") {
		const snapshot = annotation.snapshot;
		const answer = readPluginQuestionAnswer(part.result?.details ?? part.output, snapshot);
		if (answer) {
			const registration = plugins.questionRenderers?.find(entry => entry.pluginId === snapshot.pluginId && entry.renderer.id === snapshot.typeId && entry.renderer.supportedContractVersions.includes(snapshot.contractVersion));
			return <>
				<PluginQuestionAnswered snapshot={snapshot} answer={answer} chatId={chatId} registration={registration} />
				<SubmittedImages images={answer.images?.answer} />
			</>;
		}
		const cancellation = readPluginQuestionCancellation(part.result?.details ?? part.output, snapshot);
		if (cancellation) return <p className="py-1 text-xs text-muted-foreground">{t("upstream.pluginQuestionDismissed")}</p>;
	}
	if (part.state === "output-error" && part.errorText) return <p role="status" className="whitespace-pre-wrap py-1 text-xs text-muted-foreground">{part.errorText}</p>;
	return <p role="status" className="py-1 text-xs text-muted-foreground">{annotation.status === "unreadable" || part.state === "output-error" ? t("upstream.pluginQuestionUnavailable") : t("upstream.pluginQuestionPreparing")}</p>;
}
