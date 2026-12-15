"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { stripMountPrefix } from "@/lib/app-pathname";
import type { FeedbackDraft } from "./feedback-dialog";

const FeedbackDialog = dynamic(() => import("./feedback-dialog").then(module => module.FeedbackDialog), { ssr: false });

const EMPTY_DRAFT: FeedbackDraft = { title: "", description: "", omitted: { lesson: true } };

interface RequestDetails { error?: string; model?: string; ownerId?: string }
interface Lesson { model?: string; transcript?: () => string }
const Context = createContext<{ open: (details: RequestDetails) => void; registerLesson: (value: Lesson) => () => void; rememberError: (error: string) => void } | null>(null);
const pages: Record<string, string> = { "/": "首页", "/read": "外文阅读", "/today": "学伴", "/words": "词本", "/graph": "知识图谱", "/settings": "设置", "/library": "资料库", "/studio": "工作室", "/review": "复习" };

export function FeedbackProvider({ children }: { children: ReactNode }) {
	const [request, open] = useState<RequestDetails>();
	const [draft, setDraft] = useState<FeedbackDraft>(EMPTY_DRAFT);
	const lesson = useRef<Lesson>(undefined);
	const error = useRef<string>(undefined);
	const registerLesson = useCallback((value: Lesson) => {
		lesson.current = value;
		return () => { if (lesson.current === value) lesson.current = undefined; };
	}, []);
	const rememberError = useCallback((value: string) => { error.current = value; }, []);
	const clearDraft = useCallback(() => setDraft(EMPTY_DRAFT), []);
	const [offline, setOffline] = useState(false);
	useEffect(() => {
		const update = () => setOffline(!navigator.onLine);
		window.addEventListener("offline", update); window.addEventListener("online", update);
		update();
		return () => { window.removeEventListener("offline", update); window.removeEventListener("online", update); };
	}, []);
	return <Context.Provider value={{ open, registerLesson, rememberError }}>
		{offline && <div role="status" className="fixed inset-x-0 top-0 z-50 flex flex-wrap items-center justify-center gap-x-3 border-b bg-background px-3 py-1 text-sm"><span>网络连接已断开</span><FeedbackEntry error="网络连接已断开" /></div>}
		{children}
		{request && <FeedbackDialog initial={{
			version: process.env.LH_VERSION, platform: window.lh?.platform === "win32" ? "Windows" : "网页",
			page: request.ownerId ? "设置" : lesson.current?.transcript ? "课堂" : pages[stripMountPrefix(location.pathname)] ?? stripMountPrefix(location.pathname),
			model: request.model ?? lesson.current?.model, error: request.error ?? error.current,
		}} transcript={lesson.current?.transcript} ownerId={request.ownerId} draft={draft} onDraftChange={setDraft} onClearDraft={clearDraft} close={() => open(undefined)} />}
	</Context.Provider>;
}

export function useFeedbackLesson(model: string | undefined, transcript?: () => string, active = true) {
	const register = useContext(Context)?.registerLesson;
	useEffect(() => active ? register?.({ model, transcript }) : undefined, [register, model, transcript, active]);
}

export function FeedbackEntry({ error, model }: RequestDetails) {
	const context = useContext(Context);
	const layers = useOptionalInteractionLayers();
	const rememberError = context?.rememberError;
	useEffect(() => { if (error) rememberError?.(error); }, [rememberError, error]);
	if (!context) return null;
	return <button type="button" className="shrink-0 rounded px-2 py-1 text-sm text-primary underline underline-offset-2"
		onClick={() => context.open({ error, model, ownerId: layers?.getActiveModal()?.id })}>{error ? "反馈这个问题" : "反馈问题"}</button>;
}
