// Run mobile-viewport.browser.mjs --seed before seeding these two sessions.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const data = resolve(import.meta.dirname, "../.fixture-zx-g75/data/chats");
const [mode, shots] = process.argv.slice(2);
const ids = { practice: "zx_g76_practice", quiz: "zx_g76_quiz" };
const numericQuestion = "本轮记录的标准样长度是多少？";
const base = process.env.LH_BROWSER_TEST_URL ?? "http://127.0.0.1:35675";
const question = "哪种做法能区分仪器漂移和材料热膨胀？";
const statement = "为什么材料的热膨胀率会影响测量结果？";
const lesson = "用同一台仪器交替测量标准样和待测样。";
const text = value => ({ type: "text", text: value });
const option = "在相同温度下交替测量标准样和待测样";
const explanation = "标准样提供独立参照，可识别共同的仪器漂移。";
const practiceFeedback = "判断正确：温差相同时，长度变化还取决于样品的初始长度。";
const practiceAnswer = "应比较相同温差下的相对长度变化。";
const quizAnswer = "标准样的结果可以用于校正。";
const followUp = "如果温度变化不均匀怎么办？";
const read = id => JSON.parse(readFileSync(join(data, id + ".json"), "utf8"));
const write = record => writeFileSync(join(data, record.id + ".json"), JSON.stringify(record));

const g75 = read("zx_g75_practice");
const originalPose = g75.messages.find(message => message.id === "problem");
const assistant = (id, content, stopReason = "stop") => ({ ...originalPose, id, content, stopReason });
const result = (id, toolCallId, toolName, details) => ({
	id, role: "toolResult", toolCallId, toolName, details, content: [text("Acknowledged")], isError: false, timestamp: 2,
});
const call = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });

if (mode === "--seed") {
	const steps = "\n\n1. 比较相同温差下的长度变化。\n2. 说明初始长度如何影响测量。";
	const practice = assistant("problem", [text(lesson), call("sample-problem", "problem", {
		statement: statement + steps, mode: "recall", modelSolution: "按公式 $\\Delta L = \\alpha L_0 \\Delta T$ 比较。",
	})], "toolUse");
	const prior = g75.messages.slice(0, -2);
	write({ ...g75, id: ids.practice, messages: [...prior, practice, result("posed-practice", "sample-problem", "problem", null)] });
	const quiz = assistant("quiz", [text(lesson), call("sample-quiz", "quiz", {
		type: "predict", question, options: [{ label: option }, { label: "只测一次待测样" }], correctAnswer: option, explanation,
	})], "toolUse");
	write({ ...g75, id: ids.quiz, kind: "teach", title: "教学小测验", messages: [...prior, quiz] });
	const probeDone = assistant("probe-done", [call("done", "probe_done", {})], "toolUse");
	const numeric = { answerType: "numeric", question: numericQuestion, explanation, numericAnswer: 100, absoluteTolerance: 1, unit: "m" };
	for (const tool of ["quiz", "probe"]) {
		const check = tool === "quiz";
		const args = check ? { ...numeric, type: "check", nodeId: "sample-length" } : numeric;
		const ask = assistant("numeric", [text(lesson), call("sample-numeric", tool, args)], "toolUse");
		write({ ...g75, id: "zx_g76_numeric_" + tool, kind: "teach", title: check ? "教学小测验" : "摸底小测验",
			messages: [...prior, ...(check ? [probeDone, result("probe-ack", "done", "probe_done", { ok: true })] : []), ask] });
	}
	process.exit(0);
}

const { devices, webkit } = createRequire(import.meta.url)("playwright");
const browser = await webkit.launch();
const viewport = { width: 390, height: 844 };
const context = await browser.newContext({ ...devices["iPhone 13"], viewport, deviceScaleFactor: 1, locale: "zh-CN", reducedMotion: "reduce" });
const screenshot = async (page, name, clip) => {
	if (!shots) return;
	mkdirSync(shots, { recursive: true });
	await page.screenshot({ path: join(shots, name + ".png"), style: "nextjs-portal { display: none !important; }", ...(clip ? { clip } : {}) });
};

