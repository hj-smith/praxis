"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { createT, englishT, resolveLocale, type Language, type Locale, type T } from "./translate";

const I18nContext = createContext<{ t: T; locale: Locale; setLanguage: (language: Language) => void }>({
	t: englishT,
	locale: "en",
	setLanguage: () => {},
});

export function I18nProvider({ initialLocale, children }: { initialLocale: Locale; children: React.ReactNode }) {
	const [locale, setLocale] = useState(initialLocale);
	const setLanguage = useCallback((language: Language) => setLocale(resolveLocale(language, navigator.language)), []);
	const value = useMemo(() => ({
		t: createT(locale),
		locale,
		setLanguage,
	}), [locale, setLanguage]);
	useEffect(() => { document.documentElement.lang = locale; }, [locale]);
	return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useT(): T { return useContext(I18nContext).t; }
export function useI18n() { return useContext(I18nContext); }
