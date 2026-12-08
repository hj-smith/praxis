// Keep the public sign-in page independent of the authenticated app shell.
export function GET() {
	return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>连接这台电脑 · Praxis</title>
	<link rel="icon" href="/icons/icon-192.png">
	<style>
		:root { color-scheme: light dark; --ground: #f6f7f1; --panel: #fff; --ink: #1f2a1f; --muted: #53614f; --rule: #d9ddd0; --field: #899582; --accent: #942392; --on-accent: #fff; --focus: #2a7ab0; --error: #a12d24; }
		@media (prefers-color-scheme: dark) {
			:root { --ground: #142019; --panel: #1b2a20; --ink: #e8eee2; --muted: #a8b7a1; --rule: #3b4c3b; --field: #83967e; --accent: #d778d4; --on-accent: #241326; --focus: #78bde8; --error: #ffa89c; }
		}
		* { box-sizing: border-box; }
		body { min-height: 100dvh; margin: 0; padding: clamp(24px, 8vw, 56px) 20px; display: grid; place-items: center; background: var(--ground); color: var(--ink); font: 1rem/1.65 Barlow, "Noto Sans SC", "Microsoft YaHei", system-ui, sans-serif; }
		main { width: min(100%, 26rem); padding: clamp(24px, 6vw, 36px); background: var(--panel); border: 1px solid var(--rule); border-radius: 12px; }
		header { margin-bottom: 24px; }
		img { display: block; width: 44px; height: 44px; margin-bottom: 16px; border-radius: 8px; }
		h1 { margin: 0 0 8px; font-size: 1.125rem; line-height: 1.35; font-weight: 650; }
		p { margin: 0; color: var(--muted); font-size: .875rem; }
		form { display: grid; gap: 12px; }
		label { display: block; margin-bottom: 4px; font-size: .875rem; font-weight: 600; }
		input, button { min-height: 44px; width: 100%; color: inherit; font: inherit; border-radius: 6px; }
		input { padding: 8px 12px; border: 1px solid var(--field); background: var(--panel); font-variant-numeric: tabular-nums; letter-spacing: .18em; caret-color: var(--accent); }
		button { padding: 8px 12px; border: 1px solid var(--field); background: transparent; font-size: .875rem; font-weight: 600; cursor: pointer; }
		button[type=submit] { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
		button:hover:not(:disabled) { filter: brightness(.92); }
		button:disabled { opacity: .6; cursor: wait; }
		:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
		#status { margin-top: 12px; }
		#status[data-error=true] { color: var(--error); }
	</style>
</head>
<body>
	<main>
		<header>
			<img src="/icons/icon-192.png" width="44" height="44" alt="Praxis">
			<h1>连接这台电脑</h1>
			<p>输入电脑上显示或手机上收到的 6 位配对码。此浏览器下次会记住连接。</p>
		</header>
		<form id="pair" method="post">
			<div>
				<label for="code">配对码</label>
				<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required>
			</div>
			<button type="submit" id="connect">连接</button>
			<button type="button" id="push">把配对码推送到我手机</button>
		</form>
		<p id="status" role="status"></p>
	</main>
	<script>
		const form = document.getElementById("pair");
		const code = document.getElementById("code");
		const push = document.getElementById("push");
		const connect = document.getElementById("connect");
		const status = document.getElementById("status");
		const base = new URL(".", window.location.href);
		function show(message, error = false) {
			status.textContent = message;
			status.dataset.error = String(error);
		}
		async function submit(endpoint, body) {
			const response = await fetch(new URL("api/device-pair/" + endpoint, base), {
				method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
			});
			const result = await response.json();
			if (!response.ok) throw new Error(result.error || "请求失败，请再试一次。");
		}
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			connect.disabled = true;
			show("正在连接…");
			try {
				await submit("exchange", { code: code.value, browser: true });
				const next = new URLSearchParams(window.location.search).get("next") || "/";
				const target = new URL("." + next, base);
				const safe = next.startsWith("/") && target.origin === base.origin && target.pathname.startsWith(base.pathname);
				window.location.replace(safe ? target : base);
			} catch (error) {
				show(error instanceof TypeError ? "无法连接电脑，请稍后重试。" : error.message, true);
				code.focus();
			} finally { connect.disabled = false; }
		});
		push.addEventListener("click", async () => {
			push.disabled = true;
			show("正在推送…");
			try {
				await submit("push", {});
				show("已推送，请查看手机上的 Bark 通知。");
				code.focus();
			} catch (error) {
				show(error instanceof TypeError ? "无法连接电脑，请稍后重试。" : error.message, true);
			} finally { push.disabled = false; }
		});
	</script>
</body>
</html>`, {
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
	});
}