if (mode === "--before") {
	try {
		for (const [name, id] of Object.entries(ids)) {
			const page = await context.newPage();
			await page.goto(base + "/chat/" + id);
			const dock = page.locator(".lh-session-dock");
			await dock.getByText(name === "practice" ? statement : question, { exact: true }).waitFor();
			await screenshot(page, name + "_01_改前");
			if (name === "practice") assert.equal(await page.getByText(statement, { exact: true }).count(), 2);
			await page.close();
		}
		console.log("改前 / iPhone 13 WebKit 393×793：练习题题干节点 2，教学小测验位于底部。");
	} finally { await browser.close(); }
	process.exit(0);
}

assert.equal(mode, "--after");
try {
	for (const [name, id] of Object.entries(ids)) {
		const isPractice = name === "practice";
		const page = await context.newPage();
		const record = read(id);
		const sent = [];
		let streams = 0;
		await page.route("**/api/models", async route => {
			const response = await route.fetch();
			const catalog = await response.json();
			await route.fulfill({ response, json: { ...catalog, providers: catalog.providers.map(provider => ({ ...provider, keyPresent: true })) } });
		});
		await page.route("**/api/chat", async route => {
			const { chatId, input } = route.request().postDataJSON();
			assert.equal(chatId, id);
			sent.push(input);
			if (input.type === "thinking") {
				record.messages.push(
					{ id: "submitted-thinking", role: "custom", customType: "practice-thinking", content: input.text, display: true,
						details: { problemCallId: input.problemCallId, text: input.text }, timestamp: 3 },
					assistant("verdict", [call("conclude", "conclude", { outcome: "solved", verdict: practiceFeedback })], "toolUse"),
					result("concluded", "conclude", "conclude", null),
					assistant("practice-reply", [text("还可以用标准样复核这个结果。")]),
				);
			} else if (input.type === "answer") {
				record.messages.push(result("submitted-answer", input.toolCallId, "quiz", input.answer),
					assistant("quiz-reply", [text("交替测量能让参照更可靠。")]));
			} else if (input.type === "text") {
				record.messages.push({ id: "follow-up", role: "user", content: input.text, timestamp: 4 },
					assistant("follow-up-reply", [text("可以沿样品布置多个测温点。")]));
			}
			await route.fulfill({ status: 202, json: { accepted: true } });
		});
		await page.route("**/api/chats/" + id + "*", route => {
			if (new URL(route.request().url()).search) return route.continue();
			return route.fulfill({ json: { ...record, turnInFlight: false } });
		});
		await page.route("**/api/chats/" + id + "/stream", route => {
			streams++;
			// The first response closes after the write-ahead acknowledgement.
			// SessionModel should refresh and reattach without posting the input again.
			return route.fulfill({ contentType: "text/event-stream", body: streams === 1 ? ": disconnected\n\n" : "data: [DONE]\n\n" });
		});
		await page.goto(base + "/chat/" + id);
		const pane = page.locator(".lh-session-scroll");
		const dock = page.locator(".lh-session-dock");
		const questionCard = pane.locator("[data-inline-question]");
		const stem = questionCard.getByText(isPractice ? statement : question, { exact: true });
		const reference = dock.getByTestId("inline-question-reference");
		const editor = dock.locator("[data-testid=composer] [contenteditable=true]");
		await reference.waitFor();
		await stem.waitFor();
		await editor.waitFor();
		await reference.tap();
		await page.waitForFunction(() => {
			const a = document.querySelector("[data-inline-question]").getBoundingClientRect();
			const b = document.querySelector(".lh-session-scroll").getBoundingClientRect();
			return a.top >= b.top - 2 && a.top < b.bottom;
		});
		assert.equal(await page.getByText(isPractice ? statement : question, { exact: true }).count(), 1);
		assert.equal(await dock.getByText(isPractice ? statement : question, { exact: true }).count(), 0);
		const nav = page.getByTestId("mobile-bottom-nav");
		await nav.getByRole("link", { name: "会话", exact: true }).waitFor();
		assert.equal(await nav.locator('[aria-current="page"]').innerText(), "会话");
		if (isPractice) {
			assert.equal(await questionCard.getByRole("button", { name: "提交思路", exact: true }).count(), 0);
			assert.equal(await dock.getByRole("button", { name: "发送", exact: true }).count(), 1);
		}
		await screenshot(page, name + "_02_读题");

		if (!isPractice) await questionCard.getByRole("radio", { name: option }).tap();
		else await questionCard.getByText("比较相同温差下的长度变化。", { exact: true }).waitFor();
		await editor.tap();
		await nav.waitFor({ state: "hidden" });
		const draft = isPractice ? practiceAnswer : quizAnswer;
		await editor.fill(draft);
		await editor.evaluate(element => {
			element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
			element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
		});
		assert.equal(sent.length, 0);
		if (isPractice) {
			await screenshot(page, "iphone13-chat-inline-card");
			await editor.blur();
			await nav.waitFor({ state: "visible" });
			assert.equal(await editor.textContent(), draft);
			await editor.focus();
			await nav.waitFor({ state: "hidden" });
		}
		const height = 413;
		const offset = viewport.height - height;
		await page.evaluate(({ offset, height }) => {
			Object.defineProperties(window.visualViewport, {
				height: { configurable: true, value: height }, offsetTop: { configurable: true, value: offset },
			});
			window.visualViewport.dispatchEvent(new Event("resize"));
		}, { height, offset });
		await page.waitForFunction(offset => Math.abs(document.body.getBoundingClientRect().top - offset) < 2, offset);
		await editor.blur();
		assert.equal(await nav.isVisible(), false);
		await pane.evaluate(element => { element.scrollTop = 0; });
		assert.equal(await dock.getByTestId("practice-dock-bar").count() + await dock.getByTestId("question-dock-bar").count(), 0);
		assert.equal(await editor.textContent(), draft);
		await reference.tap();
		await page.waitForFunction(() => {
			const a = document.querySelector("[data-inline-question]").getBoundingClientRect();
			const b = document.querySelector(".lh-session-scroll").getBoundingClientRect();
			return a.top >= b.top - 2 && a.top < b.bottom;
		});
		assert.equal(await editor.textContent(), draft);
		const keyboardGeometry = await editor.boundingBox();
		assert.ok(keyboardGeometry.y >= offset && keyboardGeometry.y + keyboardGeometry.height <= viewport.height);
		await screenshot(page, name + "_03_键盘与答题", { x: 0, y: offset, width: viewport.width, height });
		await page.evaluate(height => {
			Object.defineProperties(window.visualViewport, {
				height: { configurable: true, value: height }, offsetTop: { configurable: true, value: 0 },
			});
			window.visualViewport.dispatchEvent(new Event("resize"));
		}, viewport.height);

		const submit = isPractice ? dock.getByRole("button", { name: "发送", exact: true }) : questionCard.locator("button[type=submit]");
		await submit.waitFor({ state: "visible" });
		assert.ok(await submit.isEnabled());
		if (isPractice) {
			await editor.focus();
			await submit.tap();
		} else {
			await submit.evaluate(button => { button.click(); button.click(); });
		}
		const feedbackCard = isPractice
			? pane.getByTestId("problem-card").filter({ hasText: statement })
			: pane.getByTestId("answered-card");
		await feedbackCard.getByText(isPractice ? practiceFeedback : explanation, { exact: true }).waitFor({ timeout: 10000 }).catch(async error => {
			console.error(name, "posts:", sent.map(input => input.type), "transcript:", (await pane.innerText()).slice(-900));
			throw error;
		});
		await page.waitForFunction(() => !document.querySelector("[data-testid=inline-question-reference]"));
		await feedbackCard.getByText(draft, { exact: true }).waitFor();
		assert.equal(await page.getByText(isPractice ? statement : question, { exact: true }).count(), 1);
		assert.equal(await feedbackCard.getByText(draft, { exact: true }).count(), 1);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].type, isPractice ? "thinking" : "answer");
		assert.equal(sent[0].occurrence.toolCallId, isPractice ? "sample-problem" : "sample-quiz");
		await dock.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
		assert.ok(streams >= 2);
		await feedbackCard.getByText(isPractice ? practiceFeedback : explanation, { exact: true }).scrollIntoViewIfNeeded();
		await screenshot(page, name + "_04_同处反馈");

		await editor.fill(followUp);
		const reply = pane.getByText("可以沿样品布置多个测温点。", { exact: true });
		const followUpPost = page.waitForRequest(request => new URL(request.url()).pathname === "/api/chat" && request.method() === "POST");
		await dock.locator("form[data-testid=composer] button[type=submit]").tap();
		const followUpRequest = await followUpPost;
		assert.equal(followUpRequest.postDataJSON().input.type, "text");
		await reply.waitFor();
		await dock.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
		await reply.scrollIntoViewIfNeeded();
		assert.equal(sent.length, 2);
		assert.equal(sent[1].type, "text");
		assert.equal(sent[1].text, followUp);
		await screenshot(page, name + "_05_继续追问");
		console.log(name + " / iPhone 13 WebKit 390×844：题干 1，收展 0，跳回、草稿和导航隐藏通过，中文候选确认 0 次发送，断线恢复后仅 1 次作答写入，追问通过。");
		await page.close();
	}
	for (const tool of ["quiz", "probe"]) {
		const page = await context.newPage();
		const id = "zx_g76_numeric_" + tool;
		await page.route("**/api/chat", route => route.fulfill({ status: 503, body: "Fixture: submission inspected without running a model." }));
		await page.goto(base + "/chat/" + id);
		const card = page.locator(".lh-session-scroll [data-inline-question]");
		const reveal = card.getByTestId("teach-check-reveal");
		const number = card.locator("input[type=number]");
		if (tool === "quiz") {
			await reveal.waitFor();
			assert.equal(await number.isVisible(), false);
			const reading = page.locator(".lh-session-dock [data-testid=reading-thinking-field] [contenteditable=true]");
			await reading.fill("先看标准样的量程。");
			await reveal.tap();
			const relocated = card.locator("[data-testid=reading-thinking-field] [contenteditable=true]");
			await relocated.waitFor();
			assert.equal(await relocated.textContent(), "先看标准样的量程。");
		}
		await number.fill("100");
		const unit = card.getByTestId("numeric-answer-input").locator("input").nth(1);
		await unit.press("m");
		assert.equal(await unit.inputValue(), "m");
		await page.setViewportSize({ width: 820, height: viewport.height });
		const wideDock = page.locator(".lh-session-dock");
		const wideNumber = wideDock.locator("input[type=number]");
		await wideNumber.waitFor();
		assert.equal(await wideNumber.inputValue(), "100");
		assert.equal(await wideDock.getByTestId("numeric-answer-input").locator("input").nth(1).inputValue(), "m");
		await page.setViewportSize(viewport);
		await number.waitFor();
		assert.equal(await number.inputValue(), "100");
		assert.equal(await unit.inputValue(), "m");
		assert.equal(await page.getByText(numericQuestion, { exact: true }).count(), 1);
		const request = page.waitForRequest(req => new URL(req.url()).pathname === "/api/chat" && req.method() === "POST");
		await card.locator("button[type=submit]").tap();
		const { input } = (await request).postDataJSON();
		assert.equal(input.occurrence.toolName, tool);
		assert.equal(input.answer.correct, true);
		assert.equal(input.answer.response.numericValue, 100);
		assert.equal(input.answer.response.unit, "m");
		if (tool === "quiz") assert.equal(input.answer.readingThinking, "先看标准样的量程。");
		console.log(tool + " / 数值和单位均提交，原题型、判分和旋转前后的草稿保留" + (tool === "quiz" ? "，教学揭示与阅读草稿通过。" : "。"));
		await page.close();
	}
} finally {
	await browser.close();
}
