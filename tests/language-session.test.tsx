import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { LanguagePicker, languageName, readLanguagePreference, searchLanguages,
	LANGUAGE_STORAGE_KEY } from "../components/language/language-picker.tsx";
import { DraftShell, startDraftSession } from "../components/new-session.tsx";
import { SessionStarter } from "../components/start-session.ts";
import { ComposerActions } from "../components/composer-actions.tsx";
import { I18nProvider, createT } from "../lib/i18n/index.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { enSession, zhSession } from "../components/language/copy-session.ts";
import type { LanguageContext } from "../src/core/index.ts";

const language: LanguageContext = { target: "zh-CN", native: "en" };
const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

beforeEach(() => {
	const values = new Map<string, string>();
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => { values.set(key, value); },
		removeItem: (key: string) => { values.delete(key); },
	} });
});

afterEach(() => {
	if (savedStorage) Object.defineProperty(globalThis, "sessionStorage", savedStorage);
	else Reflect.deleteProperty(globalThis, "sessionStorage");
});

describe("session language selection", () => {
	it("uses self-names, and searches names in Chinese, English and the target script", () => {
		for (const query of ["日本", "japanese", "日语", "ja"]) {
			assert.ok(searchLanguages(query).some(({ code }) => code === "ja"));
		}
		assert.equal(languageName("en-US"), "English");
		assert.equal(languageName("zh-CN"), "中文");
		assert.equal(languageName("tlh"), "tlh");
		assert.deepEqual(searchLanguages("no-such-language"), []);
	});

	it("remembers target and explanation languages independently of interface locale", () => {
		const values = new Map([[LANGUAGE_STORAGE_KEY, JSON.stringify(language)]]);
		assert.deepEqual(readLanguagePreference({ getItem: (key) => values.get(key) ?? null }), language);
		assert.equal(readLanguagePreference({ getItem: () => null }), undefined);
	});

	it("shows the target language self-name and a keyboard-operable trigger", () => {
		const html = renderToStaticMarkup(<LanguagePicker value={language} onChange={() => {}}
			open={false} onOpenChange={() => {}} />);
		const { document } = parseHTML(html);
		const trigger = document.querySelector('[data-testid="language-picker"]')!;
		assert.equal(trigger.tagName, "BUTTON");
		assert.equal(trigger.getAttribute("type"), "button");
		assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
		assert.match(trigger.textContent!, /中文/);
	});

	it("uses the translated language label before a target has been selected", () => {
		const html = renderToStaticMarkup(<I18nProvider initialLocale="zh-CN">
			<LanguagePicker value={undefined} onChange={() => {}} open={false} onOpenChange={() => {}} />
		</I18nProvider>);
		assert.match(html, />语言<\/button>/);
	});

	it("keeps the language control beside the existing wrapping composer actions", () => {
		const html = renderToStaticMarkup(<ComposerActions language={<button>中文</button>} />);
		assert.match(html, /justify-start/);
		assert.match(html, /flex-wrap/);
		assert.match(html, />中文<\/button>/);
	});

	for (const mode of ["teach", "practice"] as const) {
		it(`${mode}: asks for a real situation rather than a level`, () => {
			const html = renderToStaticMarkup(<InteractionLayersProvider><DraftShell busy={false} text="" onChange={() => {}}
				onSend={() => {}} language={language} mode={mode} /></InteractionLayersProvider>);
			assert.ok(html.includes(enSession["lang.session.prompt"]));
			assert.ok(html.includes(enSession["lang.session.intro"]));
			assert.doesNotMatch(html, /CEFR|A1|B2|self-rating/);
		});

		it(`${mode}: carries both language tags in the create request`, async () => {
			let body: unknown;
			const fetchLike = (async (_url, init) => {
				body = JSON.parse(String(init!.body));
				return Response.json({ id: "c_language" });
			}) as typeof fetch;
			const target = await startDraftSession("Order for my family", fetchLike,
				mode === "practice" ? mode : undefined, undefined, undefined, undefined, language);
			assert.equal(target, "/chat/c_language");
			assert.deepEqual(body, {
				title: "Order for my family",
				...(mode === "practice" ? { kind: "practice" } : {}),
				language,
			});
		});
	}

	it("preserves selected graph propositions when starting language practice", async () => {
		const picks = [{ id: "n_count", name: "Counting", statement: "Measure words bind numbers and nouns." }];
		let body: unknown;
		const fetchLike = (async (_url, init) => {
			body = JSON.parse(String(init!.body));
			return Response.json({ id: "c_picks" });
		}) as typeof fetch;
		await startDraftSession("Book a table", fetchLike, "practice", picks, undefined, undefined, language);
		assert.deepEqual(body, { title: "Book a table", kind: "practice", graphContext: { propositions: picks }, language });
	});

	it("a changed language creates a new target instead of reusing a failed handoff", async () => {
		const bodies: unknown[] = [];
		const fetchLike = (async (_url, init) => {
			bodies.push(JSON.parse(String(init!.body)));
			return Response.json({ id: `c_${bodies.length}` });
		}) as typeof fetch;
		const starter = new SessionStarter();
		await startDraftSession("Order lunch", fetchLike, undefined, undefined, starter, undefined, language);
		await startDraftSession("Order lunch", fetchLike, undefined, undefined, starter, undefined,
			{ target: "es", native: "en" });
		assert.equal(bodies.length, 2);
	});

	it("keeps English and Chinese session dictionaries aligned and registered", () => {
		assert.deepEqual(Object.keys(enSession), Object.keys(zhSession));
		const values: Record<string, string | number> = { n: 2, code: "sw" };
		const interpolate = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
		for (const key of Object.keys(enSession) as Array<keyof typeof enSession>) {
			assert.ok(key.startsWith("lang."));
			assert.equal(createT("en")(key, values), interpolate(enSession[key]));
			assert.equal(createT("zh-CN")(key, values), interpolate(zhSession[key]));
		}
	});
});
