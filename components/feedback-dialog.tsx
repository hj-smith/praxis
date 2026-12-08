"use client";

import { useEffect, useRef, useState } from "react";
import { XIcon } from "lucide-react";
import { HostDialog } from "./host-dialog";
import { DictationBar, joinDictation, useDictation } from "./dictation";
import { getMountPrefix } from "@/lib/app-pathname";
import { REPOSITORY, IMAGE_LIMIT, TITLE_LIMIT, feedbackBody, feedbackLink, validRepository, type Details, type Feedback, type FeedbackResult } from "@/src/core";

async function request<T>(method = "GET", payload?: object, signal?: AbortSignal): Promise<T> {
	const response = await fetch(`${getMountPrefix()}/api/feedback`, { method, cache: "no-store", signal, referrerPolicy: "same-origin",
		headers: payload && { "Content-Type": "application/json" }, body: payload && JSON.stringify(payload) });
	const data = await response.json();
	if (!response.ok) throw new Error(data.error || `反馈服务返回 HTTP ${response.status}。`);
	return data as T;
}

type Config = { repository: string; direct: boolean; canConfigure: boolean; hasSavedToken?: boolean };
const fallback = { repository: REPOSITORY, direct: false, canConfigure: false };
const names = { version: "软件版本", platform: "平台", page: "当前页面", model: "当前讲课模型", error: "最近一次出错原文", lesson: "课堂原文" };
const limits = { version: 128, platform: 128, page: 512, model: 512, error: 12000, lesson: 32000 };

async function imageData(file: Blob): Promise<string> {
	const bitmap = await createImageBitmap(file);
	try {
		const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
		const ctx = canvas.getContext("2d")!;
		ctx.fillStyle = "white"; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		const png = canvas.toDataURL("image/png");
		return png.length <= IMAGE_LIMIT * 4 / 3 ? png : canvas.toDataURL("image/jpeg", 0.82);
	} finally { bitmap.close(); }
}

