"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { XIcon } from "lucide-react";
import { HostDialog } from "./host-dialog";
import { DictationBar, joinDictation, useDictation } from "./dictation";
import { getMountPrefix } from "@/lib/app-pathname";
import { IMAGE_LIMIT, feedbackBody, feedbackLink, feedbackTitle, validRepository, type Details, type Feedback, type FeedbackResult, type FeedbackTokenSource } from "@/src/core";

export type FeedbackDraft = {
	title: string;
	description: string;
	omitted: Partial<Record<keyof Details, boolean>>;
	lessonText?: string;
	screenshot?: string;
	uploadedImageUrl?: string;
};

class FeedbackRequestError extends Error {
	uploadedImageUrl?: string;
	constructor(message: string, uploadedImageUrl?: string) {
		super(message);
		this.uploadedImageUrl = uploadedImageUrl;
	}
}

async function request<T>(method = "GET", payload?: object, signal?: AbortSignal): Promise<T> {
	const response = await fetch(`${getMountPrefix()}/api/feedback`, { method, cache: "no-store", signal, referrerPolicy: "same-origin",
		headers: payload && { "Content-Type": "application/json" }, body: payload && JSON.stringify(payload) });
	const raw = await response.text();
	let data: Record<string, unknown> | undefined;
	try { data = raw ? JSON.parse(raw) as Record<string, unknown> : undefined; }
	catch { /* non-JSON body handled below */ }
	if (!response.ok) {
		const message = (typeof data?.error === "string" && data.error) || raw.trim() || `反馈服务返回 HTTP ${response.status}。`;
		const uploadedImageUrl = typeof data?.uploadedImageUrl === "string" ? data.uploadedImageUrl : undefined;
		throw new FeedbackRequestError(message, uploadedImageUrl);
	}
	if (!data) throw new FeedbackRequestError(`反馈服务返回了非 JSON 响应（HTTP ${response.status}）。`);
	return data as T;
}

type Config = {
	repository: string;
	repositoryError?: string;
	direct: boolean;
	canConfigure: boolean;
	hasSavedToken?: boolean;
	tokenSource?: FeedbackTokenSource;
	tokenError?: string;
};

const names = { version: "软件版本", platform: "平台", page: "当前页面", model: "当前讲课模型", error: "最近一次出错原文", lesson: "课堂原文" };
const tokenSourceLabels: Record<FeedbackTokenSource, string> = {
	saved: "已保存令牌",
	env: "环境变量 GITHUB_TOKEN",
	gh: "gh CLI",
	none: "未配置（将通过浏览器提交）",
};
const EMPTY_DRAFT: FeedbackDraft = { title: "", description: "", omitted: { lesson: true } };

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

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

