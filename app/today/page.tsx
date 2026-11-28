"use client";
import { useT } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { ReviewRound } from "@/components/companion/review-round";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { DailyPlan } from "@/src/core";
import { companionAPI } from "@/components/companion/api";
import { PlanList } from "@/components/companion/plan-list";
import { WordsEntry } from "@/components/companion/words-entry";
import {
  WrapupCards,
  type Wrapup,
  type Weekly,
} from "@/components/companion/wrapup-cards";
export default function TodayPage() {
  const t = useT();

  const [plan, setPlan] = useState<{ spoken: string; data: DailyPlan }>(),
    [wrapup, setWrapup] = useState<Wrapup>(),
    [weekly, setWeekly] = useState<Weekly>();
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [scheduled, setScheduled] = useState<number>();
  const refresh = useCallback(async () => {
    const results = await Promise.allSettled([
      companionAPI<{ spoken: string; data: DailyPlan }>("/api/plan"),
      companionAPI<Wrapup>("/api/plan/wrapup"),
      companionAPI<Weekly>("/api/review/weekly"),
      companionAPI<{ stats: { scheduled: number } }>("/api/review"),
    ]);
    if (results[0].status === "fulfilled") setPlan(results[0].value);
    if (results[1].status === "fulfilled") setWrapup(results[1].value);
    if (results[2].status === "fulfilled") setWeekly(results[2].value);
    if (results[3].status === "fulfilled") setScheduled(results[3].value.stats.scheduled);
    setError(
      results.some((result) => result.status === "rejected")
        ? t("companion.copy000")
        : "",
    );
  }, [t]);
  useEffect(() => {
    void refresh();
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [refresh]);
  useEffect(() => {
    if (plan?.data.status !== "building") return;
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [plan?.data.status, refresh]);
  const act = async (job: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await job();
      await refresh();
    } catch {
      setError(t("companion.requestFailed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-dvh min-w-0 flex-col">
      <TopBar>
        <span>{t("companion.copy001")}</span>
      </TopBar>
      <main className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto px-5 py-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold">{t("companion.copy002")}</h1>
          <button className="lh-button" onClick={() => void refresh()}>
            {t("companion.copy003")}
          </button>
        </div>
        {error && (
          <p role="alert" className="my-3 text-destructive">
            {error}
          </p>
        )}
        <ReviewRound onRecorded={() => void refresh()} />
        <WordsEntry />
        <WrapupCards wrapup={wrapup} weekly={weekly} />
        <PlanList
          plan={plan?.data}
          spoken={plan?.spoken}
          busy={busy}
          act={(job) => void act(job)}
        />
        <nav className="flex flex-wrap gap-4 border-t py-6">
          <Link
            href="/progress"
            className="text-primary underline underline-offset-4"
          >
            {t("companion.copy004")}
          </Link>
          <Link href="/" className="text-primary underline underline-offset-4">
            {t("companion.copy005")}
          </Link>
          {wrapup && (
            <span className="text-sm text-muted-foreground">
              {wrapup.data.due_now} {t("companion.copy006")}
            </span>
          )}
        </nav>
      {scheduled !== undefined && <p className="pb-6 text-sm text-muted-foreground">{t("companion.scheduled", { n: scheduled })}</p>}
      </main>
    </div>
  );
}
