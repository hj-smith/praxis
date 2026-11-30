import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { parseHTML } from "linkedom";
import { AgentSection } from "../components/settings/agent-section.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { graphToolsEnabled, resolveSettings, type AgentSettings } from "../src/core/index.ts";
import { SEARCH_ENGINES } from "../src/core/search.ts";
import { installModalDom } from "./modal-dom.ts";

it("keyless settings keep Research and graph tools editable while the graph is off", async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map<string, PropertyDescriptor | undefined>();
	const reason = "No search engine is configured.";
	const bodies: Record<string, unknown> = {
		"/api/search": { available: false, engine: null, reason },
		"/api/keys": { keys: SEARCH_ENGINES.map(({ envVar }) => ({ id: envVar, present: false })) },
		"/api/models": { models: [], slots: { strong: null, cheap: null, vision: null } },
		"/api/settings/prompts": { prober: [], teacher: [], practice: [] },
	};
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.document,
		navigator: globals.navigator ?? { userAgent: "", platform: "" },
		HTMLElement: dom.window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string) => {
			assert.ok(url in bodies, `unexpected request: ${url}`);
			return new Response(JSON.stringify(bodies[url]));
		},
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	let written: AgentSettings | undefined;
	try {
		await act(async () => {
			root.render(<InteractionLayersProvider><AgentSection
				agent={{ tools: { research: true }, graphTools: { enabled: false } }}
				models={undefined}
				graph={{ enabled: false }}
				compaction={undefined}
				onSectionChange={(next) => { written = next; return true; }}
				onModelsChange={() => {}}
				onCompactionChange={() => true}
			/></InteractionLayersProvider>);
		});
		const row = document.querySelector<HTMLElement>('[data-testid="tool-row-research"]')!;
		const toggle = row.querySelector<HTMLButtonElement>('[data-testid="toggle-tool-research"]')!;
		assert.ok(toggle);
		assert.equal(toggle.hasAttribute("disabled"), false);
		assert.equal(toggle.getAttribute("aria-checked"), "true");
		assert.ok(!row.className.includes("opacity-40"));
		assert.ok(!row.textContent?.includes(reason), "search setup hint is no longer a research-disable hint");
		act(() => { toggle.click(); });
		assert.equal(written?.tools?.research, false, "the keyless toggle emits the same stored boolean");
		const graphToggle = document.querySelector<HTMLButtonElement>('[data-testid="graph-tools-row"] [role="switch"]')!;
		assert.equal(graphToggle.disabled, false);
		act(() => graphToggle.click());
		assert.equal(written?.graphTools?.enabled, true);
		for (const enabled of [false, true]) {
			assert.equal(graphToolsEnabled(resolveSettings({ version: 1, agent: written, graph: { enabled } })), enabled);
		}
		assert.ok(document.querySelector('[data-testid="search-engine-row"]')?.textContent?.includes(reason));
	} finally {
		act(() => { root.unmount(); });
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	}
});

const engineCases = [
	...SEARCH_ENGINES.map(engine => ({ ...engine, keyStatus: "present" })),
	...["missing", "error"].map(keyStatus => ({ ...SEARCH_ENGINES[0]!, keyStatus })),
];
for (const { id, label, envVar, keyStatus } of engineCases) {
it(`selecting ${label} saves the pin with key status ${keyStatus}`, async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.assign(dom.window, { innerWidth: 1280, innerHeight: 800 });
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map<string, PropertyDescriptor | undefined>();
	const bodies: Record<string, unknown> = {
		"/api/search": { available: keyStatus === "present", engine: id, reason: `search engine: ${id} (auto)` },
		"/api/keys": { keys: [{ id: envVar, present: keyStatus === "present" }] },
		"/api/models": { models: [], slots: { strong: null, cheap: null, vision: null } },
		"/api/settings/prompts": { prober: [], teacher: [], practice: [] },
	};
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.document,
		navigator: globals.navigator ?? { userAgent: "", platform: "" },
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		CustomEvent: dom.window.CustomEvent,
		requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
		fetch: async (url: string) => url === "/api/keys" && keyStatus === "error"
			? Response.json({ error: "auth.json: permission denied" }, { status: 500 })
			: Response.json(bodies[url]),
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const restoreModalDom = installModalDom(dom);
	const root = createRoot(document.getElementById("root")!);
	let written: AgentSettings | undefined;
	try {
		await act(async () => root.render(<InteractionLayersProvider><AgentSection agent={undefined} models={undefined} graph={undefined} compaction={undefined}
			onSectionChange={(next) => { written = next; return true; }} onModelsChange={() => {}} onCompactionChange={() => true} /></InteractionLayersProvider>));
		const trigger = document.querySelector<HTMLButtonElement>('[data-testid="search-engine-trigger"]')!;
		assert.ok(!trigger.hasAttribute("disabled"));
		if (keyStatus === "error") assert.match(document.querySelector('[data-testid="search-engine-row"] [role="alert"]')?.textContent ?? "", /auth\.json: permission denied/);
		await act(async () => trigger.click());
		const optionIds = [...document.querySelectorAll('[data-testid^="engine-option-"]')].map((row) => row.getAttribute("data-testid"));
		assert.deepEqual(optionIds, ["engine-option-auto", ...SEARCH_ENGINES.map(({ id }) => `engine-option-${id}`)]);
		const option = document.querySelector<HTMLButtonElement>(`[data-testid="engine-option-${id}"]`);
		assert.ok(option);
		assert.ok(option.textContent?.includes(label));
		if (keyStatus !== "error") assert.match(option.textContent ?? "", /key/);
		act(() => option.click());
		assert.deepEqual(written?.search, { engine: id });
		await act(async () => trigger.click());
		const auto = document.querySelector<HTMLButtonElement>('[data-testid="engine-option-auto"]')!;
		assert.ok(auto);
		act(() => auto.click());
		assert.equal(written?.search, undefined, "Automatic clears the explicit pin");
	} finally {
		act(() => root.unmount());
		restoreModalDom();
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	}
});
}
