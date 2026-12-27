"use client";
import Link from "next/link";
import { useT, useI18n } from "@/lib/i18n";
import { useState } from "react";
import type {
  CompanionItem,
  RecordInput,
  RecordResult,
  ReviewEnvelope,
} from "@/src/core";
import { MicrophoneInput } from "@/components/speech/microphone-input";
import { useSpeech } from "@/components/speech/use-speech";
import { Volume2 } from "lucide-react";
import { ReviewButton } from "@/components/review-button";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { companionAPI } from "./api";
type Assessment = {
  grade: RecordInput["grade"];
  outcome: RecordInput["outcome"];
  reason: string;
};

export function ReviewRound({ onRecorded }: { onRecorded?: () => void }) {
  const t = useT();
  const { locale } = useI18n();
  const speech = useSpeech();
  const grades = {
    again: t("companion.copy019"),
    hard: t("companion.copy020"),
    good: t("companion.copy021"),
    easy: t("companion.copy022"),
  } as const;

  const [queue, setQueue] = useState<{
    queue_token: string;
    items: CompanionItem[];
    excluded_active_count?: number;
  }>();
  const [index, setIndex] = useState(0),
    [answer, setAnswer] = useState(""),
    [hints, setHints] = useState(0);
  const [assessment, setAssessment] = useState<Assessment>(),
    [revealed, setRevealed] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [confidence, setConfidence] = useState<number>(),
    [miss, setMiss] = useState<RecordInput["miss_class"]>(null);
  const [eventId, setEventId] = useState(""),
    [started, setStarted] = useState(0),
    [saved, setSaved] = useState<ReviewEnvelope<RecordResult>>();
  const [voice, setVoice] = useState(false),
    [micBusy, setMicBusy] = useState(false);
  const item = queue?.items[index];
  const excludedActiveCount = queue?.excluded_active_count ?? 0;
  const reset = () => {
    setVoice(false);
    setMicBusy(false);
    setAnswer("");
    setHints(0);
    setAssessment(undefined);
    setRevealed(false);
    setConfidence(undefined);
    setMiss(null);
    setSaved(undefined);
    setError("");
    setEventId(crypto.randomUUID());
    setStarted(Date.now());
  };
  async function start(excludeActiveLessons = true) {
    setBusy(true);
    setError("");
    try {
      const result = await companionAPI<
        ReviewEnvelope<NonNullable<typeof queue>>
      >("/api/review/queue", {
        budget_minutes: 10,
        modality: "any",
        max_items: 10,
        exclude_active_lessons: excludeActiveLessons,
      });
      setQueue(result.data);
      setIndex(0);
      reset();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (!item || !queue) return;
    setBusy(true);
    setError("");
    try {
      setAssessment(
        await companionAPI<Assessment>("/api/review/grade", {
          queue_token: queue.queue_token,
          item_id: item.item_id,
          response_text: answer,
          locale,
          rung: `R${hints}`,
        }),
      );
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setRevealed(true);
      setBusy(false);
    }
  }
  async function save() {
    if (!item || !queue || !assessment) return;
    setBusy(true);
    setError("");
    try {
      if (saved) {
        const response = await fetch(`/api/review/companion/events/${encodeURIComponent(eventId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grade: assessment.grade, miss_class: miss }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.spoken);
        setSaved(result);
      } else {
        setSaved(await companionAPI<ReviewEnvelope<RecordResult>>("/api/review/events", {
          event_id: eventId,
          queue_token: queue.queue_token,
          item_id: item.item_id,
          response_text: answer,
          grade: assessment.grade,
          outcome: assessment.outcome,
          rung: `R${hints}`,
          miss_class: miss,
          ...(confidence === undefined
            ? {}
            : { stated_confidence: confidence }),
          latency_s: Math.min(86400, (Date.now() - started) / 1000),
          modality: voice ? "voice" : "text",
          occurred_at: new Date().toISOString(),
          client: "web",
        }));
      }
      onRecorded?.();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-4 border-t py-6">
      <h2 className="text-lg font-semibold">{t("companion.copy023")}</h2>
      <div className="flex flex-wrap items-center gap-2.5">
        <Link
          href="/review?budget=5"
          className="lh-button lh-button-primary"
          data-testid="today-quick-review-5"
        >
          {t("companion.quickReview5")}
        </Link>
        <Link
          href="/review?budget=15"
          className="lh-button"
          data-testid="today-quick-review-15"
        >
          {t("companion.quickReview15")}
        </Link>
        <Link
          href="/review?budget=30"
          className="lh-button"
          data-testid="today-quick-review-30"
        >
          {t("companion.quickReview30")}
        </Link>
        <button
          type="button"
          className="lh-button"
          disabled={busy}
          onClick={() => void start()}
        >
          {t("companion.copy024")}
        </button>
        <ReviewButton />
      </div>
      {queue && !item && (
        <div className="space-y-2">
          <p role="status">
            {excludedActiveCount > 0
              ? t("companion.activeLessonReviewSkipped", { n: excludedActiveCount })
              : queue.items.length ? t("companion.copy025") : t("companion.copy026")}
          </p>
          {excludedActiveCount > 0 && (
            <button type="button" className="lh-button" disabled={busy} onClick={() => void start(false)}>
              {t("companion.reviewAnyway")}
            </button>
          )}
        </div>
      )}
      {item && (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t("companion.copy027")}
            {index + 1} / {queue!.items.length} {t("companion.copy028")}
          </p>
          <div className="flex items-start gap-2 text-base" data-testid="review-prompt">
            <div className="min-w-0 flex-1 overflow-x-auto">
              <ToolContentResponse>{item.prompt_text}</ToolContentResponse>
            </div>
            {item.speak && (
              <button
                type="button"
                className="mt-0.5 inline-flex shrink-0 rounded p-1 text-muted-foreground hover:bg-accent"
                aria-label={t("words.listen")}
                onClick={() => void speech.speak(item.speak!.text, { lang: item.speak!.lang })}
              >
                <Volume2 className="size-4" />
              </button>
            )}
          </div>
          {Array.from({ length: hints }, (_, i) => (
            <div key={i} className="space-y-1 text-sm" data-testid={`review-hint-${i + 1}`}>
              <p className="font-medium text-muted-foreground">
                {t("companion.copy029")}
                {i + 1}：
              </p>
              <ToolContentResponse>
                {item.hints[`R${i + 1}` as keyof CompanionItem["hints"]]}
              </ToolContentResponse>
            </div>
          ))}
          {!revealed && (
            <>
              <label htmlFor="review-answer" className="block">
                {t("companion.copy030")}
              </label>
              <textarea
                id="review-answer"
                className="lh-field min-h-32 w-full"
                value={answer}
                disabled={busy}
                onChange={(event) => setAnswer(event.target.value)}
              />
              <MicrophoneInput
                key={eventId}
                lang={locale}
                context={item.prompt_text}
                analyse
                disabled={busy}
                onBusyChange={setMicBusy}
                onTranscript={(result) => {
                  setAnswer(result.transcript);
                  setVoice(true);
                }}
              />
              <label className="block text-sm">
                {t("companion.copy031")}
                {confidence === undefined
                  ? t("companion.copy032")
                  : `${confidence}%`}
                <input
                  aria-label={t("companion.copy033")}
                  className="mt-2 block w-full"
                  type="range"
                  min="0"
                  max="100"
                  value={confidence ?? 50}
                  onChange={(event) =>
                    setConfidence(Number(event.target.value))
                  }
                  disabled={busy}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  className="lh-button"
                  disabled={busy || micBusy || hints >= 3}
                  onClick={() => setHints(hints + 1)}
                >
                  {t("companion.copy034")}
                </button>
                <button
                  className="lh-button lh-button-primary"
                  disabled={busy || micBusy || !answer.trim()}
                  onClick={submit}
                >
                  {busy ? t("companion.copy035") : t("companion.copy036")}
                </button>
                <button
                  className="lh-button"
                  disabled={busy || micBusy}
                  onClick={() => {
                    setAssessment({
                      grade: "again",
                      outcome: "surrendered",
                      reason: t("companion.copy037"),
                    });
                    setRevealed(true);
                  }}
                >
                  {t("companion.copy038")}
                </button>
              </div>
            </>
          )}
          {revealed && (
            <>
              <div className="space-y-2 break-words" data-testid="review-expected">
                <h3 className="font-medium">{t("companion.copy039")}</h3>
                <div className="overflow-x-auto">
                  <ToolContentResponse>{item.expected}</ToolContentResponse>
                </div>
                {item.rubric.length > 0 && (
                  <ul className="list-disc space-y-1 pl-5">
                    {item.rubric.map((point, i) => (
                      <li key={i}>
                        <ToolContentResponse>{point}</ToolContentResponse>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div role="status" data-testid="review-assessment-reason">
                <ToolContentResponse>
                  {assessment?.reason ?? t("companion.copy040")}
                </ToolContentResponse>
              </div>
              <div className="flex flex-wrap gap-2">
                {Object.entries(grades).map(([grade, label]) => (
                  <button
                    key={grade}
                    className={`lh-button ${assessment?.grade === grade ? "lh-button-primary" : ""}`}
                    aria-pressed={assessment?.grade === grade}
                    disabled={busy}
                    onClick={() =>
                      setAssessment({
                        grade: grade as RecordInput["grade"],
                        outcome:
                          grade === "again"
                            ? "movedOn"
                            : hints
                              ? "solvedWithHints"
                              : "solved",
                        reason: t("companion.copy041"),
                      })
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="block">
                {t("companion.copy042")}
                <select
                  className="lh-field ml-2 max-w-full"
                  disabled={busy}
                  value={miss ?? ""}
                  onChange={(event) =>
                    setMiss(
                      (event.target.value || null) as RecordInput["miss_class"],
                    )
                  }
                >
                  <option value="">{t("companion.copy043")}</option>
                  <option value="discrimination">
                    {t("companion.copy044")}
                  </option>
                  <option value="cue">{t("companion.copy045")}</option>
                  <option value="execution">{t("companion.copy046")}</option>
                  <option value="careless">{t("companion.copy047")}</option>
                  <option value="structural">{t("companion.copy048")}</option>
                </select>
              </label>
              <button
                className="lh-button lh-button-primary"
                disabled={busy || !assessment}
                onClick={save}
              >
                {busy ? t("companion.copy049") : saved ? t("companion.saveCorrection") : t("companion.copy050")}
              </button>
            </>
          )}
          {saved && (
            <div role="status" className="space-y-3">
              <p>
                {t(
                  saved.data.routing === "needsTeaching"
                    ? "companion.needsTeaching"
                    : saved.data.routing === "confusion"
                      ? "companion.confusion"
                      : "companion.recorded",
                )}
                {saved.data.next_due && (
                  <> {t("companion.copy051")} {new Date(saved.data.next_due).toLocaleString(locale)}</>
                )}
              </p>
              <button
                className="lh-button"
                disabled={busy}
                onClick={() => {
                  setIndex(index + 1);
                  reset();
                }}
              >
                {t("companion.copy052")}
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
