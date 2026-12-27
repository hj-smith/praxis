"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Popover } from "radix-ui";
import { LanguagesIcon } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useI18n, useT } from "@/lib/i18n";
import type { LanguageContext } from "@/src/core";

export const LANGUAGE_STORAGE_KEY = "lh.language.last-session";

export const COMMON_LANGUAGES = [
	{ code: "zh-CN", name: "中文", search: "Chinese Mandarin 中文 普通话 汉语" },
	{ code: "en", name: "English", search: "English 英语 英文" },
	{ code: "ja", name: "日本語", search: "Japanese 日语 日文" },
	{ code: "es", name: "Español", search: "Spanish 西班牙语 西语" },
	{ code: "fr", name: "Français", search: "French 法语 法文" },
	{ code: "de", name: "Deutsch", search: "German 德语 德文" },
	{ code: "ko", name: "한국어", search: "Korean 韩语 韩文 朝鲜语" },
	{ code: "it", name: "Italiano", search: "Italian 意大利语" },
	{ code: "pt", name: "Português", search: "Portuguese 葡萄牙语 葡语" },
	{ code: "ru", name: "Русский", search: "Russian 俄语 俄文" },
	{ code: "ar", name: "العربية", search: "Arabic 阿拉伯语" },
	{ code: "hi", name: "हिन्दी", search: "Hindi 印地语" },
	{ code: "vi", name: "Tiếng Việt", search: "Vietnamese 越南语" },
	{ code: "th", name: "ไทย", search: "Thai 泰语" },
	{ code: "id", name: "Bahasa Indonesia", search: "Indonesian 印度尼西亚语 印尼语" },
	{ code: "tr", name: "Türkçe", search: "Turkish 土耳其语" },
	{ code: "nl", name: "Nederlands", search: "Dutch 荷兰语" },
	{ code: "pl", name: "Polski", search: "Polish 波兰语" },
	{ code: "uk", name: "Українська", search: "Ukrainian 乌克兰语" },
	{ code: "sv", name: "Svenska", search: "Swedish 瑞典语" },
	{ code: "zh-TW", name: "中文（繁體）", search: "Traditional Chinese Taiwan 繁体中文 国语" },
	{ code: "yue", name: "粵語", search: "Cantonese 粤语 广东话" },
	{ code: "el", name: "Ελληνικά", search: "Greek 希腊语" },
	{ code: "he", name: "עברית", search: "Hebrew 希伯来语" },
	{ code: "fa", name: "فارسی", search: "Persian Farsi 波斯语" },
	{ code: "ur", name: "اردو", search: "Urdu 乌尔都语" },
	{ code: "bn", name: "বাংলা", search: "Bengali Bangla 孟加拉语" },
	{ code: "ta", name: "தமிழ்", search: "Tamil 泰米尔语" },
	{ code: "ms", name: "Bahasa Melayu", search: "Malay 马来语" },
	{ code: "tl", name: "Filipino", search: "Filipino Tagalog 菲律宾语 他加禄语" },
	{ code: "sw", name: "Kiswahili", search: "Swahili 斯瓦希里语" },
	{ code: "cs", name: "Čeština", search: "Czech 捷克语" },
	{ code: "hu", name: "Magyar", search: "Hungarian 匈牙利语" },
	{ code: "ro", name: "Română", search: "Romanian 罗马尼亚语" },
	{ code: "da", name: "Dansk", search: "Danish 丹麦语" },
	{ code: "nb", name: "Norsk", search: "Norwegian 挪威语" },
	{ code: "fi", name: "Suomi", search: "Finnish 芬兰语" },
] as const;

/** The first screenful: the chips shown before the learner asks for more. */
const FEATURED = 12;
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export function languageName(code: string): string {
	const exact = COMMON_LANGUAGES.find((language) => language.code === code);
	const base = COMMON_LANGUAGES.find((language) => language.code.split("-")[0] === code.split("-")[0]);
	return exact ? exact.name : base ? base.name : code;
}

