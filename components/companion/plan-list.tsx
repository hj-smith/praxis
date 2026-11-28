"use client";
import { useT, useI18n } from "@/lib/i18n";
import type { DailyPlan, PlanItemStatus } from "@/src/core";
import { companionAPI } from "./api";
export function PlanList({
  plan,
  spoken,
  busy,
  act,
}: {
  plan?: DailyPlan;
  spoken?: string;
  busy: boolean;
  act: (job: () => Promise<unknown>) => void;
}) {
  const t = useT();
  const { locale } = useI18n();

  return (
    <section className="space-y-4 border-t py-6">
      <h2 className="text-lg font-semibold">{t("companion.copy007")}</h2>
      <p className="text-sm text-muted-foreground">
        {(locale === "zh-CN" ? spoken : undefined) ?? t("companion.copy007")}
      </p>
      {plan?.items?.length ? (
        <ol className="divide-y">
          {[...plan.items]
            .sort((a, b) => a.order - b.order)
            .map((item) => (
              <li key={item.item_id} className="space-y-2 py-3">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="font-medium">{item.title}</span>
                  <span className="text-sm text-muted-foreground">
                    {
                      {
                        open: t("companion.copy009"),
                        done: t("companion.copy010"),
                        skipped: t("companion.copy011"),
                      }[item.status]
                    }
                  </span>
                </div>
                <p className="text-sm text-muted-foreground">{item.reason}</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      ["done", t("companion.copy012")],
                      ["skipped", t("companion.copy013")],
                      ["open", t("companion.copy014")],
                    ] as const
                  ).map(([status, label]) => (
                    <button
                      key={status}
                      className="lh-button"
                      disabled={busy || item.status === status}
                      onClick={() =>
                        act(() =>
                          companionAPI("/api/plan/items", {
                            date: plan.date,
                            item_id: item.item_id,
                            status: status as PlanItemStatus,
                          }),
                        )
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </li>
            ))}
        </ol>
      ) : (
        <p>
          {plan?.status === "building"
            ? t("companion.copy015")
            : t("companion.copy016")}
        </p>
      )}
      <button
        className="lh-button"
        disabled={busy}
        onClick={() => act(() => companionAPI("/api/plan/run", {}))}
      >
        {plan?.items?.length ? t("companion.copy017") : t("companion.copy018")}
      </button>
    </section>
  );
}
