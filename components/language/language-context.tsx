"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useI18n, useT } from "@/lib/i18n";
import type { LanguageContext } from "@/src/core";

const SessionLanguageContext = createContext<LanguageContext | undefined>(undefined);
const LanguageReadyContext = createContext(true);

export async function languageJson<T>(url: string, init?: RequestInit): Promise<T> {
	const response = await fetch(url, init);
	if (!response.ok) {
		const text = await response.text();
		const reason = response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text).error ?? text : text;
		throw new Error(reason || `HTTP ${response.status}`);
	}
	return response.json() as Promise<T>;
}

export function LanguageProvider({ value, children }: { value?: LanguageContext; children: ReactNode }) {
	return <SessionLanguageContext.Provider value={value}>{children}</SessionLanguageContext.Provider>;
}

export function useLanguageContext() {
	return useContext(SessionLanguageContext);
}

export function useLanguageReady() {
	return useContext(LanguageReadyContext);
}

export function SessionLanguageProvider({ chatId, children }: { chatId: string; children: ReactNode }) {
	const t = useT();
	const [session, setSession] = useState<{ chatId: string; language?: LanguageContext; error?: string }>();
	const current = session?.chatId === chatId ? session : undefined;
	useEffect(() => {
		const controller = new AbortController();
		void languageJson<{ language?: LanguageContext }>(`/api/chats/${chatId}`, { signal: controller.signal }).then((record) => {
			if (!controller.signal.aborted) setSession({ chatId, language: record.language });
		}).catch((error: unknown) => {
			if (!controller.signal.aborted) setSession({ chatId, error: error instanceof Error ? error.message : String(error) });
		});
		return () => controller.abort();
	}, [chatId]);
	return <LanguageReadyContext.Provider value={current !== undefined && current.error === undefined}>
		<LanguageProvider value={current?.language}>
			{current?.error && <p role="alert" className="px-3 py-2 text-sm text-destructive">{t("lang.sessionLoadFailed", { reason: current.error })}</p>}
			{children}
		</LanguageProvider>
	</LanguageReadyContext.Provider>;
}

export function languageForText(text: string, locale: string): string {
	if (/[\u3040-\u30ff]/u.test(text)) return "ja";
	if (/[\uac00-\ud7af]/u.test(text)) return "ko";
	if (/[\u4e00-\u9fff]/u.test(text)) return "zh-CN";
	if (/[\u0400-\u04ff]/u.test(text)) return "ru";
	if (/[\u0600-\u06ff]/u.test(text)) return "ar";
	if (/[\u0900-\u097f]/u.test(text)) return "hi";
	return locale;
}

export function useSpeechLanguage(text = "") {
	const language = useLanguageContext();
	const { locale } = useI18n();
	return language?.target ?? languageForText(text, locale);
}