export function searchLanguages(query: string) {
	const needle = query.trim().toLocaleLowerCase();
	return COMMON_LANGUAGES.filter(({ code, name, search }) =>
		`${code} ${name} ${search}`.toLocaleLowerCase().includes(needle));
}

export function readLanguagePreference(storage: Pick<Storage, "getItem">): LanguageContext | undefined {
	const saved = storage.getItem(LANGUAGE_STORAGE_KEY);
	return saved === null ? undefined : JSON.parse(saved) as LanguageContext;
}

function TargetLanguages({ value, onChange }: { value: string; onChange: (code: string) => void }) {
	const t = useT();
	const [more, setMore] = useState(false);
	const [query, setQuery] = useState("");
	const featured = COMMON_LANGUAGES.slice(0, FEATURED);
	// A language picked from "more" (or typed as a tag) joins the visible chips.
	const extra = value && !featured.some((language) => language.code === value) ? [{ code: value, name: languageName(value) }] : [];
	const typed = query.trim();
	const results = more ? searchLanguages(query).filter((language) => !featured.some((f) => f.code === language.code)) : [];
	const chip =
		"flex min-h-9 items-center rounded-full border border-border px-3 text-sm transition-colors hover:bg-accent " +
		"aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground focus-visible:outline-2 focus-visible:outline-ring";
	return (
		<section className="space-y-2">
			<h3 className="text-sm font-medium">{t("lang.session.target")}</h3>
			<div className="flex flex-wrap gap-1.5" role="group" aria-label={t("lang.session.target")}>
				{[...featured, ...extra].map(({ code, name }) => (
					<button key={code} type="button" lang={code} aria-pressed={value === code} onClick={() => onChange(code)} className={chip}>
						<span dir="auto">{name}</span>
					</button>
				))}
				{!more && (
					<button type="button" onClick={() => setMore(true)} className={`${chip} text-muted-foreground`} data-testid="language-more">
						{t("lang.session.more")}
					</button>
				)}
			</div>
			{more && (
				<div className="space-y-1.5">
					<Input value={query} onChange={(event) => setQuery(event.target.value)} autoFocus
						aria-label={t("lang.session.search")} placeholder={t("lang.session.search")} autoComplete="off" spellCheck={false} />
					<p className="text-xs text-muted-foreground">{t("lang.sessionCodeExamples")}</p>
					<div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
						{results.map(({ code, name }) => (
							<button key={code} type="button" lang={code} aria-pressed={value === code} className={chip}
								onClick={() => { onChange(code); setQuery(""); }}>
								<span dir="auto">{name}</span>
							</button>
						))}
						{results.length === 0 && LANGUAGE_TAG.test(typed) && (
							<button type="button" className={chip} onClick={() => { onChange(typed); setQuery(""); }}>
								{t("lang.session.useCode", { code: typed })}
							</button>
						)}
					</div>
				</div>
			)}
		</section>
	);
}

