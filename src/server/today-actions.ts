import { hasHanCharacters } from "../core/graph-translations.ts";
import { sourceFileLabel } from "../core/source-label.ts";
import { formatSourceDisplayTitle, isTruncatedEnglishSentenceHeading } from "../core/source-study.ts";
import { planTodayActions, type TodayAction, type TodayBudgetMinutes } from "../core/time-budget-router.ts";
import { effectiveGraphLanguage } from "./graph-translations.ts";
import { reviewEvidence, scheduledEvidence } from "./review-evidence.ts";
import { hiddenReviewId } from "./review-preparation.ts";
import { sourceDisplayName } from "./source-name.ts";
import { sourceDirectory } from "./source-organization.ts";
import { listChatsWithRecords } from "../store/chats.ts";

function budgetOf(value: string | null): TodayBudgetMinutes {
	return value === "15" ? 15 : value === "30" ? 30 : 5;
}

const RAW_FILENAME_NOISE_RE = /(?:__|10\.\d{4,9}[/_-]|\.(?:pdf|html?|md|txt|docx?)$)/i;

function sanitizeTodaySessionTitle(title: string, targetLang: string): string {
	const trimmed = title.trim();
	if (!trimmed || targetLang !== "zh-CN") return trimmed;
	if (isTruncatedEnglishSentenceHeading(trimmed)) return "继续上次学习";
	if (RAW_FILENAME_NOISE_RE.test(trimmed)) {
		return formatSourceDisplayTitle(trimmed, { locale: "zh-CN" }) || trimmed;
	}
	return trimmed;
}

export function recentSourceSkimActions(
	readSources: () => { sources: ReadonlyArray<{ id: string; kind: string; label?: string | null; filePath?: string | null; createdAt?: string | null }> } = () => sourceDirectory.read(),
	locale?: string | null,
): { actions: TodayAction[]; sourceDirectoryError?: string } {
	try {
		const notes = readSources().sources
			.filter((source) => source.kind === "notes")
			.toSorted((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
		const latest = notes[0];
		if (!latest) return { actions: [] };
		const targetLang = effectiveGraphLanguage(locale);
		const rawLabel = (latest.label || "").trim();
		const hasCustomZhLabel = Boolean(
			latest.filePath
			&& rawLabel
			&& rawLabel !== sourceFileLabel(latest.filePath)
			&& hasHanCharacters(rawLabel),
		);
		const label = latest.filePath && !hasCustomZhLabel
			? sourceDisplayName(latest.filePath, undefined, targetLang)
			: formatSourceDisplayTitle(rawLabel, { locale: targetLang });
		const shortLabel = label.length > 22 ? `${label.slice(0, 22)}…` : label;
		return {
			actions: [{
				id: `source-skim:${latest.id}`,
				kind: "source-skim",
				title: shortLabel ? `2 分钟资料快筛 · ${shortLabel}` : "2 分钟资料快筛",
				reason: "先用五条核心结论抓住这份资料的主线，再决定哪一章值得细学。",
				estimatedMinutes: 2,
				href: `/sources/${encodeURIComponent(latest.id)}`,
				sourceId: latest.id,
			}],
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { actions: [], sourceDirectoryError: message || "资料目录读取失败" };
	}
}

export function todayActionsResponse(request: Request, now = Date.now()) {
	const params = new URL(request.url).searchParams;
	const budgetMinutes = budgetOf(params.get("budget"));
	const locale = params.get("locale");
	const acceptLanguage = request.headers.get("accept-language");
	const targetLang = effectiveGraphLanguage(locale, acceptLanguage);
	const evidence = reviewEvidence(locale, acceptLanguage);
	const review = scheduledEvidence(evidence, now);
	const hidden = hiddenReviewId();
	const { summaries } = listChatsWithRecords();
	const { actions: sourceActions, sourceDirectoryError } = recentSourceSkimActions(undefined, targetLang);
	const pendingSessions = summaries
		.filter((summary) => !summary.completed && !summary.practiceCompleted && summary.id !== hidden)
		.map((summary) => ({
			...summary,
			title: sanitizeTodaySessionTitle(summary.title, targetLang),
		}));
	const result = planTodayActions({
		budgetMinutes,
		review,
		pendingSessions,
		sourceActions,
	});
	return Response.json(
		sourceDirectoryError ? { ...result, sourceDirectoryError } : result,
		{ headers: { "Cache-Control": "no-store" } },
	);
}
