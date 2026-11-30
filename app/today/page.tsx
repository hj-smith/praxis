"use client";
import { useI18n, useT } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { ReviewRound } from "@/components/companion/review-round";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { PURGED_PLAN_ITEM, type DailyPlan, type PlanItem } from "@/src/core/daily-plan";
import type { InboxOrganizationErrors } from "@/src/core/capture";
import { requestTodayData } from "@/components/today-panel";
import { Input } from "@/components/ui/input";
import { WordsEntry } from "@/components/companion/words-entry";
import {
  WrapupCards,
  type Wrapup,
  type Weekly,
} from "@/components/companion/wrapup-cards";
type PlanView = DailyPlan & { organization_errors?: InboxOrganizationErrors };

export default function TodayPage() {
  const t = useT();

  const [plan, setPlan] = useState<{ spoken: string; data: PlanView }>(),
    [wrapup, setWrapup] = useState<Wrapup>(),
    [weekly, setWeekly] = useState<Weekly>();
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [scheduled, setScheduled] = useState<number>();
  const latestRefresh = useRef(0);
  const refresh = useCallback(async () => {
    const ticket = ++latestRefresh.current;
    const results = await Promise.allSettled([
      requestTodayData<{ spoken: string; data: PlanView }>("/api/plan?include_trashed=1"),
      requestTodayData<Wrapup>("/api/plan/wrapup"),
      requestTodayData<Weekly>("/api/review/weekly"),
      requestTodayData<{ stats: { scheduled: number } }>("/api/review"),
    ]);
    if (ticket !== latestRefresh.current) return;
    if (results[0].status === "fulfilled") setPlan(results[0].value);
    if (results[1].status === "fulfilled") setWrapup(results[1].value);
    if (results[2].status === "fulfilled") setWeekly(results[2].value);
    if (results[3].status === "fulfilled") setScheduled(results[3].value.stats.scheduled);
    setError([...new Set(results.flatMap(result => result.status === "rejected"
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []))].join(" · "));
  }, []);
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
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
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
          <p role="alert" className="my-3 break-words text-destructive">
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
          act={act}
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

type PlanAction = { action: "create" | "edit"; title: string }
  | { action: "trash" | "restore" | "purge" }
  | { status: PlanItem["status"] };

function PlanList({ plan, spoken, busy, act }: {
  plan?: PlanView;
  spoken?: string;
  busy: boolean;
  act: (job: () => Promise<unknown>) => Promise<boolean>;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [editing, setEditing] = useState<string | null>(null);
  const items = [...(plan?.items ?? [])].sort((a, b) => a.order - b.order);
  const active = items.filter(item => !item.trashedAt);
  const trashed = items.filter(item => item.trashedAt && item.trashedAt !== PURGED_PLAN_ITEM);
  const update = (action: PlanAction, item?: PlanItem) => act(() => requestTodayData("/api/plan/items", {
    date: plan?.date, item_id: item?.item_id, ...action,
  }));
  const itemTitle = (item: PlanItem) => (item.edited_title ?? item.title).trim() || t("companion.planUntitled");
  const statusLabels = {
    open: t("companion.copy009"), done: t("companion.copy010"), skipped: t("companion.copy011"),
  };

  return (
    <section className="space-y-4 border-t py-6">
      <h2 className="text-lg font-semibold">{t("companion.copy007")}</h2>
      {locale === "zh-CN" && spoken && <p className="text-sm text-muted-foreground">{spoken}</p>}
      {plan?.error && <p role="alert" className="break-words text-sm text-destructive">{t("companion.planFailed", { reason: plan.error })}</p>}
      {plan?.organization_errors?.embed && <p role="alert" className="whitespace-pre-wrap break-words text-sm text-destructive">{t("companion.inboxEmbedFailed", { reason: plan.organization_errors.embed })}</p>}
      {plan?.organization_errors?.recall && <p role="alert" className="whitespace-pre-wrap break-words text-sm text-destructive">{t("companion.inboxRecallFailed", { reason: plan.organization_errors.recall })}</p>}
      {active.length ? (
        <ol className="divide-y">
          {active.map(item => (
            <li key={item.item_id} className="space-y-2 py-3">
              <div className="flex flex-wrap justify-between gap-2">
                <span className="min-w-0 break-words font-medium">{itemTitle(item)}</span>
                <span className="text-sm text-muted-foreground">{statusLabels[item.status]}</span>
              </div>
              {item.reason && <p className="text-sm text-muted-foreground">{item.reason}</p>}
              {editing === item.item_id ? (
                <PlanTitleForm
                  initial={item.edited_title ?? item.title}
                  busy={busy}
                  close={() => setEditing(null)}
                  save={title => update({ action: "edit", title }, item)}
                />
              ) : (
                <div className="flex flex-wrap gap-2">
                  {([
                    ["done", t("companion.copy012")],
                    ["skipped", t("companion.copy013")],
                    ["open", t("companion.copy014")],
                  ] as const).map(([status, label]) => (
                    <button type="button" key={status} className="lh-button" disabled={busy || item.status === status}
                      onClick={() => void update({ status }, item)}>{label}</button>
                  ))}
                  <button type="button" className="lh-button" disabled={busy} onClick={() => setEditing(item.item_id)}>{t("companion.planEdit")}</button>
                  <button type="button" className="lh-button" disabled={busy} onClick={() => void update({ action: "trash" }, item)}>{t("companion.planTrash")}</button>
                </div>
              )}
            </li>
          ))}
        </ol>
      ) : plan?.status === "building" ? (
        <p>{t("companion.copy015")}</p>
      ) : plan && !plan.error && <p>{t("companion.copy016")}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="lh-button" disabled={busy} onClick={() => setEditing("new")}>
          {t("companion.planAdd")}
        </button>
        <button type="button" className="lh-button" disabled={busy}
          onClick={() => void act(() => requestTodayData("/api/plan/run", { date: plan?.date }))}>
          {active.length ? t("companion.copy017") : t("companion.copy018")}
        </button>
      </div>
      {editing === "new" && <PlanTitleForm busy={busy} close={() => setEditing(null)} save={title => update({ action: "create", title })} />}
      {trashed.length > 0 && (
        <details className="border-t pt-3">
          <summary className="cursor-pointer text-sm font-medium">{t("companion.planDeleted", { n: trashed.length })}</summary>
          <ul className="mt-2 divide-y">
            {trashed.map(item => (
              <li key={item.item_id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="min-w-0 break-words">{itemTitle(item)}</span>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="lh-button" disabled={busy} onClick={() => void update({ action: "restore" }, item)}>{t("companion.planRestore")}</button>
                  <button type="button" className="lh-button" disabled={busy} onClick={() => {
                    if (window.confirm(t("companion.planPurgeConfirm"))) void update({ action: "purge" }, item);
                  }}>{t("companion.planPurge")}</button>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function PlanTitleForm({ initial = "", busy, save, close }: {
  initial?: string;
  busy: boolean;
  save: (title: string) => Promise<boolean>;
  close: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(initial);
  const label = t("companion.planTitle");
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={async event => {
      event.preventDefault();
      if (await save(title)) close();
    }}>
      <Input className="min-w-40 flex-1" aria-label={label} placeholder={label} value={title} onChange={event => setTitle(event.target.value)} />
      <button type="submit" className="lh-button" disabled={busy}>{t("companion.planSave")}</button>
      <button type="button" className="lh-button" disabled={busy} onClick={close}>{t("companion.planCancel")}</button>
    </form>
  );
}
