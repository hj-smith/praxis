import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import type { Root } from "react-dom/client";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import ReadPage from "../app/read/page.tsx";
import { LibraryHost } from "../components/library-host.tsx";
import { LibraryPanel } from "../components/library-panel.tsx";
import { LibraryChoice } from "../components/library-choice.tsx";
import { libraryReason } from "../components/library-reasons.tsx";
import { openLibrary, offerLibraryPaths, pastedLibraryPaths } from "../components/library-events.tsx";
import { FilePathDropZone } from "../components/file-path-drop-zone.tsx";
import { RecallReasons } from "../components/recall-result.tsx";
import { I18nProvider, createT, type Locale } from "../lib/i18n";
import type { LibraryRoot, RecallResult } from "../src/core";
import type { NamedLibraryRoot } from "../src/server/library.ts";

const { window, document } = parseHTML("<html><body></body></html>");
let active: Element = document.body;
Object.defineProperty(document, "activeElement", { get: () => active });
window.HTMLElement.prototype.focus = function () { active = this; };
window.HTMLElement.prototype.scrollTo = () => {};
Object.assign(globalThis, {
	window, document, self: window, Node: window.Node, Element: window.Element,
	HTMLElement: window.HTMLElement, Event: window.Event, CustomEvent: window.CustomEvent,
});

const library: LibraryRoot = {
	id: "library_materials",
	path: "G:\\学习资料",
	addedAt: "2026-11-10T10:00:00.000Z",
	sync: true,
	lastScan: "2026-11-10T10:03:00.000Z",
	status: "idle",
	processed: 2,
	total: 2,
	changed: 1,
	files: [
		{ filePath: "G:\\学习资料\\lesson.md", mtimeMs: 1, size: 200, hash: "a", status: "ready", chunks: 3, embedded: 2 },
		{
			filePath: "G:\\学习资料\\scan.pdf", mtimeMs: 1, size: 1000, hash: "b", status: "skipped",
			reason: "Scanned PDF: no text layer", chunks: 0, embedded: 0,
		},
	],
};

const originalFetch = globalThis.fetch;
let roots: NamedLibraryRoot[];
let unreadableCount: number;
let duplicates: string[];
let mounted: { root: Root; host: HTMLElement }[] = [];
let requests: Array<{ url: string; method: string; body: unknown }>;
let failAction: boolean;
let afterScan: () => Promise<Response>;
let preview: (signal?: AbortSignal | null) => Promise<Response>;
const router: AppRouterInstance = { bfcacheId: "reader", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };

function readPage(search = "") {
	return <AppRouterContext.Provider value={router}><SearchParamsContext.Provider value={new URLSearchParams(search)}>
		<ReadPage />
	</SearchParamsContext.Provider></AppRouterContext.Provider>;
}

function wrap(children: React.ReactNode, locale: Locale = "zh-CN") {
	return <I18nProvider initialLocale={locale}>{children}</I18nProvider>;
}

async function mount(children: React.ReactElement) {
	const host = document.createElement("div") as unknown as HTMLElement;
	document.body.append(host);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	mounted.push({ root, host });
	await act(async () => { root.render(wrap(children)); });
	return host;
}

async function click(selector: string) {
	const button = document.querySelector<HTMLElement>(selector);
	assert.ok(button, selector);
	await act(async () => { button.click(); });
}

async function submitChoice() {
	const form = document.querySelector('[data-testid="library-choice"]')!;
	await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
}

function transfer(path: string, directory = false) {
	const file = new File(["must not read"], "display-name");
	Object.defineProperty(file, "arrayBuffer", { value: () => { throw new Error("File bytes must not be read"); } });
	Object.defineProperty(window, "lh", { configurable: true, value: { getPathForFile: () => path } });
	return {
		types: ["Files"], files: [file],
		items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: directory }) }],
		dropEffect: "none",
	};
}

async function drop(target: Element, dataTransfer: object) {
	const event = Object.assign(new window.Event("drop", { bubbles: true, cancelable: true }), { dataTransfer });
	await act(async () => { target.dispatchEvent(event); });
	return event;
}

