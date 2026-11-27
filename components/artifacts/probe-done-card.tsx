"use client";
import { useI18n, useT } from "@/lib/i18n";

import { ClipboardCheckIcon } from "lucide-react";
import { parseProbeDoneInput, type ProbeDoneResult } from "@/src/core";

const HANDOFF_LABELS = {
	en: {
		misconceptions: "Misconceptions detected",
		assumptions: "Assumptions to verify",
	},
	"zh-CN": {
		misconceptions: "检测到的概念误区",
		assumptions: "待核验的前提假设",
	},
} as const;

/**
 * The probe conclusion card (docs/archive/probe-teach-split.md §2): renders the
 * prober's probe_done call. The INPUT is the learner assessment — strand by
 * strand, where his edge sits — and it belongs to the learner as much as to
 * the transcript: it streams live while the prober writes it and stays as
 * the handoff artifact. The OUTPUT is the seam's ack (ok) or the refusal
 * the prober retried on (rendered quiet and small — it is model-facing
 * bookkeeping, kept only for transcript honesty).
 *
 * The input preview is only trustworthy while the call is pending — an
 * input-available input cleared schema validation at the boundary, and a
 * mid-stream partial is guarded below. An output-error part's input was
 * REJECTED by validation and can be any shape (live crash: the model
 * stringified `assessment`); never render it.
 *
 * Deliberately plain v1: the proper assessment viewer design is deferred to
 * the UI wave; this card just guarantees the data is never invisible.
 */
export function ProbeDoneCard({ part }: { part: { input?: unknown; output?: unknown; state?: unknown } }) {
	const t = useT();
	const { locale } = useI18n();
	const copy = HANDOFF_LABELS[locale === "zh-CN" ? "zh-CN" : "en"];
	const output = part.output as ProbeDoneResult | undefined;
	const state = typeof part.state === "string" ? part.state : "";

	// Parse, don't cast (the seam rule, src/core/tool-parts.ts): the model
	// authored this input — it is consumer-trustworthy only if the SAME
	// schema the tool declared says so. The parse subsumes the old state
	// reasoning and shape guards: an errored call's stringified assessment,
	// a mid-stream partial — anything that doesn't parse falls to the
	// fallback branch. Output stays a cast: OUR execute authored it.
	const input = parseProbeDoneInput(part.input);

	// The assessment is the CALL's input (owner, context diet 2026-10-09):
	// the result's echo is gone — details is {ok:true} only, and the refusal
	// branch below still reads output.error.
	const assessment = input?.assessment;
	const strands = assessment && Array.isArray(assessment.strands) ? assessment.strands : null;
	const misconceptions = (assessment?.misconceptionsDetected ?? []).map((item) => item.trim()).filter(Boolean);
	const assumptions = (assessment?.assumptionsToVerify ?? []).map((item) => item.trim()).filter(Boolean);

	return (
		<div data-testid="probe-done-card" className="my-3 rounded-xl border bg-card/60 p-3">
			<div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				<ClipboardCheckIcon className="size-3.5 text-primary" />
				{t("graph.probe.concluded.your.assessment")}
			</div>
			{output && !output.ok ? (
				<p className="text-sm text-muted-foreground">{t("graph.the.prober.retried")} {output.error}</p>
			) : state === "output-error" ? (
				<p className="text-sm text-muted-foreground">
					{t("graph.the.assessment.was.malformed.the.prober.retried.with.a.corrected.one")}
				</p>
			) : strands ? (
				<div className="space-y-2">
					{strands.map((s, i) => (
						<div key={i} className="rounded-lg bg-background/60 px-3 py-2">
							<div className="text-sm font-medium">{s.strand}</div>
							<div className="mt-0.5 text-sm text-muted-foreground">{s.assessment}</div>
						</div>
					))}
					{misconceptions.length > 0 && (
						<div data-testid="probe-done-misconceptions" className="border-t border-border/70 px-1 pt-2">
							<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
								{copy.misconceptions}
							</div>
							<ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-foreground">
								{misconceptions.map((item, i) => (
									<li key={i}>{item}</li>
								))}
							</ul>
						</div>
					)}
					{assumptions.length > 0 && (
						<div data-testid="probe-done-assumptions" className="border-t border-border/70 px-1 pt-2">
							<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
								{copy.assumptions}
							</div>
							<ul className="mt-1 list-disc space-y-1 pl-4 text-sm text-muted-foreground">
								{assumptions.map((item, i) => (
									<li key={i}>{item}</li>
								))}
							</ul>
						</div>
					)}
					{assessment?.summary && (
						<p className="px-1 text-sm text-muted-foreground">{assessment.summary}</p>
					)}
				</div>
			) : (
				<p className="text-sm text-muted-foreground">{t("graph.writing.the.assessment")}</p>
			)}
		</div>
	);
}