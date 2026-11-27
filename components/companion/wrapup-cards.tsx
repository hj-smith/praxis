"use client";
import { useT, useI18n } from "@/lib/i18n";
import Link from "next/link";
export interface Wrapup {
  spoken: string;
  data: { reviews_today: { count: number; again: number }; due_now: number };
}
export interface Weekly {
  spoken: string;
  data: {
    on_time: { rate: number | null; target: number };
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

  return (
    <div className="grid gap-6 border-t py-6 sm:grid-cols-2">
      {" "}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">{t("companion.copy053")}</h2>
        <p className="whitespace-pre-wrap text-sm leading-relaxed">
          {locale === "zh-CN"
            ? (wrapup?.spoken ?? t("companion.copy054"))
            : t("companion.copy053")}
        </p>
        {wrapup && (
          <p className="text-sm text-muted-foreground">
            {t("companion.copy055")}
            {wrapup.data.reviews_today.count} {t("companion.copy056")}
            {wrapup.data.reviews_today.again} {t("companion.copy057")}
            {wrapup.data.due_now} {t("companion.copy058")}
          </p>
        )}
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">{t("companion.copy059")}</h2>
        <p className="whitespace-pre-wrap text-sm leading-relaxed">
          {locale === "zh-CN"
            ? (weekly?.spoken ?? t("companion.copy054"))
            : t("companion.copy059")}
        </p>
        {weekly && (
          <>
            <p className="text-sm">
              {t("companion.copy060")}
              {weekly.data.on_time.rate === null
                ? t("companion.copy061")
                : `${Math.round(weekly.data.on_time.rate * 100)}%`}{" "}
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
