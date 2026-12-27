"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DumbbellIcon } from "lucide-react";
import { BrailleSpinner } from "@/components/braille-spinner";
import { stashOpeningPrompt } from "@/components/opening-prompt";
import { createT, useI18n, useT, type Locale, type T, type TranslationKey } from "@/lib/i18n";

const serverErrorKeys: Record<string, TranslationKey> = {
	"Invalid lesson ID. Open a lesson and try again.": "lang.bridge.invalidLesson",
	"This lesson no longer exists. Open another lesson and try again.": "lang.bridge.missingLesson",
	"Open a teaching lesson to practice its content.": "lang.bridge.teachingOnly",
	"Couldn’t create practice for this lesson. Please try again.": "lang.bridge.failed",
};

interface PracticeTarget { id: string; openingPrompt: string }

export class PracticeBridgeStarter {
	private created?: PracticeTarget;

	async start(chatId: string, fetchLike: typeof fetch, locale: Locale = "en", t: T = createT(locale)): Promise<string> {
		if (!this.created) {
			const response = await fetchLike(`/api/chats/${encodeURIComponent(chatId)}/practice-bridge`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ locale }),
			}).catch(() => { throw new Error(t("lang.bridge.failed")); });
			const body = await response.json().catch(() => ({})) as Partial<PracticeTarget> & { error?: string };
			if (!response.ok) throw new Error(t(body.error ? serverErrorKeys[body.error] ?? "lang.bridge.failed" : "lang.bridge.failed"));
			if (typeof body.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(body.id)
				|| typeof body.openingPrompt !== "string" || !body.openingPrompt.trim()) throw new Error(t("lang.bridge.failed"));
			this.created = { id: body.id, openingPrompt: body.openingPrompt };
		}
		if (!stashOpeningPrompt(this.created.id, this.created.openingPrompt)) throw new Error(t("lang.bridge.storage"));
		return `/chat/${this.created.id}`;
	}
}

export function PracticeBridgeButton({ chatId }: { chatId: string }) {
	const { locale } = useI18n();
	const t = useT();
	const router = useRouter();
	const starter = useRef(new PracticeBridgeStarter());
	const active = useRef(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const start = async () => {
		if (active.current) return;
		active.current = true;
		setBusy(true);
		setError(null);
		try {
			router.push(await starter.current.start(chatId, fetch, locale, t));
		} catch (error) {
			setError(error instanceof Error ? error.message : t("lang.bridge.failed"));
		} finally {
			active.current = false;
			setBusy(false);
		}
	};

	return (
		<div className="lh-no-drag relative flex shrink-0 items-center">
			<button
				type="button"
				data-testid="practice-this-lesson"
				aria-label={busy ? t("lang.bridge.preparing") : t("lang.bridge.start")}
				title={t("lang.bridge.start")}
				disabled={busy}
				aria-busy={busy}
				aria-describedby={error ? `practice-bridge-error-${chatId}` : undefined}
				onClick={() => void start()}
				className="flex cursor-pointer items-center gap-1.5 rounded-full border border-border/80 px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait disabled:opacity-70"
			>
				{busy ? <BrailleSpinner className="text-xs" /> : <DumbbellIcon className="size-3.5" aria-hidden />}
				<span className="hidden sm:inline" role={busy ? "status" : undefined}>{busy ? t("lang.bridge.preparing") : t("lang.bridge.start")}</span>
			</button>
			{error && <p id={`practice-bridge-error-${chatId}`} role="alert" className="absolute right-0 top-full z-50 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-background p-3 text-sm text-foreground shadow-md">{error}</p>}
		</div>
	);
}
