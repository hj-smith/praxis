import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import WordsPage from "../app/words/page.tsx";
import { I18nProvider } from "../lib/i18n";
import { InteractionLayersProvider } from "../components/interaction-layers";
import { SessionLanguageProvider, useLanguageContext, useLanguageReady } from "../components/language/language-context";
import { createWordActions, openWordTools, WordTools } from "../components/language/word-tools";

async function mount(children: React.ReactNode, fetch: typeof globalThis.fetch) {
	const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
	const values = { React, window, document, self: window, fetch, HTMLElement: window.HTMLElement, Element: window.Element,
		CustomEvent: window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true, navigator: { language: "de-DE", userAgent: "test" } };
	const previous = new Map(Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value });
	const { createRoot } = await import("react-dom/client");
	const host = document.getElementById("root")!;
	const root = createRoot(host);
	const close = async () => {
		await act(async () => root.unmount());
		for (const [key, saved] of previous) {
			if (saved) Object.defineProperty(globalThis, key, saved);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	try {
		await act(async () => root.render(<I18nProvider initialLocale="zh-CN"><InteractionLayersProvider>{children}</InteractionLayersProvider></I18nProvider>));
		return { document, window, close };
	} catch (error) { await close(); throw error; }
}

const makeEntry = (id: string, word: string, day: number, deletedAt?: string) => ({
	id, word, lang: "en", meaning: "", sentence: "用户写的原句", dueNow: false, createdAt: `2026-11-${day}T00:00:00.000Z`, deletedAt,
});

function button(document: Document, label: string) {
	return [...document.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!;
}

test("notebook groups duplicate words and keeps the editor through failed saves, moves and restores", async () => {
	const entries = [makeEntry("first", "Ephemeral", 25), makeEntry("other", "Other", 26),
		makeEntry("second", "ephemeral", 27), makeEntry("trash", "Recycled", 28, "2026-11-29")];
	const payloads: Array<{ method: string; body: unknown }> = [];
	let fail = true;
	const view = await mount(<WordsPage />, async (_url, init) => {
		if (!init?.method) return Response.json({ entries, dueToday: 0 });
		payloads.push({ method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined });
		return fail ? Response.json({ error: `原始原因 ${init.method}` }, { status: 500 }) : Response.json({ entry: entries[0] });
	});
	try {
		const { document, window } = view;
		const rows = [...document.querySelectorAll('[data-testid="word-row"]')];
		assert.deepEqual(rows.map((row) => row.querySelector("span.font-semibold")!.textContent), ["ephemeral", "Ephemeral", "Other"]);
		await act(async () => (rows[0]!.querySelector('[aria-label="编辑"]') as HTMLButtonElement).click());
		const form = document.querySelector("form")!;
		const draft = form.querySelectorAll("textarea")[1]!;
		const submit = () => act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
		await submit();
		assert.equal(payloads[0]?.method, "PATCH");
		assert.equal(document.querySelector("form"), form);
		assert.equal(draft.value, "用户写的原句");
		assert.match(document.querySelector('[role="alert"]')!.textContent!, /原始原因 PATCH/);
		await act(async () => button(document, "删除").click());
		assert.equal(document.querySelector("form"), form);
		assert.match(document.querySelector('[role="alert"]')!.textContent!, /原始原因 DELETE/);
		await act(async () => button(document, "回收站（1）").click());
		await act(async () => button(document, "恢复").click());
		assert.equal(draft.value, "用户写的原句");
		assert.match(document.querySelector('[role="alert"]')!.textContent!, /原始原因 POST/);
		fail = false;
		await submit();
		assert.equal(document.querySelector("form"), null);
		await act(async () => button(document, "新建生词").click());
		const newForm = document.querySelector("form")!;
		await act(async () => newForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
		assert.deepEqual(payloads.at(-1), { method: "POST", body: { word: "", lang: "en", meaning: "", sentence: "", native: "zh-CN" } });
		assert.equal(document.querySelector("form"), null);
	} finally { await view.close(); }
});

test("a failed session language read alerts with the reason and keeps selection speech off", async () => {
	const calls: string[] = [];
	function Probe() { return <output>{String(useLanguageReady())}:{useLanguageContext()?.target}</output>; }
	const view = await mount(<SessionLanguageProvider chatId="c_language"><Probe /><WordTools /></SessionLanguageProvider>, async (url) => {
		calls.push(String(url));
		return Response.json({ error: "无法读取会话记录" }, { status: 500 });
	});
	try {
		assert.match(view.document.querySelector('[role="alert"]')!.textContent!, /无法读取会话记录/);
		assert.equal(view.document.querySelector("output")!.textContent, "false:");
		await act(async () => openWordTools({ kind: "speak", text: "Hello", context: "", rect: {} as DOMRect }));
		assert.deepEqual(calls, ["/api/chats/c_language"]);
	} finally { await view.close(); }
});

test("a 5000-character selection can be stored with a blank meaning after translation fails", async () => {
	assert.ok(createWordActions().every((action) => !action.disabledLabel));
	const text = "abcdefghijklmnopqrst".repeat(250);
	let saved: { word: string; meaning: string } | undefined;
	const view = await mount(<WordTools />, async (url, init) => {
		if (url === "/api/language/translate") return Response.json({ error: "翻译服务离线" }, { status: 502 });
		assert.equal(url, "/api/language/notebook");
		saved = JSON.parse(String(init?.body));
		return Response.json({ entry: { id: "saved" } });
	});
	try {
		await act(async () => openWordTools({ kind: "save", text, context: "", rect: { top: 20, left: 20, bottom: 40 } as DOMRect }));
		assert.match(view.document.querySelector('[role="alert"]')!.textContent!, /翻译服务离线/);
		await act(async () => button(view.document, "保存").click());
		assert.equal(saved?.word, text);
		assert.equal(saved?.meaning, "");
		assert.match(view.document.body.textContent!, /已存入生词本/);
	} finally { await view.close(); }
});
