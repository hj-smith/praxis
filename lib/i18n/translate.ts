import { en, type TranslationKey } from "./en";
import { zhCN } from "./zh-CN";

export type Locale = "en" | "zh-CN";
export type Language = "auto" | Locale;
export type TranslationValues = Record<string, string | number>;
export type T = (key: TranslationKey, values?: TranslationValues) => string;

export function resolveLocale(language: Language, browserLanguage: string): Locale {
	return language === "auto" ? (browserLanguage.toLowerCase().startsWith("zh") ? "zh-CN" : "en") : language;
}

/** Plural forms use `one | other`, selected by the `n` interpolation. */
export function createT(locale: Locale): T {
	const dictionary = locale === "zh-CN" ? zhCN : en;
	return (key, values = {}) => {
		const forms = dictionary[key].split(" | ");
		const text = forms.length === 1 ? forms[0]! : forms[values.n === 1 ? 0 : 1]!;
		return text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
	};
}

export const englishT = createT("en");
