"use client";

import { ToolContentResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";

export interface PracticeProblemInput {
	statement: string;
	mode?: string;
	steps?: Array<{ move: string; why: string; hidden?: boolean }>;
	explainStep?: number;
}

export function PracticeBridgeSteps({ input }: { input: Partial<PracticeProblemInput> }) {
	const t = useT();
	if ((input.mode !== "worked" && input.mode !== "completion") || !input.steps?.length) return null;

	return (
		<div data-testid="practice-bridge-steps" className="mt-4 border-t pt-3">
			<h3 className="mb-2 text-sm font-medium">{t(input.mode === "worked" ? "lang.bridge.worked" : "lang.bridge.completion")}</h3>
			<ol className="list-none divide-y p-0">
				{input.steps.map((step, index) => {
					const number = index + 1;
					const hidden = input.mode === "completion" && step.hidden === true;
					const explain = input.explainStep === number;
					return (
						<li
							key={index}
							data-step={number}
							aria-current={explain ? "step" : undefined}
							className={cn("min-w-0 break-words px-3 py-3", explain && "bg-primary/10")}
						>
							<div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-medium">
								<span>{t("lang.bridge.step", { n: number })}</span>
								{explain && <span>{t("lang.bridge.explainStep")}</span>}
							</div>
							{hidden ? (
								<div className="border border-dashed border-border px-3 py-2 text-sm">
									<p className="font-medium">{t("lang.bridge.yourTurn")}</p>
									<p className="mt-1 text-muted-foreground">{t("lang.bridge.completePrompt")}</p>
								</div>
							) : (
								<>
									<div className="lh-prose text-[15px]">
										<ToolContentResponse>{step.move}</ToolContentResponse>
									</div>
									<div className="mt-2 text-sm">
										<p className="mb-0.5 font-medium">{t("lang.bridge.why")}</p>
										<ToolContentResponse>{step.why}</ToolContentResponse>
									</div>
									{explain && <p className="mt-2 text-sm font-medium">{t("lang.bridge.explainPrompt", { n: number })}</p>}
								</>
							)}
						</li>
					);
				})}
			</ol>
		</div>
	);
}
