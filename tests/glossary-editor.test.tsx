import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
const saved: unknown[] = [];
const previous = new Map<string, PropertyDescriptor | undefined>();
before(() => {
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const fetch = async (_url: string, init?: RequestInit) => {
		if (init?.method === "PUT") saved.push(JSON.parse(String(init.body)));
		return new Response(JSON.stringify({ terms: [] }), { headers: { "Content-Type": "application/json" } });
	};
	for (const [key, value] of Object.entries({ window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true, fetch })) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
});
after(() => { for (const [key, d] of previous) { if (d) Object.defineProperty(globalThis, key, d); else delete (globalThis as Record<string, unknown>)[key]; } });

// linkedom reports no type for a bare <input>; browsers say "text", which is what React listens to.
const type = (input: HTMLInputElement, text: string) => {
	input.setAttribute("type", "text");
	Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, text);
	input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("a term typed into both boxes is saved without leaving the field (ZX-07 4d)", async () => {
	const { createRoot } = await import("react-dom/client");
	const { GlossaryEditor } = await import("../components/language/glossary-editor.tsx");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => { root.render(<GlossaryEditor />); await pause(10); });
	const add = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Add term"))!;
	await act(async () => { add.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
	const [source, target] = [...host.querySelectorAll("input")] as HTMLInputElement[];
	await act(async () => { type(source!, "latent"); });
	await act(async () => { type(target!, "潜伏性的"); });
	await act(async () => { await pause(800); });
	assert.deepEqual(saved.at(-1), { terms: [{ source: "latent", target: "潜伏性的" }] });
	await act(async () => { await pause(1600); root.unmount(); });
	await pause(50);
});