beforeEach(() => {
	active = document.body;
	roots = [structuredClone(library)];
	unreadableCount = 0;
	duplicates = [];
	requests = [];
	failAction = false;
	afterScan = async () => Response.json({ roots });
	preview = async () => Response.json({ ok: true, title: "Documents", page: 1, totalPages: 1, kind: "pdf" });
	const storage = new Map<string, string>();
	Object.assign(globalThis, { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
	Object.defineProperty(window, "lh", { configurable: true, value: undefined });
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
		if (method === "GET" && url === "/api/library") return Response.json({ roots });
		if (method === "GET" && url === "/api/library?organization") return Response.json({ unreadableCount });
		if (method === "GET" && url === "/api/library?afterScan") return afterScan();
		if (method === "GET" && url.startsWith("/api/library/preview?")) return preview(init?.signal);
		if (failAction) return Response.json({ error: "EACCES: permission denied" }, { status: 500 });
		if (method === "DELETE") { roots = []; return Response.json({ ok: true }); }
		if (method === "POST" && url === "/api/library") {
			return Response.json({ roots, added: duplicates.length ? [] : [library.id], duplicates }, { status: duplicates.length ? 200 : 202 });
		}
		if (method === "POST" && url === "/api/library/scan") return Response.json({ ok: true }, { status: 202 });
		if (method === "PATCH" && url === "/api/library") {
			const { id, ...changes } = JSON.parse(String(init?.body));
			roots = roots.map((root) => root.id === id ? { ...root, ...changes } : root);
			return Response.json({ roots });
		}
		throw new Error(`Unexpected request: ${method} ${url}`);
	};
});

afterEach(async () => {
	for (const { root, host } of mounted) {
		await act(async () => { root.unmount(); });
		host.remove();
	}
	mounted = [];
	globalThis.fetch = originalFetch;
});

describe("material library UI", () => {
	it("fetches on mount while closed and opens the root list from the Materials event", async () => {
		await mount(<LibraryHost />);
		assert.deepEqual(requests.map((request) => request.url), ["/api/library"]);
		assert.equal(document.querySelector('[role="dialog"]'), null);
		await act(async () => { openLibrary(); });
		assert.match(document.body.textContent!, /资料库/);
		assert.match(document.body.textContent!, /G:\\学习资料/);
		assert.match(document.body.textContent!, /2 个文件 · 3 块文字 · 2 块已向量化/);
		assert.match(document.body.textContent!, /文件夹同步已开启/);
		assert.match(document.body.textContent!, /扫描版 PDF，没有文字层/);
	});

	it("shows scanning progress, errors, skipped file reasons and the latest change count", () => {
		const html = renderToStaticMarkup(wrap(<LibraryPanel roots={[{
			...library, status: "embedding", processed: 1, error: "EACCES: permission denied",
		}]} loading={false} busy={false} onPaths={() => {}} onScan={() => {}} onRemove={() => {}} />));
		assert.match(html, /正在向量化/);
		assert.match(html, /已处理 1 \/ 2/);
		assert.match(html, /1 个文件有变化/);
		assert.match(html, /EACCES: permission denied/);
		assert.match(html, /1 个文件已跳过或处理失败/);
	});

	it("selects knowledge extraction by default and explicitly explains both model behaviors", () => {
		const html = renderToStaticMarkup(wrap(
			<LibraryChoice paths={[library.path]} busy={false} onAdd={() => {}} onCancel={() => {}} />,
		));
		const { document: parsed } = parseHTML(html);
		assert.ok(!parsed.querySelector('input[value="false"]')!.hasAttribute("checked"));
		assert.ok(parsed.querySelector('input[value="true"]')!.hasAttribute("checked"));
		assert.match(html, /不调用对话模型/);
		assert.match(html, /会调用对话模型，耗时更长/);
	});

	it("posts paths and extract=true only after the default choice is submitted", async () => {
		await mount(<LibraryHost />);
		await act(async () => { offerLibraryPaths([library.path]); });
		assert.equal(requests.filter((request) => request.method === "POST").length, 0);
		await submitChoice();
		assert.deepEqual(requests.find((request) => request.method === "POST"), {
			url: "/api/library", method: "POST", body: { paths: [library.path], extract: true },
		});
		assert.ok(document.querySelector('[data-testid="library-panel"]'));
		assert.ok(requests.every((request) => !request.url.includes("/api/chat")));
	});

	it("submits extract=false when the learner selects index-only", async () => {
		await mount(<LibraryHost />);
		await act(async () => { offerLibraryPaths([library.path]); });
		const input = document.querySelector<HTMLInputElement>('input[value="false"]')!;
		await act(async () => { input.checked = true; input.click(); });
		await submitChoice();
		assert.deepEqual(requests.find((request) => request.method === "POST")!.body, { paths: [library.path], extract: false });
	});

	it("shows each saved mode and lets the learner enable extraction for a legacy root", async () => {
		roots.push({ ...library, id: "extracting", path: "G:\\论文", extract: true });
		await mount(<LibraryHost />);
		await act(async () => { openLibrary(); });
		const indexOnly = document.querySelector<HTMLSelectElement>(`[data-library-id="${library.id}"] select`)!;
		const extracting = document.querySelector<HTMLSelectElement>('[data-library-id="extracting"] select')!;
		assert.equal(indexOnly.value, "false");
		assert.equal(extracting.value, "true");
		await act(async () => {
			Object.defineProperty(indexOnly, "value", { configurable: true, writable: true, value: "true" });
			indexOnly.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
		assert.deepEqual(requests.find((request) => request.method === "PATCH"), {
			url: "/api/library", method: "PATCH", body: { id: library.id, extract: true },
		});
		assert.equal(roots[0]!.extract, true);
	});

	it("home desktop drops offer a choice without inserting attachment text or posting files", async () => {
		await mount(<FilePathDropZone><LibraryHost /><div data-testid="home-target" /></FilePathDropZone>);
		const target = document.querySelector('[data-testid="home-target"]')!;
		const dataTransfer = transfer(library.path, true);
		await act(async () => {
			target.dispatchEvent(Object.assign(new window.Event("dragenter", { bubbles: true, cancelable: true }), { dataTransfer }));
		});
		assert.match(document.body.textContent!, /松开后选择怎样加入资料库/);
		const event = await drop(target, dataTransfer);
		assert.equal(event.defaultPrevented, true);
		assert.match(document.querySelector('[data-testid="library-choice"]')!.textContent!, /只加入资料库/);
		assert.match(document.body.textContent!, /G:\\学习资料\\/);
		assert.ok(requests.every((request) => request.method === "GET"));
	});

	it("home browser drops upload the file and offer the returned server path to the library", async () => {
		await mount(<FilePathDropZone><LibraryHost /><div data-testid="home-target" /></FilePathDropZone>);
		const file = new File(["upload bytes"], "some-file.pdf");
		const path = "D:\\data\\attachments\\2026-12-01\\some-file.pdf";
		const fetch = globalThis.fetch;
		const uploads: File[][] = [];
		globalThis.fetch = async (url, init) => {
			if (url !== "/api/attachments") return fetch(url, init);
			assert.equal(init?.method, "POST");
			assert.ok(init?.body instanceof FormData);
			uploads.push(init.body.getAll("files") as File[]);
			return Response.json({ paths: [path] });
		};
		await drop(document.querySelector('[data-testid="home-target"]')!, { types: ["Files"], files: [file], items: [] });
		assert.deepEqual(uploads, [[file]]);
		assert.match(document.querySelector('[data-testid="library-choice"]')!.textContent!, /只加入资料库/);
		assert.ok(document.body.textContent!.includes(path));
		assert.ok(requests.every((request) => request.method === "GET"));
	});

	it("panel drops offer the same default choice and stop the outer drop zone", async () => {
		await mount(<FilePathDropZone><LibraryHost /></FilePathDropZone>);
		await act(async () => { openLibrary(); });
		await drop(document.querySelector('[data-testid="library-panel"]')!, transfer("G:\\notes\\lesson.pdf"));
		assert.ok(document.querySelector('[data-testid="library-choice"]'));
		assert.match(document.body.textContent!, /G:\\notes\\lesson.pdf/);
		assert.ok(requests.every((request) => request.method === "GET"));
	});

	it("rescans one root or all roots and removes only the library entry", async () => {
		await mount(<LibraryHost />);
		await act(async () => { openLibrary(); });
		await click("[data-library-id] button");
		assert.deepEqual(requests.find((request) => request.url === "/api/library/scan")!.body, { id: library.id });
		await click('[data-testid="library-panel"] > div button');
		assert.deepEqual(requests.filter((request) => request.url === "/api/library/scan").at(-1)!.body, {});
		await click("[data-library-id] button:last-child");
		assert.ok(requests.some((request) => request.method === "DELETE" && request.url === `/api/library?id=${library.id}`));
		assert.match(document.body.textContent!, /不会删除原文件/);
		assert.equal(document.querySelector("[data-library-id]"), null);
	});

	it("leaves the choice available when an add request fails", async () => {
		await mount(<LibraryHost />);
		await act(async () => { offerLibraryPaths([library.path]); });
		failAction = true;
		await submitChoice();
		assert.ok(document.querySelector('[data-testid="library-choice"]'));
		assert.match(document.querySelector('[role="alert"]')!.textContent!, /操作没完成/);
	});

	it("reports unreadable organization rows and shows folder display names while retaining original paths", async () => {
		unreadableCount = 1;
		await mount(<LibraryHost />);
		await act(async () => { openLibrary(); });
		assert.match(document.querySelector('[role="dialog"]')!.textContent!, /有 1 条读不了/);
		const input = document.querySelector<HTMLInputElement>('input[name="displayName"]')!;
		input.value = "论文";
		await act(async () => { input.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
		assert.equal(requests.find((entry) => entry.method === "PATCH")?.url, "/api/library");
		assert.match(document.querySelector('[role="dialog"]')!.textContent!, /论文/);
		assert.equal(roots[0]!.path, library.path);
	});

	it("shows a duplicate add notice without opening a second entry", async () => {
		duplicates = [library.path];
		await mount(<LibraryHost />);
		await act(async () => { offerLibraryPaths([library.path]); });
		await submitChoice();
		assert.match(document.querySelector('[role="dialog"]')!.textContent!, /已经在资料库里/);
		assert.equal(document.querySelectorAll("[data-library-id]").length, 1);
	});

	it("polls only while open or scanning, and stops when idle and closed", async (context) => {
		context.mock.timers.enable({ apis: ["setInterval"] });
		await mount(<LibraryHost />);
		const loads = () => requests.filter((request) => request.url === "/api/library").length;
		await act(async () => { context.mock.timers.tick(9000); });
		assert.equal(loads(), 1);
		await act(async () => { openLibrary(); });
		await act(async () => { context.mock.timers.tick(3000); });
		assert.equal(loads(), 2);
		await click('[aria-label="关闭资料库"]');
		await act(async () => { context.mock.timers.tick(9000); });
		assert.equal(loads(), 2);
	});

	it("continues refreshing a background scan after closing, then stops at idle", async (context) => {
		context.mock.timers.enable({ apis: ["setInterval"] });
		roots = [{ ...library, status: "scanning" }];
		await mount(<LibraryHost />);
		await act(async () => { context.mock.timers.tick(3000); });
		assert.equal(requests.length, 2);
		roots = [{ ...library, status: "idle" }];
		await act(async () => { context.mock.timers.tick(3000); });
		assert.equal(requests.length, 3);
		await act(async () => { context.mock.timers.tick(9000); });
		assert.equal(requests.length, 3);
	});
});

describe("/read library picker and preview", () => {
	it("paginates all 250 files, labels processing and skipped files, and refreshes only on demand while idle", async (context) => {
		context.mock.timers.enable({ apis: ["setInterval"] });
		const files = Array.from({ length: 250 }, (_, i) => ({ ...library.files[i === 0 ? 1 : 0]!, filePath: `G:\\library\\${i}.pdf`, mtimeMs: 250 - i }));
		roots = [{ ...library, status: "idle", files: files.slice(0, 249) }, { ...library, id: "scanning", status: "embedding", files: files.slice(249) }];
		await mount(readPage());
		assert.match(document.body.textContent!, /已跳过/);
		const names = new Set<string>();
		for (let page = 1; page <= 5; page++) {
			const rows = document.querySelectorAll('[data-testid="reader-file"]');
			assert.equal(rows.length, 50);
			for (const row of rows) names.add(row.textContent!);
			if (page < 5) await click("main nav button:last-child");
		}
		assert.equal(names.size, 250);
		assert.match(document.querySelectorAll('[data-testid="reader-file"]')[49]!.textContent!, /249\.pdf.*处理中/);
		roots[1] = { ...roots[1]!, status: "idle" };
		const requestsBefore = requests.length;
		await act(async () => { context.mock.timers.tick(5000); });
		assert.equal(requests.length, requestsBefore);
		assert.match(document.querySelectorAll('[data-testid="reader-file"]')[49]!.textContent!, /处理中/);
		const refresh = [...document.querySelectorAll<HTMLButtonElement>("main button")].find((item) => item.textContent === "刷新")!;
		await act(async () => { refresh.click(); });
		assert.doesNotMatch(document.querySelectorAll('[data-testid="reader-file"]')[49]!.textContent!, /处理中/);
		const settledRequests = requests.length;
		await act(async () => { context.mock.timers.tick(10_000); });
		assert.equal(requests.length, settledRequests);
	});

	it("refreshes automatically after adding and finishing a scan", async () => {
		roots = [];
		let finishScan!: (result: Response) => void;
		afterScan = () => new Promise((resolve) => { finishScan = resolve; });
		await mount(readPage());
		await click('[data-testid="reader-add-folder"]');
		await act(async () => { offerLibraryPaths([library.path]); });
		roots = [{ ...library, status: "scanning", files: [] }];
		await submitChoice();
		assert.match(document.querySelector("main")!.textContent!, /处理中/);
		await click('[aria-label="关闭资料库"]');
		await act(async () => { finishScan(Response.json({ roots: [library] })); });
		assert.equal(document.querySelectorAll('[data-testid="reader-file"]').length, 2);
		assert.equal(requests.filter((entry) => entry.url === "/api/library?afterScan").length, 1);
	});

	it("shows a preview’s 500 reason and distinguishes an actual empty page after retry", async () => {
		preview = async () => Response.json({ ok: false, error: "PDF parse failed on page 7" }, { status: 500 });
		await mount(readPage("filePath=chapter.pdf"));
		const article = document.querySelector('[data-testid="reader-article"]')!;
		assert.match(article.querySelector('[role="alert"]')!.textContent!, /加载失败：PDF parse failed on page 7/);
		assert.doesNotMatch(article.textContent!, /没有可选的文字|正在打开/);
		preview = async () => Response.json({ ok: true, title: "Chapter", page: 1, totalPages: 1, kind: "pdf" });
		await click('[role="alert"] button');
		assert.match(article.textContent!, /这一页没有可选的文字/);
		assert.equal(article.querySelector('[role="alert"]'), null);
	});

	it("leaves the loading state when offline even if the preview request is still pending", async () => {
		preview = (signal) => new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
		await mount(readPage("filePath=chapter.pdf"));
		assert.match(document.querySelector('[role="status"]')!.textContent!, /正在打开/);
		await act(async () => { window.dispatchEvent(new window.Event("offline")); });
		assert.match(document.querySelector('[role="alert"]')!.textContent!, /网络连接已断开/);
		assert.equal(document.querySelector('[role="status"]'), null);
	});
});

it("parses pasted local paths one per line without breaking spaces or backslashes", () => {
	assert.deepEqual(pastedLibraryPaths('"G:\\学习资料\\"\r\n\n`G:\\notes\\my chapter.pdf`\n /home/me/notes '), [
		"G:\\学习资料\\", "G:\\notes\\my chapter.pdf", "/home/me/notes",
	]);
});

it("localizes known skip reasons and preserves unknown OS diagnostics", () => {
	const zh = createT("zh-CN");
	assert.match(libraryReason("Scanned PDF: no text layer", zh), /扫描版 PDF/);
	assert.match(libraryReason("Unsupported format", zh), /暂不支持/);
	assert.match(libraryReason("File exceeds 25 MB", zh), /超过 25 MB/);
	assert.match(libraryReason("Symbolic links are not followed during directory scans.", zh), /符号链接/);
	assert.equal(libraryReason("ENOENT: G:\\removed.pdf", zh), "ENOENT: G:\\removed.pdf");
});

it("renders bridge, expanded and evidence reasons in both interface languages", () => {
	const result: RecallResult = {
		kind: "source", id: "source", title: "Material", snippet: "Passage", score: 1,
		reasons: (["bridge", "expanded", "evidence"] as const).map((code) => ({ code, detail: `reason:${code}` })),
	};
	for (const locale of ["en", "zh-CN"] as const) {
		const html = renderToStaticMarkup(wrap(<RecallReasons result={result} />, locale));
		for (const reason of result.reasons) assert.ok(html.includes(createT(locale)(`recall.reason.${reason.code}`)));
	}
});
