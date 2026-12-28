"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, BookOpen, ChevronDown } from "lucide-react";
import { TopBar } from "./top-bar";
import { MessageResponse } from "./ai-elements/message";
import { GraphNodeNotes, sourceSessionRequest, useLearningStart } from "./graph-learning";
import { useServerEvent } from "./server-events";
import { repairMathForDisplay } from "@/src/core";
import { sourceStudyOpening } from "@/src/core/source-study-session";
import { formatSourceChapterMark, formatSourceChapterName, formatSourceDisplayTitle, type SourceStudyStatus } from "@/src/core/source-study";
import type { GraphSourceStudy } from "@/src/server/source-study";
import styles from "./source-study-page.module.css";

type Chapter = GraphSourceStudy["chapters"][number];
type Defense = GraphSourceStudy["defenses"][number];
type TopConclusion = GraphSourceStudy["topConclusions"][number];
type Tab = "chapters" | "defense" | "doubts";
const labels: Record<SourceStudyStatus, string> = { steady: "稳了", fresh: "刚懂", taught: "讲过", unseen: "没学", stuck: "卡壳" };
const bands = ["steady", "fresh", "stuck", "taught", "unseen"] as const;
const percent = (n: number) => `${Number(n.toFixed(n > 0 && n < 1 ? 1 : 0))}%`;
const chapterName = formatSourceChapterName;
const chapterMark = formatSourceChapterMark;
const questionCount = (points: number) => points < 20 ? 3 : points <= 60 ? 4 : 5;

function Progress({ mastery, learned }: Pick<Chapter, "mastery" | "learned">) {
	return <div className={styles.progress} role="meter" aria-label={`掌握 ${percent(mastery)} · 已学 ${percent(learned)}`}
		aria-valuemin={0} aria-valuemax={100} aria-valuenow={mastery}>
		<span className={styles.learned} style={{ width: `${learned}%` }} />
		<span className={styles.mastered} style={{ width: `${mastery}%` }} />
	</div>;
}

const INLINE_STUDY_MATH_COMPONENTS = {
	p: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
};

function StudyMathText({ text }: { text: string }) {
	const repaired = repairMathForDisplay(text);
	if (!/[$\\]/.test(repaired)) return <>{repaired}</>;
	return (
		<MessageResponse
			mode="static"
			components={INLINE_STUDY_MATH_COMPONENTS}
			className="inline !size-auto !text-[length:inherit] !leading-[inherit] [&_.katex]:text-[0.95em]"
		>
			{repaired}
		</MessageResponse>
	);
}

function StateLabel({ status }: { status: SourceStudyStatus }) {
	return <span className={styles.state} data-state={status}><i />{labels[status]}</span>;
}

