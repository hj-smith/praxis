import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Chat } from "../components/chat.tsx";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";
import { useNotifyHub, type createNotifyHub } from "../components/server-events.tsx";
import { inputAppends } from "../src/core/input-events.ts";
import { newUserMessage, type LhMessage } from "../src/core/native-messages.ts";
import { readComposerDraft } from "../components/composer-draft.ts";
import { PATH_SOURCE_ATTRIBUTE } from "../components/path-input-dom.ts";
import { collectCitations, serializeCitation } from "../src/core/citations.ts";
import type { PluginQuestionSnapshot } from "../src/core/plugin-questions.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

// Exercise Chat -> DockOverlay -> QuestionDock, not a test-authored notification bridge.
for (const thinking of [false, true]) for (const overflow of [false, true]) test(`production Chat isolates ${thinking ? "thinking" : "answer"} edits with fresh ${overflow ? "overflow" : "inline"} and shortcut actions`, async () => {
  let ownerRenders = 0, controller!: InteractionLayersController;
  // Count the actual component function without replacing its hooks or children.
  const TrackedChat = new Proxy(Chat, { apply(target, self, args) { ownerRenders++; return Reflect.apply(target, self, args); } });
  const messages: LhMessage[] = [{
    id: "question", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture", timestamp: 1,
    stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "text", text: "Unchanged synthetic lesson." }, { type: "toolCall", id: "pending", name: thinking ? "quiz" : "explain", arguments: thinking
      ? { type: "predict", question: "Choose the result", options: [{ label: "One", value: "one" }, { label: "Two", value: "two" }], correctAnswer: "one", explanation: "Fixture" }
      : { question: "Explain the result", correctAnswer: "Fixture" } }],
  }];
  function Session() {
    controller = useInteractionLayers();
    return <><KeyboardShortcuts /><TrackedChat chatId="one" title="Synthetic lesson" initialMessages={messages} /></>;
  }
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  // Fixed geometry: draft edits must not simulate legitimate dock-height updates.
  Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  const captured: { placement: string; text: string }[] = [];
  let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
  try {
    fixture = await mountPluginChrome({ activate(ctx) {
      ctx.registerAction({ id: "draft", name: "Read draft", shortcut: { scope: { sessions: ["teaching"] }, defaultBinding: "mod+shift+d" }, disabled(context) {
        if (context.surface !== "session" || context.view.input.type !== "answer") return true;
        return !(thinking ? context.view.input.draft.thinking : context.view.input.draft.text).trim();
      }, run(context) {
        if (context.surface === "session" && context.view.input.type === "answer") captured.push({ placement: context.placement, text: thinking ? context.view.input.draft.thinking : context.view.input.draft.text });
      } });
      ctx.placeAction({ id: "draft", actionId: "draft", location: "top-bar", sessions: ["teaching"] });
    } }, <Session />, {
      strictMode: true, pathname: "/chat/one", prepareDom(dom) {
        const prototype = dom.window.HTMLElement.prototype;
        const saved = [
          [dom.window, "location"], [dom.window, "localStorage"], [prototype, "getAnimations"], [prototype, "offsetWidth"],
        ].map(([object, key]) => ({ object: object as object, key: key as string, descriptor: Object.getOwnPropertyDescriptor(object, key as string) }));
        const values = new Map<string, string>();
        Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
        Object.defineProperty(dom.window, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } });
        Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
        Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
        return () => { for (const { object, key, descriptor } of saved) { if (descriptor) Object.defineProperty(object, key, descriptor); else Reflect.deleteProperty(object, key); } };
      }, fetch: async input => {
        const url = String(input);
        if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
        if (url === "/api/settings") return Response.json({});
        if (url === "/api/chats/one") return Response.json({ id: "one", messages });
        if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
        if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
        assert.fail(`Unexpected fixture request: ${url}`);
      },
    });
    const mounted = fixture;
    const editor = () => mounted.document.querySelector<HTMLElement>(`[data-testid="${thinking ? "thinking" : "answer"}-field"] [data-file-path-input]`)!;
    assert.ok(editor(), "production dock must expose the real field");
    await mounted.resize(overflow ? 120 : 2400);
    if (overflow) await mounted.click(mounted.document.querySelector<HTMLElement>('[aria-label="More plugin actions"]')!);
    const button = () => mounted.document.querySelector<HTMLButtonElement>('[data-plugin-action="fixture/draft"]')!;
    assert.equal(button().closest('[role="menu"]') !== null, overflow);
    assert.equal(button().disabled, true);
    const baseline = ownerRenders;
    const type = async (value: string) => { await act(async () => { editor().textContent = value; editor().dispatchEvent(new window.Event("input", { bubbles: true })); }); };
    for (let i = 1; i <= 12; i++) await type("a".repeat(i));
    assert.equal(button().disabled, false);
    await type(""); assert.equal(button().disabled, true);
    await type("latest draft"); assert.equal(button().disabled, false);
    assert.equal(ownerRenders, baseline, "draft notification must not invalidate production Chat");
    await mounted.click(button());
    await type("shortcut draft");
    const key = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(key, { key: "d", code: "KeyD", metaKey: true, shiftKey: true });
    await act(async () => { controller.captureKeyDown(key as KeyboardEvent); mounted.document.body.dispatchEvent(key); });
    assert.equal(key.defaultPrevented, true);
    assert.deepEqual(captured, [{ placement: "top-bar", text: "latest draft" }, { placement: "keyboard", text: "shortcut draft" }]);
    await mounted.render(null);
    assert.equal(mounted.owner.manager.shortcutPageContext(), undefined, "departed Chat must release its shortcut reader");
    await mounted.render(<Session />);
    assert.equal(editor().textContent, "", "re-entry must not retain the departed form's draft");
    const context = mounted.owner.manager.shortcutPageContext();
    assert.equal(context?.surface, "session");
    if (context?.surface === "session") { assert.equal(context.view.input.type, "answer"); if (context.view.input.type === "answer") assert.equal(thinking ? context.view.input.draft.thinking : context.view.input.draft.text, ""); }
  } finally {
    await fixture?.close();
    if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});

