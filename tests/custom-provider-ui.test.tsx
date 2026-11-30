import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { CustomEndpointSetup } from "../components/settings/custom-endpoint-setup.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLElement | undefined;
async function mount(onSaved: () => void, requests: RequestInit[] = []) {
	globalThis.fetch = async (input, init) => {
		assert.match(String(input), /^\/api\/custom-provider(?:\?authMode=apiKey)?$/);
		if (init?.method === "POST") {
			requests.push(init);
			return Response.json({ ok: true });
		}
		return Response.json({ baseUrl: "http://fixture.invalid/v1", authMode: "keyless", keySource: "none", keyPresent: false, keyReuseRequired: false, manualModels: ["fixture-model"] }, { headers: { etag: '"fixture"' } });
	};
	host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
	await act(async () => root!.render(<InteractionLayersProvider><CustomEndpointSetup onSaved={onSaved} /></InteractionLayersProvider>));
}
function element<T extends HTMLElement = HTMLElement>(id: string) {
	const node = document.querySelector<T>(`[data-testid="${id}"]`);
	assert.ok(node, id);
	return node;
}
async function selectMode(value: string) {
	const select = element("custom-auth-mode");
	Object.defineProperty(select, "value", { value, configurable: true });
	await act(async () => select.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
}
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined; globalThis.fetch = originalFetch; });

test("first setup offers a masked key input only in API key mode", async () => {
	await mount(() => assert.fail("unexpected save"));
	assert.equal(document.querySelector('[data-testid="custom-key-input"]'), null);
	await selectMode("apiKey");
	assert.equal(element<HTMLInputElement>("custom-key-input").type, "password");
	await selectMode("keyless");
	assert.equal(document.querySelector('[data-testid="custom-key-input"]'), null);
});

test("first setup saves the endpoint and manual model IDs and advances without a version header", async () => {
	const requests: RequestInit[] = [];
	let saved = 0;
	await mount(() => { saved++; }, requests);
	await act(async () => element("custom-save").click());
	assert.equal(saved, 1);
	assert.equal(requests.length, 1);
	const [request] = requests;
	assert.ok(request);
	assert.equal(new Headers(request.headers).has("if-match"), false);
	assert.deepEqual(JSON.parse(String(request.body)), {
		baseUrl: "http://fixture.invalid/v1", authMode: "keyless", reuseKey: false, manualModels: "fixture-model",
	});
});