export function FeedbackDialog({
	initial, transcript, ownerId, close, draft: externalDraft, onDraftChange, onClearDraft,
}: {
	initial: Details;
	transcript?: () => string;
	ownerId?: string;
	close: () => void;
	draft?: FeedbackDraft;
	onDraftChange?: (next: FeedbackDraft | ((prev: FeedbackDraft) => FeedbackDraft)) => void;
	onClearDraft?: () => void;
}) {
	const [localDraft, setLocalDraft] = useState<FeedbackDraft>(EMPTY_DRAFT);
	const draftState = externalDraft ?? localDraft;
	const updateDraft = useCallback((updater: (prev: FeedbackDraft) => FeedbackDraft) => {
		if (onDraftChange) onDraftChange(updater);
		else setLocalDraft(updater);
	}, [onDraftChange]);

	const { title, description, omitted, lessonText, screenshot, uploadedImageUrl } = draftState;
	const [config, setConfig] = useState<Config>();
	const [configError, setConfigError] = useState<string>();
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
	const dictation = useDictation({
		append: text => updateDraft(prev => ({ ...prev, description: joinDictation(prev.description, text) })),
		destination: "explicit",
		disabled: preview,
	});

	const loadConfig = useCallback((signal?: AbortSignal) => {
		setConfigError(undefined);
		return request<Config>("GET", undefined, signal).then(value => {
			if (signal?.aborted) return;
			setConfig(value);
			setRepository(prev => prev || value.repository);
		}, error => {
			if (!signal?.aborted) setConfigError(`读取反馈配置失败：${errorText(error)}`);
		});
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		void loadConfig(controller.signal);
		return () => controller.abort();
	}, [loadConfig]);
	useEffect(() => { if (preview || result) previewFocus.current?.focus(); }, [preview, result]);

	const current = { ...initial, lesson: lessonText };
	const details = Object.fromEntries(Object.entries(current).flatMap(([key, value]) => {
		const field = key as keyof Details;
		return value && !omitted[field] ? [[key, value]] : [];
	})) as Details;
	const draft: Feedback = { title, description, details, screenshot, ...(uploadedImageUrl ? { imageUrl: uploadedImageUrl } : {}) };
	const hasContent = Boolean(
		title.trim() || description.trim() || screenshot || uploadedImageUrl || details.error?.trim() || details.lesson?.trim(),
	);
	const effectiveTitle = feedbackTitle(draft);
	const canSubmitTarget = Boolean(config && !config.repositoryError && !configError);
	const manual = result?.kind === "browser"
		? result
		: canSubmitTarget && config && !config.direct
			? feedbackLink(config.repository, draft)
			: undefined;
	const previewBody = feedbackBody(manual ? { ...draft, screenshot: undefined } : draft);

	async function attach(file: Blob) {
		setNotice("");
		try {
			const encoded = await imageData(file);
			updateDraft(prev => ({ ...prev, screenshot: encoded, uploadedImageUrl: undefined }));
		} catch (error) {
			setNotice(`无法读取这张截图：${errorText(error)}`);
		}
	}
	async function capture() {
		setCapturing(true);
		setNotice("");
		try {
			await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			const dataUrl = await window.lh!.captureFeedbackWindow!();
			await attach(await (await fetch(dataUrl)).blob());
		} catch (error) {
			setNotice(`无法截取当前窗口：${errorText(error)}`);
		} finally {
			setCapturing(false);
		}
	}
	async function saveSettings() {
		setBusy(true); setNotice("");
		try {
			const value = await request<Config>("PATCH", { repository, token });
			setConfig(value); setRepository(value.repository); setToken(""); setConfigError(undefined); showConfig(false);
		} catch (error) { setNotice(errorText(error)); }
		finally { setBusy(false); }
	}
	async function clearSavedToken() {
		setBusy(true); setNotice("");
		try {
			const value = await request<Config>("PATCH", { clearToken: true });
			setConfig(value); setToken(""); setConfigError(undefined);
			setNotice("已清除已保存的 GitHub 令牌。");
		} catch (error) { setNotice(errorText(error)); }
		finally { setBusy(false); }
	}
	async function submit() {
		setBusy(true); setNotice("");
		try {
			const submitted = await request<FeedbackResult>("POST", draft);
			setResult(submitted);
			if (submitted.kind === "issue") {
				if (onClearDraft) onClearDraft();
				else setLocalDraft(EMPTY_DRAFT);
			}
		} catch (error) {
			if (error instanceof FeedbackRequestError && error.uploadedImageUrl) {
				updateDraft(prev => ({ ...prev, uploadedImageUrl: error.uploadedImageUrl }));
			}
			setNotice(errorText(error));
		} finally {
			setBusy(false);
		}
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
		} catch (error) { setNotice(`复制截图失败：${errorText(error)}（可以下载图片后在 GitHub 上传）`); }
	}
	function copyText() {
		void navigator.clipboard.writeText(previewBody).then(
			() => setNotice("已复制正文。"),
			error => setNotice(`复制正文失败：${errorText(error)}（可以选择预览中的文字手动复制）`),
		);
	}

	const credentialSummary = config?.tokenSource ? tokenSourceLabels[config.tokenSource] : undefined;

	return <HostDialog open ownerId={ownerId} aria-labelledby="feedback-heading" onClose={close}
		backdropProps={{ className: `fixed inset-0 grid place-items-center bg-black/35 p-3 sm:p-6 ${capturing ? "opacity-0" : ""}` }}
		frame={<section className="flex max-h-[calc(100dvh-1.5rem)] w-full max-w-xl flex-col overflow-hidden rounded-xl border bg-background shadow-xl sm:max-h-[calc(100dvh-3rem)]" />}>
		<header className="flex items-center justify-between border-b px-5 py-3">
			<h2 id="feedback-heading" className="text-lg font-semibold">反馈问题</h2>
			<button type="button" className="lh-icon-button" aria-label="关闭反馈" onClick={close}><XIcon className="size-4" /></button>
		</header>
		<div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4" onPaste={event => {
			const file = Array.from(event.clipboardData.files).find(item => item.type.startsWith("image/"));
			if (file && !preview) { event.preventDefault(); void attach(file); }
		}}>
			{configError && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
				<span className="min-w-0 break-words">{configError}</span>
				<button type="button" className="lh-button" onClick={() => void loadConfig()}>重试</button>
			</div>}
			{config?.repositoryError && <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
				{config.repositoryError}
			</div>}
			{config?.tokenError && <p role="status" className="break-words text-xs text-muted-foreground">{config.tokenError}</p>}
			{result?.kind === "issue" ? <div ref={previewFocus} tabIndex={-1} role="status" className="space-y-2">
				<p>已提交 <a className="text-primary underline" href={result.url} target="_blank" rel="noreferrer">#{result.number}</a></p>
				{result.warning && <p className="text-sm text-muted-foreground">{result.warning}</p>}
			</div> : preview ? <>
				<p ref={previewFocus} tabIndex={-1} className="rounded-md border bg-muted p-3 text-sm font-medium">
					{config ? `这份反馈会公开发到 GitHub 上（${config.repository}）。` : "正在读取反馈目标仓库配置…"}
				</p>
				{credentialSummary && <p className="text-xs text-muted-foreground">当前凭据来源：{credentialSummary}</p>}
				<h3 className="break-words font-semibold">{effectiveTitle}</h3>
				<pre className="whitespace-pre-wrap break-words font-sans text-sm">{previewBody}</pre>
				{screenshot && <Screenshot src={screenshot} />}
				{uploadedImageUrl && <p className="break-all text-xs text-muted-foreground">
					截图已上传：<a className="text-primary underline" href={uploadedImageUrl} target="_blank" rel="noreferrer">{uploadedImageUrl}</a>（重试提交将直接复用该链接）
				</p>}
				{manual && <div className="space-y-2 text-sm">
					{manual.pasteBody && <p>正文较长，请复制全文后粘贴到 GitHub。</p>}
					{screenshot && !uploadedImageUrl && <p>请在 GitHub 的正文中粘贴截图，或上传下载的图片。</p>}
					<div className="flex flex-wrap gap-2"><button type="button" className="lh-button" onClick={copyText}>复制正文</button>
						{screenshot && <button type="button" className="lh-button" onClick={() => void copyScreenshot()}>复制截图</button>}
						{screenshot && <a className="lh-button" href={screenshot} download={screenshot.startsWith("data:image/png") ? "反馈截图.png" : "反馈截图.jpg"}>下载截图</a>}</div>
				</div>}
			</> : <>
				{credentialSummary && <p className="text-xs text-muted-foreground">当前凭据来源：{credentialSummary}</p>}
				{configOpen && <section className="space-y-2 rounded-lg border p-3" aria-label="反馈设置">
					<label className="block text-sm">GitHub 仓库<input className="lh-field mt-1 w-full" value={repository} onChange={event => setRepository(event.target.value)} /></label>
					<label className="block text-sm">GitHub 令牌（选填）<input type="password" autoComplete="new-password" className="lh-field mt-1 w-full" value={token} onChange={event => setToken(event.target.value)} placeholder="留空保留已保存的令牌" /></label>
					<div className="flex flex-wrap gap-2"><button type="button" className="lh-button" disabled={busy || !validRepository(repository.trim())} onClick={() => void saveSettings()}>保存设置</button>
						{config?.hasSavedToken && <button type="button" className="lh-button" disabled={busy} onClick={() => void clearSavedToken()}>清除已存令牌</button>}
						<button type="button" className="lh-button" onClick={() => showConfig(false)}>收起设置</button></div>
				</section>}
				<label className="block text-sm font-medium">一句话标题<input className="lh-field mt-1 w-full" value={title} onChange={event => updateDraft(prev => ({ ...prev, title: event.target.value }))} placeholder="简要说说哪里出了问题（可留空自动生成）" /></label>
				<div><label className="block text-sm font-medium">问题说明<textarea className="lh-field mt-1 min-h-24 w-full resize-y" value={description} onChange={event => updateDraft(prev => ({ ...prev, description: event.target.value }))} placeholder="你做了什么？实际发生了什么？" /></label>
					<DictationBar dictation={dictation} /></div>
				<section className="space-y-2 rounded-lg border border-dashed p-3" aria-label="截图" onDragOver={event => event.preventDefault()}
					onDrop={event => { event.preventDefault(); const file = event.dataTransfer.files[0]; if (file) void attach(file); }}>
					<p className="text-sm">截图（选填）<span className="ml-2 text-muted-foreground">可粘贴或拖入</span></p>
					<input ref={picker} type="file" accept="image/*" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void attach(file); }} />
					<div className="flex flex-wrap gap-2">
						<button type="button" className="lh-button" onClick={() => picker.current?.click()}>选择截图</button>
						{window.lh?.captureFeedbackWindow && <button type="button" className="lh-button" onClick={() => void capture()}>截取当前窗口</button>}
						{screenshot && <button type="button" className="lh-button" onClick={() => updateDraft(prev => ({ ...prev, screenshot: undefined, uploadedImageUrl: undefined }))}>移除截图</button>}
					</div>
					{screenshot && <Screenshot src={screenshot} />}
				</section>
				<fieldset className="space-y-2"><legend className="mb-2 text-sm font-semibold">随反馈附上</legend>
					{(Object.keys(names) as (keyof Details)[]).map(key => {
						const available = Boolean(key === "lesson" ? transcript : current[key]);
						return <label key={key} className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1 size-4 accent-primary" disabled={!available} checked={available && !omitted[key]} onChange={event => {
							const checked = event.target.checked;
							updateDraft(prev => ({
								...prev,
								omitted: { ...prev.omitted, [key]: !checked },
								...(key === "lesson" ? { lessonText: checked ? transcript?.() : undefined } : {}),
							}));
						}} /><span className="min-w-0 break-words">{names[key]}{key !== "lesson" && <span className="ml-2 whitespace-pre-wrap text-muted-foreground">{current[key] || "暂无"}</span>}</span></label>;
					})}
				</fieldset>
			</>}
			{notice && <p role="status" className="break-words text-sm text-muted-foreground">{notice}</p>}
		</div>
		<footer className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
			{result?.kind === "issue" ? <button type="button" className="lh-button lh-button-primary" onClick={close}>完成</button> : preview ? <>
				<button type="button" className="lh-button" onClick={() => { setPreview(false); setResult(undefined); setNotice(""); }}>返回修改</button>
				{manual ? <a className="lh-button lh-button-primary" href={manual.url} target="_blank" rel="noreferrer">前往 GitHub 提交</a> :
					<button type="button" className="lh-button lh-button-primary" disabled={busy || !canSubmitTarget} onClick={() => void submit()}>{busy ? "正在提交…" : "公开提交"}</button>}
			</> : <>
				{config?.canConfigure && !configOpen && <button type="button" className="lh-button mr-auto" onClick={() => showConfig(true)}>反馈设置</button>}
				<button type="button" className="lh-button lh-button-primary" disabled={!hasContent}
					onClick={() => { setPreview(true); setNotice(""); }}>预览反馈</button>
			</>}
		</footer>
	</HostDialog>;
}

function Screenshot({ src }: {src: string}) {
	/* eslint-disable-next-line @next/next/no-img-element */
	return <img src={src} alt="反馈截图预览" className="max-h-56 max-w-full rounded-md border object-contain" />;
}