test("background chat refreshes retry independently and preserve the transcript and last session cost", async (t) => {
  const messages = [newUserMessage("Keep this conversation")];
  const stats = Promise.withResolvers<Response>();
  let statsFetches = 0;
  let jobsFetches = 0;
  const usage = { turns: [{ id: "turn", messageId: "output", at: new Date(0).toISOString(), model: "fixture:test", steps: [] }], pricing: { cost: 0.42, unpriced: 0, subscription: 0 } };
  let hub!: ReturnType<typeof createNotifyHub>;
  let failRecord = false;
  function Session() {
    hub = useNotifyHub()!;
    return <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />;
  }
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    fixture = await mountPluginChrome({ activate() {} }, <Session />, {
      pathname: "/chat/one",
      prepareDom({ window }) {
        Object.defineProperty(window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
        Object.defineProperty(window, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
        Object.defineProperty(window.HTMLElement.prototype, "getAnimations", { configurable: true, value: () => [] });
        return () => { Reflect.deleteProperty(window, "location"); Reflect.deleteProperty(window, "localStorage"); Reflect.deleteProperty(window.HTMLElement.prototype, "getAnimations"); };
      },
      fetch: async (input) => {
        const url = String(input);
        if (url === "/api/chats/one?view=stats") return ++statsFetches === 1 ? stats.promise
          : Response.json({ error: "stats file read denied" }, { status: 403 });
        if (url === "/api/chats/one") return failRecord
          ? Response.json({ error: "could not read the saved conversation" }, { status: 500 })
          : Response.json({ messages, ...usage });
        if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
        if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
        if (url === "/api/jobs?chatId=one") {
          if (++jobsFetches === 1) throw new TypeError("Failed to fetch");
          if (jobsFetches <= 6) return new Response("500 Internal Server Error", { status: 500 });
          return Response.json({ jobs: [], turnInFlight: false });
        }
        return Response.json({});
      },
    });
    const sync = () => act(async () => { hub.dispatch("record-changed", '{"chatId":"one"}'); });
    await sync();
    const cost = () => fixture!.document.querySelector('[data-testid="stats-cost"]')?.textContent;
    assert.match(cost() ?? "", /\$0\.42/);
    const before = cost();
    const alerts = () => Array.from(fixture!.document.querySelectorAll('[role="alert"]'), alert => alert.textContent);
    const advance = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
    await act(async () => stats.resolve(new Response("500 Internal Server Error", { status: 500 })));
    assert.deepEqual(alerts(), []);
    await advance(999);
    assert.equal(jobsFetches, 1);
    assert.equal(statsFetches, 1);
    await advance(1);
    assert.equal(jobsFetches, 2);
    assert.equal(statsFetches, 2);
    assert.deepEqual(alerts(), ["Could not refresh session stats: stats file read denied"]);
    const refreshJobs = async () => {
      await act(async () => { hub.dispatch("jobs-changed", '{"chatId":"one"}'); });
      await advance(250);
    };
    await refreshJobs();
    await advance(1000);
    assert.equal(jobsFetches, 4);
    assert.deepEqual(alerts(), ["Could not refresh session stats: stats file read denied"]);
    await refreshJobs();
    assert.equal(jobsFetches, 5);
    assert.deepEqual(alerts(), ["Could not refresh session stats: stats file read denied"]);
    await advance(1000);
    assert.equal(jobsFetches, 6);
    assert.ok(alerts().includes("Could not refresh session jobs: 500 Internal Server Error"));
    await refreshJobs();
    assert.equal(jobsFetches, 7);
    assert.equal(statsFetches, 2, "a 403 must not schedule another request");
    assert.deepEqual(alerts(), ["Could not refresh session stats: stats file read denied"]);
    failRecord = true;
    await sync();
    assert.equal(cost(), before);
    assert.match(fixture.document.body.textContent!, /Keep this conversation/);
    assert.match(fixture.document.body.textContent!, /Could not sync the conversation: could not read the saved conversation/);
    failRecord = false;
    await sync();
    assert.deepEqual(alerts(), []);
  } finally {
    t.mock.timers.reset();
    await fixture?.close();
    if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});

test("a composer restores and sends a long annotated quotation after a session remount", async () => {
  const occurrence = { messageId: "pose", contentIndex: 0, toolCallId: "call", toolName: "plugin_code" };
  const questionInput = { question: "Code?", payload: {} };
  const question: PluginQuestionSnapshot = { protocolVersion: 1, questionId: "q1", pluginId: "fixture", typeId: "code", label: "Code", contractVersion: 1, variant: "probe", showThinking: false, requiresAnswerRefinement: false, occurrence, input: questionInput, questionSchema: { type: "object" }, answerSchema: { type: "string" } };
  let messages: LhMessage[] = [{ ...fauxAssistantMessage([fauxToolCall(occurrence.toolName, questionInput, { id: occurrence.toolCallId })], { stopReason: "toolUse" }), id: occurrence.messageId, lhQuestions: { "0": question } }];
  const comment = "注".repeat(20_000);
  const citation = serializeCitation({ version: 1, chatId: "one", messageId: "pose", text: "引用", start: 0, end: 2, prefix: "", suffix: "", comment });
  const text = `我想先问个别的 ${citation}`;
  const persisted = new Map<string, string>();
  let failDraftStorage = false;
  const input = { type: "text" as const, text };
  const posts: unknown[] = [];
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
  let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
  try {
    fixture = await mountPluginChrome({ activate() {} }, <Chat chatId="one" title="Synthetic lesson" initialMessages={messages} />, {
      pathname: "/chat/one",
      prepareDom({ window }) {
        Object.defineProperty(window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
        const checkStorage = (key: string) => {
          if (failDraftStorage && key.startsWith("lh:composer-draft:")) throw new Error("Draft storage unavailable");
        };
        Object.defineProperty(window, "localStorage", { configurable: true, value: {
          getItem: (key: string) => { checkStorage(key); return persisted.get(key) ?? null; },
          setItem: (key: string, value: string) => { checkStorage(key); persisted.set(key, value); },
          removeItem: (key: string) => { checkStorage(key); persisted.delete(key); },
        } });
        Object.defineProperty(window.HTMLElement.prototype, "getAnimations", { configurable: true, value: () => [] });
        return () => { Reflect.deleteProperty(window, "location"); Reflect.deleteProperty(window, "localStorage"); Reflect.deleteProperty(window.HTMLElement.prototype, "getAnimations"); };
      },
      fetch: async (url, request) => {
        if (request?.method === "POST") {
          posts.push({ url, body: JSON.parse(String(request.body)) });
          messages = [...messages, ...inputAppends({ messages }, input)];
          return new Response("data: [DONE]\n\n");
        }
        if (url === "/api/models") return Response.json({ providers: [{ id: "fixture", name: "Fixture", keyPresent: true }], models: [], slots: {} });
        if (url === "/api/settings") return Response.json({});
        if (url === "/api/chats/one") return Response.json({ id: "one", messages, turnInFlight: false });
        if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
        if (url === "/api/jobs?chatId=one" || url === "/api/jobs?chatId=other") return Response.json({ jobs: [], turnInFlight: false });
        if (url === "/api/chats/other") return Response.json({ id: "other", messages: [] });
        if (url === "/api/chats/other/side-chats") return Response.json({ threads: [] });
        assert.fail(`Unexpected fixture request: ${url}`);
      },
    });
    const composer = fixture.document.querySelector<HTMLElement>('[data-testid="composer"]')!;
    const editor = composer.querySelector<HTMLElement>("[data-file-path-input]")!;
    const button = composer.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    assert.equal(button.disabled, true);
    await act(async () => { editor.textContent = text; editor.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.equal(button.disabled, false);
    assert.equal(readComposerDraft("one"), text);
    await fixture.render(null);
    await fixture.render(<Chat key="other" chatId="other" title="Other lesson" initialMessages={[]} />);
    const other = fixture.document.querySelector<HTMLElement>('[data-testid="composer"] [data-file-path-input]')!;
    assert.equal(other.textContent, "");
    await act(async () => { other.textContent = "Independent draft"; other.dispatchEvent(new window.Event("input", { bubbles: true })); });
    await fixture.render(<Chat key="one" chatId="one" title="Synthetic lesson" initialMessages={messages} />);
    const restored = fixture.document.querySelector<HTMLElement>('[data-testid="composer"]')!;
    const chip = restored.querySelector(`[${PATH_SOURCE_ATTRIBUTE}]`);
    assert.equal(chip?.getAttribute(PATH_SOURCE_ATTRIBUTE), citation);
    assert.ok(collectCitations(readComposerDraft("one")!)[0]?.citation.comment === comment, "the full annotation survives the remount");
    assert.equal(readComposerDraft("other"), "Independent draft");
    await act(async () => { restored.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
    assert.deepEqual(posts, [{ url: "/api/chat", body: { chatId: "one", input } }]);
    assert.deepEqual(messages.slice(-2).map(message => message.role), ["toolResult", "user"]);
    assert.equal(readComposerDraft("one"), null);
    assert.equal(readComposerDraft("other"), "Independent draft");

    failDraftStorage = true;
    await fixture.render(<Chat key="other" chatId="other" title="Other lesson" initialMessages={[]} />);
    const unsaved = fixture.document.querySelector<HTMLElement>('[data-testid="composer"] [data-file-path-input]')!;
    assert.equal(unsaved.textContent, "");
    await act(async () => { unsaved.textContent = "Still editable"; unsaved.dispatchEvent(new window.Event("input", { bubbles: true })); });
    assert.equal(unsaved.textContent, "Still editable");
    assert.equal(fixture.document.querySelector<HTMLButtonElement>('[data-testid="composer"] button[aria-label="Send"]')?.disabled, false);
    assert.throws(() => readComposerDraft("other"), /Draft storage unavailable/);
  } finally {
    await fixture?.close();
    if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver); else Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});
