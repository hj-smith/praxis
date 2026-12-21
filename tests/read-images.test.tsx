import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ToolCallCard } from "../components/artifacts/tool-call-card.tsx";
import { bindStoredReadContents, storedReadContent, toolResultImages } from "../components/stored-read-images.ts";
import { SessionMermaidContext, type SessionImage } from "../components/session-overlay.tsx";
import { projectView } from "../src/core/view.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	React, window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
});

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("toolResultImages accepts only valid raster image blocks", () => {
	assert.equal(toolResultImages([
		{ type: "text", text: "caption" },
		{ type: "image", mimeType: "image/png", data: PNG_BASE64 },
		{ type: "image", mimeType: "image/svg+xml", data: PNG_BASE64 },
		{ type: "image", mimeType: "image/png", data: "not base64!!!" },
	]).length, 1);
});

test("bindStoredReadContents binds saved read image results and ToolCallCard previews them when expanded", async () => {
	const canonical: readonly LhMessage[] = Object.freeze([
		{
			id: "m1",
			role: "assistant",
			content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes/spectrum.png" } }],
			stopReason: "toolUse",
			timestamp: 1,
			provider: "openai",
			model: "test",
		} as unknown as LhMessage,
		{
			id: "m2",
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [
				{ type: "text", text: "Read image file notes/spectrum.png" },
				{ type: "image", mimeType: "image/png", data: PNG_BASE64 },
			],
			details: { path: "notes/spectrum.png" },
			isError: false,
			timestamp: 2,
		} as unknown as LhMessage,
	]);

	const view = projectView(canonical);
	bindStoredReadContents(view, canonical);
	const part = view[0]!.parts.find((p) => p.type === "tool-read")!;
	assert.ok(part);
	assert.ok(storedReadContent(part));

	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	let opened: SessionImage | undefined;
	try {
		await act(async () => root.render(
			<SessionMermaidContext.Provider value={{ openMermaid: () => {}, openFigure: () => {}, openImage: (img) => { opened = img; } }}>
				<ToolCallCard part={part as Parameters<typeof ToolCallCard>[0]["part"]} />
			</SessionMermaidContext.Provider>,
		));
		// Collapsed by default: no <img> mounted yet
		assert.equal(host.querySelector("img"), null);

		const details = host.querySelector("details")!;
		details.open = true;
		await act(async () => { details.dispatchEvent(new dom.window.Event("toggle")); });

		const img = host.querySelector("img")!;
		assert.ok(img, "opening the READ trace renders the saved image");
		assert.equal(img.getAttribute("src"), `data:image/png;base64,${PNG_BASE64}`);
		assert.equal(img.getAttribute("alt"), "spectrum.png");
		assert.equal(host.querySelector("figcaption")?.textContent, "spectrum.png");

		Object.defineProperty(img, "naturalWidth", { value: 64 });
		Object.defineProperty(img, "naturalHeight", { value: 48 });
		await act(async () => { host.querySelector("button")!.click(); });
		assert.equal(opened?.label, "spectrum.png");
		assert.equal(opened?.width, 64);
		assert.equal(opened?.height, 48);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
