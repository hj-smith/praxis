"use client";
/** The word notebook's door on the Companion page (ZX-07). */
import { useEffect, useState } from "react";
import Link from "next/link";
import { BookOpen } from "lucide-react";
import { useT } from "@/lib/i18n";

export function WordsEntry() {
	const t = useT();
	const [counts, setCounts] = useState<{ n: number; due: number }>();
	useEffect(() => {
		void fetch("/api/language/notebook").then((r) => r.json()).then((body: { entries: { deletedAt?: string }[]; dueToday: number }) =>
			setCounts({ n: body.entries.filter((e) => !e.deletedAt).length, due: body.dueToday }));
	}, []);
	return (
		<Link href="/words" data-testid="words-entry" className="mt-4 flex items-center gap-3 rounded-lg border px-4 py-3 hover:bg-accent">
			<BookOpen className="size-5 text-primary" />
			<span className="font-medium">{t("words.entryTitle")}</span>
			{counts && <span className="text-sm text-muted-foreground">{t("words.entryBody", { n: counts.n, due: counts.due })}</span>}
		</Link>
	);
}