export function SourceStudyPage({ sourceId, initialStudy }: { sourceId: string; initialStudy?: GraphSourceStudy }) {
	const [data, setData] = useState<GraphSourceStudy | undefined>(initialStudy);
	const [error, setError] = useState("");
	const [tab, setTab] = useState<Tab>("chapters");
	const [selected, setSelected] = useState<string>();
	const [expanded, setExpanded] = useState<string>();
	const [showMap, setShowMap] = useState(false);
	const [editNote, setEditNote] = useState<string>();
	const [actionBusy, setActionBusy] = useState<string>();
	const [queuedQuickReview, setQueuedQuickReview] = useState<Set<string>>(new Set());
	const request = useRef<AbortController | null>(null);
	const { busy, run, start, feedback } = useLearningStart();
	const load = useCallback(() => {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		void fetch(`/api/sources/${encodeURIComponent(sourceId)}/study`, { cache: "no-store", signal: controller.signal })
			.then(async (response) => {
				if (!response.ok) throw new Error(response.status === 404 ? "找不到这份资料。" : "资料学习进度读取失败。");
				const study: GraphSourceStudy = await response.json();
				if (!controller.signal.aborted) { setData(study); setError(""); }
			})
			.catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); });
	}, [sourceId]);
	const studyAction = useCallback(async (action: "park_chapter" | "unpark_chapter" | "park_node" | "unpark_node" | "enqueue_quick_review", id: string) => {
		setActionBusy(`${action}:${id}`);
		try {
			const response = await fetch(`/api/sources/${encodeURIComponent(sourceId)}/study`, {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify(action.endsWith("chapter") ? { action, chapterId: id } : { action, nodeId: id }),
			});
			if (!response.ok) {
				const body = await response.json().catch(() => null) as { error?: string } | null;
				throw new Error(body?.error ?? "资料学习操作失败。");
			}
			if (action === "enqueue_quick_review") setQueuedQuickReview(current => new Set(current).add(id));
			await load();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setActionBusy(undefined);
		}
	}, [load, sourceId]);
	useEffect(() => {
		if (!initialStudy) load();
		window.addEventListener("pageshow", load);
		return () => { request.current?.abort(); window.removeEventListener("pageshow", load); };
	}, [initialStudy, load]);
	useServerEvent("turn-settled", load);
	useServerEvent("sources-changed", load);
	useServerEvent("graph-changed", load);

	if (!data) return <StudyFrame>{error ? <div role="alert" className={styles.notice}>{error} <button onClick={load} className={styles.button}>重试</button></div>
		: <p role="status" className={styles.notice}>正在读取资料学习进度…</p>}</StudyFrame>;
	const active = data.chapters.find(({ id }) => id === selected) ?? data.chapters[0];
	const recommendation = data.continue;
	const nextChapter = data.chapters.find(({ id }) => id === recommendation?.chapterId);
	const chapterTitles = new Map(data.chapters.map(({ id, title }) => [id, chapterName(title)]));
	const freshSource = data.counts.unseen === data.points;
	const confidentMisses = (data.confidentMissNodeIds ?? []).flatMap(id => data.propositions[id] ?? []);
	const openChapter = (id: string, jump = false) => {
		setTab("chapters");
		setSelected(id);
		setExpanded(jump || expanded !== id ? id : undefined);
		setShowMap(false);
		if (jump) requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "nearest" }));
	};
	const openLesson = (ids: string[], title: string, chapter?: string, reviewCount = 0, blindCount = ids.length - reviewCount,
		probe?: Parameters<typeof sourceStudyOpening>[0]["probe"]) => void run(async () => {
			const propositions = [...new Set(ids)].map((id) => data.propositions[id]!);
			const opening = sourceStudyOpening({ name: data.name, attachment: data.attachment, chapter, propositions, reviewCount, blindCount, probe });
			await start(sourceSessionRequest({ id: data.id, name: data.name, total: data.points, propositions }, `${title} · ${data.name}`), opening);
		});
	const wholeProbe = () => {
		const chapters = data.chapters.filter(({ points }) => points > 0);
		const body = chapters.filter(({ title }) => !/^(摘要|附录|未定位|abstract|appendix)$/i.test(title));
		const scope = (body.length ? body : chapters).slice(0, 12);
		const primary = scope.map(({ probeNodeIds }) => probeNodeIds[0]!);
		const reserve = scope.map(({ probeNodeIds }) => probeNodeIds[1]).filter((id) => id !== undefined);
		const supplemental = chapters.filter((chapter) => !scope.includes(chapter)).flatMap(({ probeNodeIds }) => probeNodeIds.slice(0, 1));
		openLesson([...primary, ...reserve, ...supplemental], "整份摸底", undefined, 0, 0, {
			min: 10, max: 12, chapters: scope.map(({ title }) => chapterName(title)),
			guide: scope.map(({ title, probeNodeIds }) => `${chapterName(title)} → ${data.propositions[probeNodeIds[0]!]!.name}`),
		});
	};
	const quickProbe = () => {
		const top = data.topConclusions.filter(({ parked }) => !parked).map(({ nodeId }) => nodeId);
		const fallback = data.chapters.filter(({ parked }) => !parked).flatMap(({ probeNodeIds }) => probeNodeIds.slice(0, 1));
		const ids = [...new Set([...top, ...fallback])].slice(0, 5);
		if (ids.length === 0) { wholeProbe(); return; }
		openLesson(ids, "核心结论快测", undefined, 0, 0, { min: 5, max: 5, chapters: data.chapters.slice(0, 5).map(({ title }) => chapterName(title)) });
	};
	const chapterProbe = (chapter: Chapter) => {
		const count = questionCount(chapter.points);
		openLesson(chapter.probeNodeIds, "单章摸底", chapterName(chapter.title), 0, 0, { min: count, max: count, chapters: [] });
	};
	const resume = () => {
		if (freshSource) { quickProbe(); return; }
		if (recommendation) {
			const reviewIds = recommendation.reviewNodeIds.slice(0, 2);
			const blindIds = recommendation.blindSpotNodeIds.slice(0, Math.max(0, 4 - reviewIds.length));
			openLesson([...reviewIds, ...blindIds], "接着学", nextChapter && chapterName(nextChapter.title), reviewIds.length, blindIds.length);
		}
	};
	const nodeLink = (id: string) => `/?${new URLSearchParams({ node: id })}`;
	const chapterOriginal = (chapter: Chapter) => chapter.original
		? `${data.originalHref}&${new URLSearchParams({ page: String(chapter.original.page), highlight: String(chapter.original.paragraph) })}`
		: data.originalHref;
	const noteEditor = (id: string) => editNote === id && <GraphNodeNotes key={id} id={id} onSaved={load} suggestQuestion={tab === "defense"} />;
	const chapterDetail = (chapter: Chapter) => <div className={styles.detail}>
		<h2>{chapterName(chapter.title)}</h2>
		<p className={styles.muted}>{chapter.points} 个知识点 · 待复习 {chapter.due} · 存疑 {chapter.doubts}</p>
		<div className={styles.actions}>
			{chapter.points > 0 && <>
				<button className={styles.button} type="button" disabled={busy} onClick={() => chapterProbe(chapter)}>单章摸底 · {questionCount(chapter.points)} 题</button>
				<button className={`${styles.button} ${styles.primary}`} type="button" disabled={busy}
					onClick={() => openLesson(chapter.lessonNodeIds, "开讲本章", chapterName(chapter.title), 0, chapter.blindSpotNodeIds.length)}>开讲本章</button>
			</>}
			<button className={styles.button} type="button" aria-expanded={showMap} onClick={() => setShowMap(!showMap)}>看本章结论地图</button>
			<Link className={styles.button} href={chapterOriginal(chapter)}>看原文 <BookOpen size={15} aria-hidden="true" /></Link>
		</div>
		{showMap ? <section>
			<h3>本章结论地图</h3>
			{chapter.conclusionNodeIds.length ? <ul className={styles.points}>
				{chapter.conclusionNodeIds.map((id) => <li key={id}>
					<Link href={nodeLink(id)}><StudyMathText text={data.propositions[id]!.name} /> <ArrowRight size={13} aria-hidden="true" /></Link>
					<p><StudyMathText text={data.propositions[id]!.statement} /></p>
					{data.inference[id]?.map((chain) => <div className={styles.prerequisites} key={chain.join("/")}>
						<span>由这些前提推出</span>{chain.map((premise) => <Link key={premise} href={nodeLink(premise)}>{data.propositions[premise] ? <StudyMathText text={data.propositions[premise]!.name} /> : null}</Link>)}
					</div>)}
				</li>)}
			</ul> : <p className={styles.muted}>本章暂无推理链结论。</p>}
		</section> : <section>
			<h3>本章盲区</h3>
			{chapter.blindSpotNodeIds.length ? <ol className={styles.points}>
				{chapter.blindSpotNodeIds.map((id) => {
					const node = data.propositions[id]!;
					return <li key={id}><div className={styles.pointTitle}><Link href={nodeLink(id)}><StudyMathText text={node.name} /></Link><StateLabel status={node.status} /></div>
						<p><StudyMathText text={node.statement} /></p></li>;
				})}
			</ol> : <p className={styles.muted}>{chapter.points ? "本章知识点已达到掌握目标。" : "本章暂无定位到的知识点。"}</p>}
		</section>}
	</div>;
	const defenseCard = (entry: Defense) => {
		const node = data.propositions[entry.id]!;
		return <article className={styles.defense} key={entry.id}>
			<div className={styles.pointTitle}><span className={styles.muted}>{chapterTitles.get(entry.chapterId)} · 覆盖 {entry.covers} 点</span><StateLabel status={entry.status} /></div>
			<h3><Link href={nodeLink(entry.id)}><StudyMathText text={node.name} /></Link></h3>
			<p><StudyMathText text={node.statement} /></p>
			{entry.prerequisiteIds.length > 0 && <div className={styles.prerequisites}>
				<span>缺口前提</span>{entry.prerequisiteIds.map((id) => <Link key={id} href={nodeLink(id)}><StudyMathText text={data.propositions[id]!.name} /></Link>)}
			</div>}
			<div className={styles.actions}>
				<button className={styles.button} disabled={busy} onClick={() => openLesson([entry.id], "结论质询", chapterTitles.get(entry.chapterId), 0, 0,
					{ min: 1, max: 1, chapters: [] })}>先测懂没懂</button>
				<button className={styles.button} disabled={busy} onClick={() => openLesson([...entry.prerequisiteIds, entry.id], "拆缺口", chapterTitles.get(entry.chapterId))}>拆缺口</button>
				<button className={styles.button} aria-expanded={editNote === entry.id} onClick={() => setEditNote(editNote === entry.id ? undefined : entry.id)}>这里报告存疑</button>
			</div>
			{noteEditor(entry.id)}
		</article>;
	};

	return <StudyFrame>
		<header className={styles.ledger}>
			<h1>{formatSourceDisplayTitle(data.name)}</h1>
			<div className={styles.headline}><span>掌握 <strong>{percent(data.mastery)}</strong><span className={styles.muted}> · 已学 {percent(data.learned)}</span></span>
				<span className={styles.muted}>{data.points} 个知识点 · {data.conclusionCount} 条核心结论</span></div>
			<Progress mastery={data.mastery} learned={data.learned} />
			<div className={styles.legend}>{bands.map((status) => <span key={status}><StateLabel status={status} /> <strong>{data.counts[status]}</strong></span>)}</div>
			{confidentMisses.length > 0 && <details className={styles.misses}>
				<summary>有把握却答错 · {confidentMisses.length} 个知识点</summary>
				{confidentMisses.map(node => <article className={styles.defense} key={node.id}>
					<h3><Link href={nodeLink(node.id)}><StudyMathText text={node.name} /></Link></h3>
					<p><StudyMathText text={node.statement} /></p>
					<button type="button" className={styles.button} disabled={busy}
						onClick={() => openLesson([node.id], "再测一次", undefined, 0, 0, { min: 1, max: 1, chapters: [] })}>
						再测一次
					</button>
				</article>)}
			</details>}
			{data.chapters.length > 0 && <section className={styles.heatmap} aria-label="全书热力带">
				<h2>全书热力带</h2>
				<div className={styles.bands}>{data.chapters.map((chapter) => <button type="button" key={chapter.id} title={chapterName(chapter.title)}
					aria-label={`${chapterName(chapter.title)}，${chapter.points} 个知识点，掌握 ${percent(chapter.mastery)}`}
					style={{ flexGrow: chapter.points || 1 }} onClick={() => openChapter(chapter.id, true)}>
					<span aria-hidden="true" className={styles.stack}>{bands.map((status) => <i key={status} data-state={status}
						style={{ flexGrow: chapter.points ? chapter.counts[status] : Number(status === "unseen") }} />)}</span>
					<span aria-hidden="true">{chapterMark(chapter.title)}</span>
				</button>)}</div>
			</section>}
			{data.topConclusions.length > 0 && <section className={`${styles.tabContent} mt-4`} data-testid="source-top-conclusions">
				<div className="mb-3 flex items-baseline justify-between gap-3"><h2>2 分钟全局快筛 · 核心结论</h2><span className={styles.muted}>先看最能覆盖全篇的 5 条</span></div>
				{data.topConclusions.map((conclusion: TopConclusion) => <article key={conclusion.nodeId} className={styles.defense}>
					<div className={styles.pointTitle}><Link href={nodeLink(conclusion.nodeId)}><StudyMathText text={conclusion.title} /></Link><StateLabel status={conclusion.status} /></div>
					<p><StudyMathText text={conclusion.statement} /></p>
					<p className={styles.muted}>最脆弱假设：<StudyMathText text={conclusion.fragileAssumption.trim().replace(/[。．.]+$/, "")} /> · 整章约 {conclusion.estimatedMinutes} 分钟{conclusion.chapterTitle ? ` · ${chapterName(conclusion.chapterTitle)}` : ""}</p>
					<div className={styles.actions}>
						<button type="button" className={styles.button} disabled={Boolean(actionBusy) || conclusion.parked || queuedQuickReview.has(conclusion.nodeId)} onClick={() => void studyAction("enqueue_quick_review", conclusion.nodeId)}>{queuedQuickReview.has(conclusion.nodeId) ? "已收进轻卡" : "收进轻卡"}</button>
						<button type="button" className={styles.button} disabled={busy || Boolean(actionBusy)} onClick={() => openLesson([conclusion.nodeId], "10 分钟微课", conclusion.chapterTitle ? chapterName(conclusion.chapterTitle) : undefined, 0, 1)}>10 分钟微课</button>
						{conclusion.parked
							? <button type="button" className={styles.button} disabled={Boolean(actionBusy)} onClick={() => void studyAction("unpark_node", conclusion.nodeId)}>恢复</button>
							: <button type="button" className={styles.button} disabled={Boolean(actionBusy)} onClick={() => void studyAction("park_node", conclusion.nodeId)}>暂跳过</button>}
					</div>
				</article>)}
			</section>}
			{data.points > 0 ? <div className={styles.startActions}>
				{(freshSource || recommendation) && <button type="button" className={`${styles.button} ${styles.primary} ${styles.next}`} disabled={busy} onClick={resume}>
					<span><strong>{freshSource ? "先做 5 题核心结论快测（约 5 分钟）" : `接着学${nextChapter ? ` · ${chapterName(nextChapter.title)}` : " · 到期复习"}`}</strong>
						{!freshSource && recommendation && <small>{[
							recommendation.reviewNodeIds.length ? `先热身 ${recommendation.reviewNodeIds.length} 题复习` : "",
							recommendation.blindSpotNodeIds.length ? `讲 ${recommendation.blindSpotNodeIds.length} 个盲区` : "",
							`约 ${recommendation.minutes} 分钟`,
						].filter(Boolean).join(" · ")}</small>}</span>
					<ArrowRight size={18} aria-hidden="true" />
				</button>}
				<button type="button" className={styles.button} disabled={busy} onClick={wholeProbe}>完整摸底</button>
			</div> : <div className={styles.actions}><Link className={styles.button} href={data.originalHref}>看原文</Link></div>}
			{feedback}
			{error && <p role="status">{error} <button onClick={load}>重试</button></p>}
		</header>
		<nav aria-label="资料学习视图" className={styles.tabs}>
			{([ ["chapters", "按章"], ["defense", "结论攻防"], ["doubts", `存疑 ${data.doubtCount}`] ] as const)
				.map(([value, label]) => <button key={value} type="button" aria-pressed={tab === value}
					onClick={() => { setTab(value); setEditNote(undefined); }}>{label}</button>)}
		</nav>
		{tab === "chapters" && (active ? <div className={styles.workspace}>
			<ol className={styles.chapters} aria-label="原文章节目录">
				{data.chapters.map((chapter) => <li key={chapter.id} id={chapter.id}>
					<div className={styles.chapter} data-selected={active.id === chapter.id} role="button" tabIndex={0} aria-expanded={expanded === chapter.id}
						onClick={() => openChapter(chapter.id)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openChapter(chapter.id); } }}>
						<span><strong>{chapterName(chapter.title)}</strong><span className="flex items-center gap-1"><span className={styles.muted}>{chapter.parked ? "暂不学" : "已懂"}</span>{chapter.parked
							? <button type="button" className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-background" onClick={event => { event.stopPropagation(); void studyAction("unpark_chapter", chapter.id); }}>恢复</button>
							: <button type="button" className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-background" onClick={event => { event.stopPropagation(); void studyAction("park_chapter", chapter.id); }}>暂不学</button>}
							<ChevronDown size={16} className={styles.chevron} aria-hidden="true" /></span></span>
						<Progress mastery={chapter.mastery} learned={chapter.learned} />
						<span className={styles.muted}><span>{chapter.points} 点 · {chapter.learned === 0 ? "没学" : chapter.mastery === 0 && !chapter.counts.stuck ? "讲过 · 待测" : `掌握 ${percent(chapter.mastery)}`}</span>
							{chapter.due > 0 && <span className={styles.due}>待复习 {chapter.due}</span>}</span>
					</div>
					{expanded === chapter.id && <div className={styles.mobileDetail}>{chapterDetail(chapter)}</div>}
				</li>)}
			</ol>
			<div className={styles.desktopDetail}>{chapterDetail(active)}</div>
		</div> : <p className={styles.notice}>这份资料暂无章节和知识点，可先打开原文。</p>)}
		{tab === "defense" && <section className={styles.tabContent}>
			<h2>{data.defenses.length} 场核心结论攻防</h2>
			{data.defenses.length ? data.defenses.map(defenseCard) : <p className={styles.muted}>这份资料暂无推理链结论。</p>}
		</section>}
		{tab === "doubts" && <section className={styles.tabContent}>
			<h2>存疑账本</h2>
			{!data.doubts.length && <p className={styles.muted}>目前没有存疑。可在结论攻防或知识点批注中记下待核问题。</p>}
			{data.doubts.map(({ nodeId, chapterId, text, pins }) => <article className={styles.defense} key={nodeId}>
				<div className={styles.pointTitle}><span className={styles.muted}>{chapterTitles.get(chapterId)}</span><span>{pins.includes("question") ? "疑问" : "待核"}</span></div>
				<h3><Link href={nodeLink(nodeId)}><StudyMathText text={data.propositions[nodeId]!.name} /></Link></h3>
				{text && <p className={styles.note}><StudyMathText text={text} /></p>}
				<button className={styles.button} aria-expanded={editNote === nodeId} onClick={() => setEditNote(editNote === nodeId ? undefined : nodeId)}>编辑批注</button>
				{noteEditor(nodeId)}
			</article>)}
		</section>}
	</StudyFrame>;
}

function StudyFrame({ children }: { children: ReactNode }) {
	return <div className={`${styles.frame} h-dvh`}>
		<TopBar><Link className={styles.back} href="/graph"><ArrowLeft size={17} aria-hidden="true" /> 图谱</Link><span>资料学习</span></TopBar>
		<main className={styles.scroll}><div className={styles.content}>{children}</div></main>
	</div>;
}
