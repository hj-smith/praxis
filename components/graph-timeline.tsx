"use client";

import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronLeftIcon, ChevronRightIcon, Clock3Icon, ListIcon, MinusIcon, PauseIcon, PlayIcon, PlusIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { GraphHistoryEvent, GraphHistoryPayload } from "@/src/core";
import { graphHistoryCopy, graphHistoryRecordText } from "./graph-history-copy.ts";
import { displayTitle } from "./session-title";

export interface GraphTimelineProps {
	start: number;
	end: number;
	value: number;
	onChange: (value: number) => void;
	history?: GraphHistoryPayload;
	onSelectEvent?: (event: GraphHistoryEvent) => void;
	onPlaybackBeat?: (at: number, events: readonly GraphHistoryEvent[], duration: number) => void;
}

type TimeRange = { from: number; to: number };
const KINDS = ["session", "extraction", "source", "review"] as const;
const PLAYBACK_DURATION_MS = 12_000;
const PAGE_SIZE = 50;
const isTime = (at: number) => Number.isFinite(at) && Math.abs(at) <= 8.64e15;
const clamp = (at: number, from: number, to: number) => Math.max(from, Math.min(to, at));

/** Native datetime-local fields use local calendar parts, never UTC labels. */
function localDateInput(at: number): string {
	const date = new Date(at);
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function GraphTimeline({ start, end, value, onChange, history, onSelectEvent, onPlaybackBeat }: GraphTimelineProps) {
	const { locale } = useI18n();
	const copy = graphHistoryCopy(locale);
	const id = useId();
	const triggerRef = useRef<HTMLButtonElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const transportRef = useRef<HTMLDivElement>(null);
	const previousView = useRef<"collapsed" | "expanded" | "transport">("collapsed");
	const [view, setView] = useState<"collapsed" | "expanded" | "transport">("collapsed");
	const [kind, setKind] = useState<GraphHistoryEvent["kind"] | "all">("all");
	const [range, setRange] = useState<TimeRange | null>(null);
	const [draft, setDraft] = useState<{ from: string; to: string } | null>(null);
	const [rangeError, setRangeError] = useState(false);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [pageSize, setPageSize] = useState(PAGE_SIZE);
	const [playback, setPlayback] = useState<{ from: number; to: number; events: GraphHistoryEvent[] } | null>(null);
	const validBounds = isTime(start) && isTime(end) && start <= end;
	const windowFrom = validBounds ? clamp(range?.from ?? start, start, end) : null;
	const windowTo = validBounds ? clamp(range?.to ?? end, windowFrom!, end) : null;
	const cursor = validBounds ? clamp(isTime(value) ? value : end, start, end) : null;
	const atPresent = cursor === end;
	const dateTime = useMemo(() => new Intl.DateTimeFormat(locale, {
		year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
	}), [locale]);
	const axisTime = useMemo(() => new Intl.DateTimeFormat(locale, {
		month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
	}), [locale]);
	const events = useMemo(() => (history?.events ?? [])
		.filter((event) => isTime(event.at) && KINDS.includes(event.kind))
		.slice().sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)), [history]);
	const intervalEvents = useMemo(() => windowFrom === null || windowTo === null ? []
		: events.filter((event) => event.at >= windowFrom && event.at <= windowTo), [events, windowFrom, windowTo]);
	const visibleEvents = useMemo(() => intervalEvents.filter((event) => kind === "all" || event.kind === kind), [intervalEvents, kind]);
	const extractionCounts = useMemo(() => {
		const nodes = new Set<string>();
		const chains = new Set<string>();
		for (const event of intervalEvents) if (event.kind === "extraction") {
			for (const node of event.nodeIds) nodes.add(node);
			for (const chain of event.chainIds) chains.add(chain);
		}
		return { nodes: nodes.size, chains: chains.size };
	}, [intervalEvents]);
	const previous = cursor === null ? undefined : visibleEvents.findLast((event) => event.at < cursor);
	const next = cursor === null ? undefined : visibleEvents.find((event) => event.at > cursor);
	const selected = visibleEvents.find((event) => event.id === selectedId && event.at === cursor);
	const emitChange = useEffectEvent((at: number) => onChange(at));
	const emitBeat = useEffectEvent((at: number, entries: GraphHistoryEvent[], duration: number) => onPlaybackBeat?.(at, entries, duration));

	useEffect(() => {
		if (view === "expanded") closeRef.current?.focus();
		else if (view === "transport" && previousView.current === "expanded") transportRef.current?.focus();
		else if (view === "collapsed" && previousView.current !== "collapsed") triggerRef.current?.focus();
		previousView.current = view;
	}, [view]);

	useEffect(() => {
		if (playback === null) return;
		if (playback.events.length) {
			const beats = new Map<number, GraphHistoryEvent[]>();
			for (const event of playback.events) {
				const entries = beats.get(event.at);
				if (entries) entries.push(event); else beats.set(event.at, [event]);
			}
			const sequence = [...beats];
			const duration = Math.max(115, Math.min(790, PLAYBACK_DURATION_MS / sequence.length));
			let step = 0, timer = 0;
			const advance = () => {
				const beat = sequence[step++];
				if (!beat) { emitChange(playback.to); setPlayback(null); return; }
				emitBeat(beat[0], beat[1], duration);
				timer = window.setTimeout(advance, duration);
			};
			timer = window.setTimeout(advance, 0);
			return () => window.clearTimeout(timer);
		}
		const beganAt = performance.now();
		let frame = 0;
		const advance = (now: number) => {
			const progress = Math.min(1, Math.max(0, (now - beganAt) / PLAYBACK_DURATION_MS));
			emitChange(Math.round(playback.from + (playback.to - playback.from) * progress));
			if (progress >= 1) setPlayback(null);
			else frame = requestAnimationFrame(advance);
		};
		frame = requestAnimationFrame(advance);
		return () => cancelAnimationFrame(frame);
	}, [playback]);

	useEffect(() => {
		if (view === "collapsed") return;
		const pause = () => setPlayback(null);
		window.addEventListener("blur", pause);
		return () => window.removeEventListener("blur", pause);
	}, [view]);

	function close() {
		setPlayback(null);
		setView("collapsed");
	}
	function titleOf(event: GraphHistoryEvent) {
		return event.kind === "extraction" && !event.sourceId && event.title === "Graph extraction" ? copy.unattributedExtraction : displayTitle(event.title);
	}
	function selectEvent(event: GraphHistoryEvent) {
		setPlayback(null);
		setSelectedId(event.id);
		onChange(event.at); // Preserve the persisted instant, including tied timestamps.
		onSelectEvent?.(event);
		setView("transport");
	}
	function changeRange(from: number, to: number) {
		setPlayback(null);
		setRange({ from, to });
		setDraft(null);
		setRangeError(false);
		setPageSize(PAGE_SIZE);
		if (cursor !== null && (cursor < from || cursor > to)) onChange(clamp(cursor, from, to));
	}
	function zoom(factor: number) {
		if (windowFrom === null || windowTo === null || cursor === null) return;
		const span = Math.min(end - start, Math.max(1, (windowTo - windowFrom) * factor));
		const center = clamp(cursor, windowFrom, windowTo);
		const from = clamp(Math.round(center - span / 2), start, end - span);
		changeRange(from, Math.round(from + span));
	}
	function togglePlayback() {
		if (playback !== null) { setPlayback(null); return; }
		if (windowFrom === null || windowTo === null || cursor === null || windowTo <= windowFrom) return;
		const from = cursor < windowFrom || cursor >= windowTo ? windowFrom : cursor;
		onChange(from);
		setPlayback({ from, to: windowTo, events: onPlaybackBeat ? visibleEvents.filter(({ at }) => at >= from && at <= windowTo) : [] });
		setView("transport");
	}
	function returnPresent() {
		setPlayback(null); setRange(null); setDraft(null); setRangeError(false); setSelectedId(null); setPageSize(PAGE_SIZE); onChange(end);
	}
	function handleTimeKey(event: KeyboardEvent) {
		if (!["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp", "Home", "End"].includes(event.key)) return;
		if (windowFrom === null || windowTo === null) return;
		setPlayback(null);
		event.preventDefault();
		if (event.key === "Home" || event.key === "End") onChange(event.key === "Home" ? windowFrom : windowTo);
		else if (event.key === "ArrowLeft" || event.key === "ArrowDown") { if (previous) selectEvent(previous); }
		else if (next) selectEvent(next);
	}

	if (view === "collapsed") return <button
		ref={triggerRef}
		type="button"
		data-testid="terrain-timeline-toggle"
		className="lh-button h-9 max-h-11 max-w-full gap-1.5 bg-background/95 px-3 text-xs shadow-md backdrop-blur"
		aria-expanded={false}
		aria-controls={`${id}-panel`}
		title={copy.expand}
		onClick={() => setView(validBounds ? "transport" : "expanded")}
	>
		<Clock3Icon className="size-3.5 text-primary" aria-hidden="true" />
		<span>{copy.title}</span>
		{events.length > 0 && <span className="text-muted-foreground tabular-nums">{events.length}</span>}
	</button>;

	if (view === "transport" && validBounds && cursor !== null && windowFrom !== null && windowTo !== null) return <div
		ref={transportRef}
		data-testid="terrain-timeline-transport"
		role="group"
		tabIndex={0}
		aria-label={copy.transport}
		aria-describedby={`${id}-transport-help`}
		className="flex h-11 max-h-11 w-full min-w-0 max-w-full items-center rounded-xl border border-border bg-card/95 text-xs shadow-md backdrop-blur focus-visible:outline-2 focus-visible:outline-ring"
		onKeyDown={(event) => {
			if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
			else if (!event.defaultPrevented) handleTimeKey(event);
		}}
	>
		<span id={`${id}-transport-help`} className="sr-only">{copy.transportHelp}</span>
		<button type="button" className="lh-icon-button size-9 shrink-0" disabled={!previous} aria-label={copy.previous} title={copy.previous} onClick={() => previous && selectEvent(previous)}><ChevronLeftIcon className="size-4" aria-hidden="true" /></button>
		<button type="button" className="lh-icon-button size-9 shrink-0 text-primary" disabled={visibleEvents.length === 0 || windowFrom === windowTo} aria-label={playback ? copy.pause : copy.play} title={playback ? copy.pause : copy.play} aria-pressed={playback !== null} onClick={togglePlayback}>{playback ? <PauseIcon className="size-4" aria-hidden="true" /> : <PlayIcon className="size-4" aria-hidden="true" />}</button>
		<button type="button" className="lh-icon-button size-9 shrink-0" disabled={!next} aria-label={copy.next} title={copy.next} onClick={() => next && selectEvent(next)}><ChevronRightIcon className="size-4" aria-hidden="true" /></button>
		<time dateTime={new Date(cursor).toISOString()} aria-label={dateTime.format(cursor)} title={dateTime.format(cursor)} className="min-w-0 max-w-32 shrink-0 truncate px-1 text-center font-medium text-foreground tabular-nums">{atPresent ? copy.now : axisTime.format(cursor)}</time>
		<div className="relative hidden h-9 min-w-12 flex-1 sm:block">
			{/* One tick per recorded event, so the strip shows when things happened without opening the list. */}
			{windowTo > windowFrom && <div aria-hidden="true" className="pointer-events-none absolute inset-x-1.5 bottom-1 h-1.5">
				{visibleEvents.map((event) => <span key={event.id}
					className={`absolute bottom-0 h-1.5 w-px ${event.kind === "review" ? "bg-[var(--lh-success)]" : event.at <= cursor ? "bg-primary" : "bg-muted-foreground/40"}`}
					style={{ left: `${(event.at - windowFrom) / (windowTo - windowFrom) * 100}%` }} />)}
			</div>}
			<input type="range" min={windowFrom} max={windowTo} step={1} value={clamp(cursor, windowFrom, windowTo)}
				aria-label={copy.cursor} aria-valuetext={dateTime.format(clamp(cursor, windowFrom, windowTo))} aria-describedby={`${id}-transport-help`}
				disabled={windowFrom === windowTo} className="relative h-9 w-full cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-ring"
				onPointerDown={() => setPlayback(null)} onKeyDown={handleTimeKey}
				onChange={(event) => { setPlayback(null); const at = Number(event.currentTarget.value); if (isTime(at)) onChange(clamp(at, windowFrom, windowTo)); }} />
		</div>
		<button type="button" className="lh-icon-button size-9 shrink-0" aria-label={copy.present} title={copy.present} onClick={returnPresent}><RotateCcwIcon className="size-4" aria-hidden="true" /></button>
		<button type="button" data-testid="timeline-transport-open" className="lh-icon-button size-9 shrink-0" aria-label={copy.reopen} title={copy.reopen} aria-expanded={false} aria-controls={`${id}-panel`} onClick={() => setView("expanded")}><ListIcon className="size-4" aria-hidden="true" /></button>
		<button type="button" className="lh-icon-button size-9 shrink-0" aria-label={copy.close} title={copy.close} onClick={close}><XIcon className="size-4" aria-hidden="true" /></button>
	</div>;

	const fields = draft ?? { from: windowFrom === null ? "" : localDateInput(windowFrom), to: windowTo === null ? "" : localDateInput(windowTo) };
	const noHistory = events.length === 0;
	return <section
		id={`${id}-panel`}
		data-testid="terrain-timeline"
		className="flex max-h-[min(60dvh,34rem)] w-full min-w-0 max-w-full flex-col rounded-xl border border-border bg-card/95 p-2.5 text-xs shadow-xl backdrop-blur"
		aria-labelledby={`${id}-title`}
		onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }}
	>
		<div className="flex shrink-0 items-center justify-between gap-2">
			<h2 id={`${id}-title`} className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-foreground">
				<Clock3Icon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />{copy.title}
			</h2>
			<button ref={closeRef} type="button" className="lh-icon-button size-9 shrink-0" aria-label={copy.close} title={copy.close} onClick={close}>
				<XIcon className="size-4" aria-hidden="true" />
			</button>
		</div>
		<div className="flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain pt-1 touch-pan-y">
			{!validBounds ? <p role="status" className="text-muted-foreground">{copy.invalidDates}</p> : <>
				<div className="flex flex-wrap items-center justify-between gap-1">
					<time dateTime={new Date(cursor!).toISOString()} className="font-medium text-foreground tabular-nums">
						{atPresent ? `${copy.now} · ` : ""}{dateTime.format(cursor!)}
					</time>
					<button type="button" className="lh-button px-2 text-xs text-primary" onClick={returnPresent}>{copy.present}</button>
				</div>
				<div>
					<div className="flex min-w-0 items-center gap-1">
						<button type="button" className="lh-icon-button size-9 shrink-0" disabled={!previous} aria-label={copy.previous} title={copy.previous} onClick={() => previous && selectEvent(previous)}><ChevronLeftIcon className="size-4" aria-hidden="true" /></button>
						<button type="button" className="lh-icon-button size-9 shrink-0 text-primary" disabled={visibleEvents.length === 0 || windowFrom === windowTo} aria-label={playback ? copy.pause : copy.play} title={playback ? copy.pause : copy.play} aria-pressed={playback !== null} onClick={togglePlayback}>{playback ? <PauseIcon className="size-4" aria-hidden="true" /> : <PlayIcon className="size-4" aria-hidden="true" />}</button>
						<button type="button" className="lh-icon-button size-9 shrink-0" disabled={!next} aria-label={copy.next} title={copy.next} onClick={() => next && selectEvent(next)}><ChevronRightIcon className="size-4" aria-hidden="true" /></button>
						<div className="relative min-w-0 flex-1">
							<input type="range" min={windowFrom!} max={windowTo!} step={1} value={clamp(cursor!, windowFrom!, windowTo!)}
								aria-label={copy.cursor} aria-valuetext={dateTime.format(clamp(cursor!, windowFrom!, windowTo!))} aria-describedby={`${id}-keyboard`}
								disabled={windowFrom === windowTo} className="block h-11 w-full min-w-0 cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-ring"
								onPointerDown={(event) => { setPlayback(null); event.currentTarget.setPointerCapture?.(event.pointerId); }}
								onPointerUp={() => setView("transport")}
								onKeyDown={handleTimeKey}
								onChange={(event) => { setPlayback(null); const at = Number(event.currentTarget.value); if (isTime(at)) onChange(clamp(at, windowFrom!, windowTo!)); }} />
							{/* Actual elapsed-time marks share the slider's axis; the event list supplies selection. */}
							<div aria-hidden="true" className="pointer-events-none absolute inset-x-2 bottom-0 h-2" data-testid="timeline-event-spacing">
								{visibleEvents.map((event) => <span key={event.id} data-event-at={event.at}
									title={`${copy.kinds[event.kind]} · ${dateTime.format(event.at)} · ${titleOf(event)}`}
									className={`absolute bottom-0 w-0.5 ${event.id === selected?.id ? "h-2 bg-primary" : "h-1 bg-muted-foreground/70"}`}
									style={{ left: `${windowFrom === windowTo ? 50 : (event.at - windowFrom!) / (windowTo! - windowFrom!) * 100}%` }} />)}
							</div>
						</div>
						<button type="button" className="lh-icon-button size-9" disabled={windowTo! - windowFrom! <= 1} aria-label={copy.zoomIn} title={copy.zoomIn} onClick={() => zoom(0.5)}><PlusIcon className="size-4" aria-hidden="true" /></button>
						<button type="button" className="lh-icon-button size-9" disabled={windowFrom === start && windowTo === end} aria-label={copy.zoomOut} title={copy.zoomOut} onClick={() => zoom(2)}><MinusIcon className="size-4" aria-hidden="true" /></button>
					</div>
					<div className="mt-1 flex flex-wrap justify-between gap-x-2 gap-y-1 text-muted-foreground tabular-nums"><span>{axisTime.format(windowFrom!)}</span><span>{axisTime.format(windowTo!)}</span></div>
				</div>
			</>}
			<fieldset className="min-w-0">
				<legend className="mb-1 text-muted-foreground">{copy.filters}</legend>
				<div className="flex flex-wrap gap-1">
					{(["all", ...KINDS] as const).map((option) => <button type="button" key={option} aria-pressed={kind === option}
						className="lh-button px-2 text-xs [&[aria-pressed=true]]:border-primary [&[aria-pressed=true]]:bg-primary/10 [&[aria-pressed=true]]:text-primary"
						onClick={() => { setKind(option); setPageSize(PAGE_SIZE); setPlayback(null); }}>
						{option === "all" ? copy.allKinds : copy.kinds[option]} <span className="tabular-nums">{option === "all" ? intervalEvents.length : intervalEvents.filter((event) => event.kind === option).length}</span>
					</button>)}
				</div>
			</fieldset>
			{visibleEvents.length === 0 ? <p role="status" className="py-2 leading-relaxed text-muted-foreground">{noHistory ? copy.noHistory : copy.empty}</p> : <>
				<ol aria-label={copy.list} className="max-h-56 shrink-0 divide-y divide-border overflow-y-auto overscroll-contain border-y border-border">
					{visibleEvents.slice(0, pageSize).map((event) => <li key={event.id}>
						<button type="button" data-history-event={event.id} data-history-event-id={event.id} aria-pressed={selected?.id === event.id}
							className={`flex min-h-11 w-full flex-col gap-1 rounded-sm px-2 py-2 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring ${selected?.id === event.id ? "bg-primary/10 text-foreground" : "text-foreground"}`}
							onClick={() => selectEvent(event)}>
							<span className="flex w-full flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-muted-foreground"><span>{copy.kinds[event.kind]}</span><time dateTime={new Date(event.at).toISOString()} className="tabular-nums">{dateTime.format(event.at)}</time></span>
							<span className="w-full break-words font-medium [overflow-wrap:anywhere]">{titleOf(event)}</span>
							{(event.nodeIds.length > 0 || event.chainIds.length > 0) && <span className="text-muted-foreground">{event.kind === "session" || event.kind === "source" ? copy.currentLinks : copy.recordedLinks}{copy.related(event.nodeIds.length, event.chainIds.length)}</span>}
							{selected?.id === event.id && event.detail && <span className="w-full break-words leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{graphHistoryRecordText(event.detail, locale)}</span>}
						</button>
					</li>)}
				</ol>
				{visibleEvents.length > pageSize && <button type="button" className="lh-button px-3 text-xs" onClick={() => setPageSize((n) => n + PAGE_SIZE)}>{copy.showMore} ({pageSize}/{visibleEvents.length})</button>}
			</>}
			{validBounds && <>
				<p className="leading-relaxed text-muted-foreground" data-testid="timeline-interval-summary">{copy.intervalSummary(intervalEvents.length, extractionCounts.nodes, extractionCounts.chains)}</p>
				<details data-testid="timeline-range-options" className="text-muted-foreground">
					<summary className="cursor-pointer py-2 focus-visible:outline-2 focus-visible:outline-ring">{copy.chooseInterval}</summary>
					<form noValidate onSubmit={(event) => {
						event.preventDefault();
						const from = fields.from ? new Date(fields.from).getTime() : NaN;
						const to = fields.to ? new Date(fields.to).getTime() : NaN;
						if (!isTime(from) || !isTime(to) || from < start || to > end || from > to) { setRangeError(true); setPlayback(null); return; }
						changeRange(from, to);
					}} className="flex flex-col gap-1.5">
						<div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
							{(["from", "to"] as const).map((bound) => <label key={bound} className="flex min-w-0 flex-col gap-1 text-muted-foreground">
								<span>{copy[bound]}</span>
								<input type="datetime-local" step="0.001" value={fields[bound]} min={localDateInput(start)} max={localDateInput(end)} aria-invalid={rangeError || undefined} aria-describedby={`${id}-range-help${rangeError ? ` ${id}-range-error` : ""}`}
									className="min-h-9 w-full min-w-0 max-w-full rounded-md border border-border bg-background px-2 py-1 text-base text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:text-xs"
									onChange={(event) => { setDraft({ ...fields, [bound]: event.currentTarget.value }); setRangeError(false); setPlayback(null); }} />
							</label>)}
						</div>
						<p id={`${id}-range-help`} className="text-muted-foreground">{copy.localTime}</p>
						<div className="flex flex-wrap gap-2"><button type="submit" className="lh-button px-2 text-xs">{copy.apply}</button><button type="button" className="lh-button px-2 text-xs" onClick={() => changeRange(start, end)}>{copy.allTime}</button></div>
						{rangeError && <p id={`${id}-range-error`} role="alert" className="text-destructive">{copy.invalidRange}</p>}
					</form>
				</details>
			</>}
			<details className="pb-1 text-muted-foreground"><summary className="cursor-pointer py-2 focus-visible:outline-2 focus-visible:outline-ring">{copy.keyboardTitle}</summary><p id={`${id}-keyboard`} className="leading-relaxed">{copy.keyboard}</p></details>
		</div>
	</section>;
}