export function FeedbackDialog({ initial, transcript, ownerId, close }: { initial: Details; transcript?: () => string; ownerId?: string; close: () => void }) {
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [omitted, setOmitted] = useState<Partial<Record<keyof Details, boolean>>>({ lesson: true });
	const [lessonText, setLessonText] = useState<string>();
	const [screenshot, setScreenshot] = useState<string>();
	const [config, setConfig] = useState<Config>();
	const [repository, setRepository] = useState("");
	const [token, setToken] = useState("");
	const [configOpen, showConfig] = useState(false);
	const [preview, setPreview] = useState(false);
	const [result, setResult] = useState<FeedbackResult>();
	const [busy, setBusy] = useState(false);
	const [capturing, setCapturing] = useState(false);
	const [notice, setNotice] = useState("");
	const picker = useRef<HTMLInputElement>(null);
	const previewFocus = useRef<HTMLParagraphElement>(null);
	const dictation = useDictation({ append: text => setDescription(value => joinDictation(value, text).slice(0, 16000)), destination: "explicit", disabled: preview });

	useEffect(() => {
		const controller = new AbortController();
		request<Config>("GET", undefined, controller.signal).then(value => { setConfig(value); setRepository(value.repository); }, () => {
			if (!controller.signal.aborted) setConfig(fallback);
		});
		return () => controller.abort();
	}, []);
	useEffect(() => { if (preview || result) previewFocus.current?.focus(); }, [preview, result]);

	const current = { ...initial, lesson: lessonText };
	const details = Object.fromEntries(Object.entries(current).flatMap(([key, value]) => {
		const field = key as keyof Details;
		return value && !omitted[field] ? [[key, value.length > limits[field] ? `${value.slice(0, limits[field] - 9)}\n（已截取）` : value]] : [];
	})) as Details;
	const draft: Feedback = { title, description, details, screenshot };
	const manual = result?.kind === "browser" ? result : config && !config.direct ? feedbackLink(config.repository, draft) : undefined;
	const previewBody = feedbackBody(manual ? { ...draft, screenshot: undefined } : draft);

	async function attach(file: Blob) {
		setNotice("");
		try { setScreenshot(await imageData(file)); }
		catch { setNotice("无法读取这张截图，请尝试 PNG 或 JPEG 图片。"); }
	}
	async function capture() {
		setCapturing(true);
		try {
			await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			await attach(await (await fetch(await window.lh!.captureFeedbackWindow!())).blob());
		} catch { setNotice("无法截取当前窗口，可以粘贴已有截图。"); }
		finally { setCapturing(false); }
	}
	async function save(clearToken = false) {
		setBusy(true); setNotice("");
		try {
			const value = await request<Config>("PATCH", { repository, token, clearToken });
			setConfig(value); setRepository(value.repository); setToken(""); showConfig(false);
		} catch (error) { setNotice((error as Error).message); }
		finally { setBusy(false); }
	}
	async function submit() {
		setBusy(true); setNotice("");
		try { setResult(await request<FeedbackResult>("POST", draft)); }
		catch (error) { setNotice((error as Error).message); }
		finally { setBusy(false); }
	}
	async function copyScreenshot() {
		if (!screenshot) return;
		try {
			const png = (async () => {
				const image = await createImageBitmap(await (await fetch(screenshot)).blob());
				try {
					const canvas = document.createElement("canvas");
					canvas.width = image.width; canvas.height = image.height;
					canvas.getContext("2d")!.drawImage(image, 0, 0);
					return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法生成 PNG")), "image/png"));
				} finally { image.close(); }
			})();
			await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
			setNotice("已复制截图。");
		} catch { setNotice("可以下载图片后在 GitHub 上传。"); }
	}
	function copyText() {
		void navigator.clipboard.writeText(previewBody).then(() => setNotice("已复制正文。"), () => setNotice("可以选择预览中的文字手动复制。"));
	}

	return <HostDialog open ownerId={ownerId} aria-labelledby="feedback-heading" onClose={() => { if (!busy && !capturing) close(); }}
		backdropProps={{ className: `fixed inset-0 grid place-items-center bg-black/35 p-3 sm:p-6 ${capturing ? "opacity-0" : ""}` }}
		frame={<section className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-xl flex-col overflow-hidden rounded-xl border bg-background shadow-xl sm:max-h-[calc(100dvh-3rem)]" />}>
		<header className="flex items-center justify-between border-b px-5 py-3">
			<h2 id="feedback-heading" className="text-lg font-semibold">反馈问题</h2>
			<button type="button" className="lh-icon-button" aria-label="关闭反馈" disabled={busy || capturing} onClick={close}><XIcon className="size-4" /></button>
		</header>
		<div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4" onPaste={event => {
			const file = Array.from(event.clipboardData.files).find(item => item.type.startsWith("image/"));
			if (file && !preview) { event.preventDefault(); void attach(file); }
		}}>
			{result?.kind === "issue" ? <p ref={previewFocus} tabIndex={-1} role="status">已提交 <a className="text-primary underline" href={result.url} target="_blank" rel="noreferrer">#{result.number}</a></p> : preview ? <>
				<p ref={previewFocus} tabIndex={-1} className="rounded-md border bg-muted p-3 text-sm font-medium">这份反馈会公开发到 GitHub 上（{config?.repository ?? REPOSITORY}）。</p>
				<h3 className="break-words font-semibold">{title.trim()}</h3>
				<pre className="whitespace-pre-wrap break-words font-sans text-sm">{previewBody}</pre>
				{screenshot && <Screenshot src={screenshot} />}
				{manual && <div className="space-y-2 text-sm">
					{manual.pasteBody && <p>正文较长，请复制全文后粘贴到 GitHub。</p>}
					{screenshot && <p>请在 GitHub 的正文中粘贴截图，或上传下载的图片。</p>}
					<div className="flex flex-wrap gap-2"><button type="button" className="lh-button" onClick={copyText}>复制正文</button>
						{screenshot && <button type="button" className="lh-button" onClick={() => void copyScreenshot()}>复制截图</button>}
						{screenshot && <a className="lh-button" href={screenshot} download={screenshot.startsWith("data:image/png") ? "反馈截图.png" : "反馈截图.jpg"}>下载截图</a>}</div>
				</div>}
			</> : <>
				{configOpen && <section className="space-y-2 rounded-lg border p-3" aria-label="反馈设置">
					<label className="block text-sm">GitHub 仓库<input className="lh-field mt-1 w-full" value={repository} onChange={event => setRepository(event.target.value)} /></label>
					<label className="block text-sm">GitHub 令牌（选填）<input type="password" autoComplete="new-password" className="lh-field mt-1 w-full" value={token} onChange={event => setToken(event.target.value)} placeholder="留空保留已保存的令牌" /></label>
					<div className="flex flex-wrap gap-2"><button type="button" className="lh-button" disabled={busy || !validRepository(repository.trim())} onClick={() => void save()}>保存设置</button>
						{config?.hasSavedToken && <button type="button" className="lh-button" disabled={busy || !validRepository(repository.trim())} onClick={() => void save(true)}>清除已存令牌</button>}
						<button type="button" className="lh-button" onClick={() => showConfig(false)}>收起设置</button></div>
				</section>}
				<label className="block text-sm font-medium">一句话标题<input className="lh-field mt-1 w-full" maxLength={TITLE_LIMIT} value={title} onChange={event => setTitle(event.target.value)} placeholder="简要说说哪里出了问题" /></label>
				<div><label className="block text-sm font-medium">问题说明<textarea className="lh-field mt-1 min-h-24 w-full resize-y" maxLength={16000} value={description} onChange={event => setDescription(event.target.value)} placeholder="你做了什么？实际发生了什么？" /></label>
					<DictationBar dictation={dictation} /></div>
				<section className="space-y-2 rounded-lg border border-dashed p-3" aria-label="截图" onDragOver={event => event.preventDefault()}
					onDrop={event => { event.preventDefault(); const file = event.dataTransfer.files[0]; if (file) void attach(file); }}>
					<p className="text-sm">截图（选填）<span className="ml-2 text-muted-foreground">可粘贴或拖入</span></p>
					<input ref={picker} type="file" accept="image/*" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void attach(file); }} />
					<div className="flex flex-wrap gap-2">
						<button type="button" className="lh-button" onClick={() => picker.current?.click()}>选择截图</button>
						{window.lh?.captureFeedbackWindow && <button type="button" className="lh-button" onClick={() => void capture()}>截取当前窗口</button>}
						{screenshot && <button type="button" className="lh-button" onClick={() => setScreenshot(undefined)}>移除截图</button>}
					</div>
					{screenshot && <Screenshot src={screenshot} />}
				</section>
				<fieldset className="space-y-2"><legend className="mb-2 text-sm font-semibold">随反馈附上</legend>
					{(Object.keys(names) as (keyof Details)[]).map(key => {
						const available = Boolean(key === "lesson" ? transcript : current[key]);
						return <label key={key} className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1 size-4 accent-primary" disabled={!available} checked={available && !omitted[key]} onChange={event => {
							const checked = event.target.checked;
							setOmitted(value => ({ ...value, [key]: !checked }));
							if (key === "lesson") setLessonText(checked ? transcript?.() : undefined);
						}} /><span className="min-w-0 break-words">{names[key]}{key !== "lesson" && <span className="ml-2 whitespace-pre-wrap text-muted-foreground">{current[key] || "暂无"}</span>}</span></label>;
					})}
				</fieldset>
			</>}
			{notice && <p role="status" className="break-words text-sm text-muted-foreground">{notice}</p>}
		</div>
		<footer className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
			{result?.kind === "issue" ? <button type="button" className="lh-button lh-button-primary" onClick={close}>完成</button> : preview ? <>
				<button type="button" className="lh-button" disabled={busy} onClick={() => { setPreview(false); setResult(undefined); setNotice(""); }}>返回修改</button>
				{manual ? <a className="lh-button lh-button-primary" href={manual.url} target="_blank" rel="noreferrer">前往 GitHub 提交</a> :
					<button type="button" className="lh-button lh-button-primary" disabled={busy} onClick={() => void submit()}>{busy ? "正在提交…" : "公开提交"}</button>}
			</> : <>
				{config?.canConfigure && !configOpen && <button type="button" className="lh-button mr-auto" onClick={() => showConfig(true)}>反馈设置</button>}
				<button type="button" className="lh-button lh-button-primary" disabled={!config || busy || !title.trim() || !description.trim() || dictation.phase !== "idle"}
					onClick={() => { setPreview(true); setNotice(""); }}>预览反馈</button>
			</>}
		</footer>
	</HostDialog>;
}

function Screenshot({ src }: {src: string}) {
	/* eslint-disable-next-line @next/next/no-img-element */
	return <img src={src} alt="反馈截图预览" className="max-h-56 max-w-full rounded-md border object-contain" />;
}