function ExplanationLanguage({ value, onChange }: { value: string; onChange: (code: string) => void }) {
	const t = useT();
	const id = useId();
	const known = COMMON_LANGUAGES.some((language) => language.code === value);
	return (
		<div className="flex items-center justify-between gap-3">
			<label htmlFor={id} className="text-sm font-medium">{t("lang.session.native")}</label>
			<select id={id} value={value} onChange={(event) => onChange(event.target.value)}
				className="h-9 max-w-[55%] rounded-md border border-border bg-background px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring">
				{!known && value && <option value={value}>{languageName(value)}</option>}
				{COMMON_LANGUAGES.map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
			</select>
		</div>
	);
}

/** The browser reports "en-US"; the list carries "en". Prefer the listed base. */
function listedLanguage(tag: string): string {
	const exact = COMMON_LANGUAGES.find((language) => language.code === tag);
	const base = COMMON_LANGUAGES.find((language) => language.code === tag.split("-")[0]);
	return exact ? exact.code : base ? base.code : tag;
}

function languageBase(code: string): string {
	return code.trim().toLowerCase().split("-")[0] ?? "";
}

/** Pick a sensible default study language distinct from the explanation language. */
export function defaultTargetLanguage(nativeCode: string): string {
	const base = languageBase(nativeCode);
	if (base === "zh") return "en";
	if (base === "en") return "zh-CN";
	return "en";
}

/** Resolve initial target + explanation language so first-time or polluted
 * preferences never default to studying the explanation language itself. */
export function resolveInitialLanguageSelection(
	saved: LanguageContext | undefined,
	locale: string,
	browserLanguage = "en",
): LanguageContext {
	const fallbackNative = listedLanguage(locale || browserLanguage || "en");
	const native = saved?.native?.trim() ? listedLanguage(saved.native) : fallbackNative;
	const savedTarget = saved?.target?.trim() ? listedLanguage(saved.target) : "";
	const target = savedTarget && languageBase(savedTarget) !== languageBase(native)
		? savedTarget
		: defaultTargetLanguage(native);
	return { target, native };
}

export function LanguagePicker({ value, onChange, open, onOpenChange, disabled = false }: {
	value: LanguageContext | undefined;
	onChange: (language: LanguageContext | undefined) => void;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	disabled?: boolean;
}) {
	const t = useT();
	const { locale } = useI18n();
	const initial = resolveInitialLanguageSelection(value, locale, typeof navigator !== "undefined" ? navigator.language : "en");
	const [target, setTarget] = useState(value ? value.target : initial.target);
	const [native, setNative] = useState(value ? value.native : initial.native);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const [side, setSide] = useState<"top" | "bottom">("top");
	const defaultNative = () => listedLanguage(locale || (typeof navigator !== "undefined" ? navigator.language : "en"));
	useLayoutEffect(() => {
		if (open) {
			const position = triggerRef.current!.getBoundingClientRect();
			setSide(position.top > window.innerHeight - position.bottom ? "top" : "bottom");
		}
	}, [open]);
	useEffect(() => {
		if (open) {
			const last = value ?? readLanguagePreference(localStorage);
			const resolved = resolveInitialLanguageSelection(last, locale, typeof navigator !== "undefined" ? navigator.language : "en");
			setTarget(resolved.target);
			setNative(resolved.native);
		}
	}, [open, value, locale]);
	const handleNativeChange = (nextNative: string) => {
		setNative(nextNative);
		if (languageBase(target) === languageBase(nextNative)) {
			setTarget(defaultTargetLanguage(nextNative));
		}
	};
	const apply = () => {
		const language = { target, native: native || defaultNative() };
		localStorage.setItem(LANGUAGE_STORAGE_KEY, JSON.stringify(language));
		onChange(language);
		onOpenChange(false);
	};
	return (
		<>
			{open && typeof document !== "undefined" && createPortal(
				<div
					data-testid="language-picker-backdrop"
					aria-hidden="true"
					onClick={() => onOpenChange(false)}
					className="fixed inset-0 z-40 bg-background/90 backdrop-blur-md"
				/>,
				document.body,
			)}
			<Popover.Root open={open} onOpenChange={onOpenChange}>
				<Popover.Trigger asChild>
					<button ref={triggerRef} type="button" disabled={disabled} data-testid="language-picker"
						data-language-picker-open={open ? "true" : undefined}
						className="flex min-h-9 items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-xs text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50">
						<LanguagesIcon className="size-3.5 text-muted-foreground" aria-hidden />
						{value ? languageName(value.target) : t("lang.session.language")}
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content side={side} align="start" sideOffset={8} collisionPadding={12} avoidCollisions
						aria-label={t("lang.session.choose")}
						className="z-50 max-h-[min(36rem,var(--radix-popover-content-available-height))] w-[min(26rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-border bg-popover p-4 text-foreground shadow-xl">
						<div className="space-y-4">
							<TargetLanguages value={target} onChange={setTarget} />
							<ExplanationLanguage value={native} onChange={handleNativeChange} />
						</div>
						<div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
							<Button type="button" variant="ghost" size="sm" onClick={() => {
								onChange(undefined);
								onOpenChange(false);
							}}>{t("lang.session.notLanguage")}</Button>
							<Button type="button" size="sm" disabled={!target} onClick={apply}>{t("lang.session.apply")}</Button>
						</div>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
		</>
	);
}
