"use client";

import { ToolContentResponse } from "@/components/ai-elements/message";
import { useT } from "@/lib/i18n";

export interface SceneConclusion {
	verdict: string;
	modelSolution: string;
}

export function SceneRecap({ verdict, modelSolution, learnerLines = [] }: SceneConclusion & {
	learnerLines?: readonly string[];
}) {
	const t = useT();
	return (
		<section data-testid="scene-recap" className="space-y-5 rounded-xl border bg-card p-4 text-foreground sm:p-5">
			<h2 className="text-base font-semibold">{t("lang.scene.review")}</h2>
			<div>
				<h3 className="mb-1 text-sm font-medium text-muted-foreground">{t("lang.scene.verdict")}</h3>
				<div className="lh-prose text-[15px] leading-relaxed"><ToolContentResponse>{verdict}</ToolContentResponse></div>
			</div>
			{modelSolution && (
				<div className="border-t pt-4">
					<h3 className="mb-2 text-sm font-medium">{t("lang.scene.modelDialogue")}</h3>
					<div className="lh-prose text-[15px]"><ToolContentResponse>{modelSolution}</ToolContentResponse></div>
				</div>
			)}
			{learnerLines.length > 0 && (
				<div className="border-t pt-4">
					<h3 className="mb-3 text-sm font-medium">{t("lang.scene.original")}</h3>
					<ol data-testid="scene-original-lines" className="space-y-3">
						{learnerLines.map((text, index) => (
							<li key={index} className="border-l-2 border-primary/40 pl-3 text-sm leading-relaxed">
								<p className="whitespace-pre-wrap break-words">{text}</p>
							</li>
						))}
					</ol>
				</div>
			)}
		</section>
	);
}
