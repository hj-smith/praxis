"use client";
import { useT, useI18n } from "@/lib/i18n";
import Link from "next/link";
export interface Wrapup {
  spoken: string;
  data: {
    reviews_today: { count: number; again: number };
    due_now: number;
    due_reviews_now?: number;
    due_new_now?: number;
    later_today_reviews?: number;
  };
}
export interface Weekly {
  spoken: string;
  data: {
    on_time: {
      rate: number | null;
      target: number;
      on_time?: number;
      total?: number;
      late?: number;
      missed?: number;
    };
    calibration: { items: { prop_id: string; title: string }[] };
  };
}
export function WrapupCards({
  wrapup,
  weekly,
}: {
  wrapup?: Wrapup;
  weekly?: Weekly;
}) {
  const t = useT();
  const { locale } = useI18n();
  const zh = locale === "zh-CN";
  const hasDueBreakdown =
    wrapup?.data.due_reviews_now !== undefined && wrapup?.data.due_new_now !== undefined;
  const onTimeTotal =
    weekly?.data.on_time.total ??
    (weekly?.data.on_time.on_time !== undefined &&
    weekly?.data.on_time.late !== undefined &&
    weekly?.data.on_time.missed !== undefined
      ? weekly.data.on_time.on_time + weekly.data.on_time.late + weekly.data.on_time.missed
      : undefined);

  return (
    <div className="grid gap-6 border-t py-6 sm:grid-cols-2">
      {" "}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">{t("companion.copy053")}</h2>
        <p className="whitespace-pre-wrap text-sm leading-relaxed">
          {zh
            ? (wrapup?.spoken ?? t("companion.copy054"))
            : t("companion.copy053")}
        </p>
        {wrapup && (
          <p className="text-sm text-muted-foreground">
            {t("companion.copy055")}
            {wrapup.data.reviews_today.count} {t("companion.copy056")}
            {wrapup.data.reviews_today.again} {t("companion.copy057")}
            {wrapup.data.due_now} {t("companion.copy058")}
            {hasDueBreakdown && (
              <span>
                {zh
                  ? `（已学 ${wrapup.data.due_reviews_now} · 新学 ${wrapup.data.due_new_now}${wrapup.data.later_today_reviews ? ` · 稍后 +${wrapup.data.later_today_reviews}` : ""}）`
                  : ` (${wrapup.data.due_reviews_now} review · ${wrapup.data.due_new_now} new)`}
              </span>
            )}
          </p>
        )}
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">{t("companion.copy059")}</h2>
        <p className="whitespace-pre-wrap text-sm leading-relaxed">
          {zh
            ? (weekly?.spoken ?? t("companion.copy054"))
            : t("companion.copy059")}
        </p>
        {weekly && (
          <>
            <p className="text-sm">
              {t("companion.copy060")}
              {weekly.data.on_time.rate === null
                ? t("companion.copy061")
                : `${Math.round(weekly.data.on_time.rate * 100)}%`}
              {weekly.data.on_time.rate !== null && onTimeTotal !== undefined && weekly.data.on_time.on_time !== undefined && (
                <span className="text-muted-foreground">
                  {zh
                    ? `（应复习 ${onTimeTotal} 次，按时 ${weekly.data.on_time.on_time} 次）`
                    : ` (${weekly.data.on_time.on_time}/${onTimeTotal})`}
                </span>
              )}{" "}
              {t("companion.copy062")}
            </p>
            <ul className="space-y-2">
              {weekly.data.calibration.items.map((item) => (
                <li key={item.prop_id}>
                  <Link
                    className="text-sm text-primary underline underline-offset-4"
                    href={`/?node=${encodeURIComponent(item.prop_id)}`}
                  >
                    {item.title}
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}
