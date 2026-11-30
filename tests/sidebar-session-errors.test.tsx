import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppShell, SidebarProvider } from "../components/sidebar.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { SOURCE_DRAG_TYPE } from "../components/source-folder-tree.tsx";
import { I18nProvider } from "../lib/i18n/index.ts";
import type { ChatListItem, SourceDirectory } from "../src/core/index.ts";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const fixtureTime = "2026-10-01T00:00:00.000Z";
const chat: ChatListItem = { id: "one", title: "保留这节课", createdAt: fixtureTime, updatedAt: fixtureTime,
	kind: "teach", messageCount: 0, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false };
const directory: SourceDirectory = {
	organization: { version: 1, folders: [
		{ id: "first", name: "原文件夹", parentId: null, createdAt: fixtureTime },
		{ id: "target", name: "目标文件夹", parentId: null, createdAt: fixtureTime },
	], placements: { one: { folderId: "first" } } },
	sources: [],
};

test("sidebar retains its last list and reports load, rename and drag failures", async (t) => {
	const savedGlobals = new Map(["localStorage", "matchMedia", "ResizeObserver"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	t.after(() => {
		for (const [key, descriptor] of savedGlobals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	Object.assign(globalThis, {
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	});
	let loadFailed = true;
	const moves: unknown[] = [];
	const renames: unknown[] = [];
	const fixture = await mountPluginChrome({ activate() {} },
		<I18nProvider initialLocale="zh-CN">
			<AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}>
				<SidebarProvider><AppShell><main /></AppShell></SidebarProvider>
			</AppearanceProvider>
		</I18nProvider>, {
			pathname: "/chat/one",
			prepareDom(dom) {
				Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 1000 });
				Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
				const values = new Map([["lh:sidebar-open-folders", '["first","target"]']]);
				const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
				Object.defineProperty(dom.window, "localStorage", { configurable: true, value: storage });
				Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
				const properties = [
					[dom.window.HTMLInputElement.prototype, "select", () => {}],
					[dom.window.HTMLElement.prototype, "scrollHeight", 0],
					[dom.window.HTMLElement.prototype, "clientHeight", 0],
				] as const;
				const saved = properties.map(([prototype, key, value]) => {
					const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
					Object.defineProperty(prototype, key, { configurable: true, value });
					return { prototype, key, descriptor };
				});
				return () => {
					for (const { prototype, key, descriptor } of saved) {
						if (descriptor) Object.defineProperty(prototype, key, descriptor);
						else Reflect.deleteProperty(prototype, key);
					}
				};
			},
			fetch: async (input, init) => {
				const url = String(input);
				if (url === "/api/chats?scope=all") {
					return loadFailed ? Response.json({ error: "会话目录无法读取" }, { status: 500 }) : Response.json({ chats: [chat] });
				}
				if (url === "/api/chats/one" && init?.method === "PUT") {
					renames.push(JSON.parse(String(init.body)));
					return Response.json({ error: "会话文件无法写入" }, { status: 500 });
				}
				if (url === "/api/graph/sources") {
					if (init?.method !== "POST") return Response.json(directory);
					moves.push(JSON.parse(String(init.body)));
					return Response.json({ error: "目录拒绝移动" }, { status: 400 });
				}
				if (url === "/api/review") return Response.json({ now: fixtureTime, groups: [], dueReviews: [], dueNew: [], newBacklog: 0, sessionPicks: [], scheduled: [], stats: { scheduled: 0 } });
				return Response.json({});
			},
		},
	);
	const doc = fixture.document;
	const find = (id: string) => doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);
	const refresh = async () => { await act(async () => { window.dispatchEvent(new CustomEvent("lh:turn-state", { detail: { id: "one", running: false } })); }); };
	try {
		for (const [id, href, label] of [["studio-entry", "/studio", "工作室"], ["walk-entry", "/walk", "音频漫步"]] as const) {
			const entry = find(id);
			assert.equal(entry?.getAttribute("href"), href);
			assert.equal(entry?.textContent, label);
			assert.ok(entry?.querySelector("svg"));
		}
		assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /加载失败：会话目录无法读取/);
		assert.doesNotMatch(find("session-list")?.textContent ?? "", /加载中|暂无会话/);
		loadFailed = false;
		await refresh();
		assert.match(find("session-row")?.textContent ?? "", /保留这节课/);
		assert.equal(doc.querySelector('[role="alert"]'), null);
		loadFailed = true;
		await refresh();
		assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /加载失败：会话目录无法读取/);
		assert.match(find("session-row")?.textContent ?? "", /保留这节课/);

		await fixture.click(find("session-actions")!);
		await fixture.click(find("ctx-rename")!);
		const input = find("session-rename-input")!;
		await act(async () => { input.dispatchEvent(new window.Event("focusout", { bubbles: true })); });
		assert.deepEqual(renames, [{ title: chat.title }]);
		assert.match(doc.body.textContent!, /改名失败：会话文件无法写入/);
		assert.match(find("session-row")?.textContent ?? "", /保留这节课/);

		const target = find("sidebar-folder-branch-target")!;
		for (const item of [{ kind: "source", id: "one" }, { kind: "folder", id: "first" }]) {
			const dataTransfer = { types: [SOURCE_DRAG_TYPE], getData: () => JSON.stringify(item), dropEffect: "" };
			for (const type of ["dragover", "drop"]) {
				const event = new window.Event(type, { bubbles: true, cancelable: true });
				Object.assign(event, { dataTransfer });
				await act(async () => { target.dispatchEvent(event); });
			}
			assert.match(find("sidebar-folder-error")?.textContent ?? "", /目录拒绝移动/);
			assert.ok(find("sidebar-folder-branch-first")?.contains(find("session-row")!));
			assert.equal(target.contains(find("sidebar-folder-branch-first")!), false);
			assert.equal(find("sidebar-folder-row-target")?.getAttribute("data-drop-active"), "false");
		}
		assert.deepEqual(moves, [
			{ action: "move", kind: "source", id: "one", parentId: "target" },
			{ action: "move", kind: "folder", id: "first", parentId: "target" },
		]);
	} finally {
		await fixture.close();
	}
});
