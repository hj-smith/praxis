"use client";

import { useState } from "react";
import { ChevronDownIcon, MoonIcon } from "lucide-react";
import { NIGHT_STATUSES, type TonightFocusPayload, type TonightLogStatus, type TonightPlan } from "@/src/core/tonight-focus";
import { summarizeNights } from "@/src/core/tonight-review";

const marks = {
	ordinary: ["●", "寻常", "Usual", "text-emerald-700 dark:text-emerald-400"],
	fallback: ["○", "保底", "Fallback", "text-amber-700 dark:text-amber-400"],
	partial: ["◐", "做了一部分", "Partial", "text-primary"],
	missed: ["×", "没做", "Skipped", "text-foreground"],
	exempt: ["休", "休息", "Exempt", "text-muted-foreground"],
	unknown: ["—", "未记录", "Unknown", "text-muted-foreground"],
} as const;
const choices = [...NIGHT_STATUSES, "unknown"] as const;
const chip = "min-h-8 rounded-md border border-border bg-background px-2 py-1 hover:bg-accent disabled:opacity-60 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary";

export function statusLabel(status: TonightLogStatus | null, zh: boolean) {
	return marks[status ?? "unknown"][zh ? 1 : 2];
}

export function TonightReview({ payload, zh, busy, save }: {
	payload: TonightFocusPayload;
	zh: boolean;
	busy: boolean;
	save: (change: { action: "update_focus" } & TonightPlan | { action: "log"; date: string; status: TonightLogStatus | null }) => Promise<boolean>;
}) {
	const { focus, today } = payload;
	const [open, setOpen] = useState(false);
	const [twoWeeks, setTwoWeeks] = useState(false);
	const [selected, select] = useState("");
	const [editing, edit] = useState<"paused" | "released" | null>(null);
	const [reason, setReason] = useState("");
	const [reviewDate, setDate] = useState("");
	const days = twoWeeks && payload.historyDays ? payload.historyDays : payload.recentDays;
	const stats = summarizeNights(days);
	const day = days.find(d => d.date === selected);
	const muted = Boolean(focus.muteUntil && Date.parse(focus.muteUntil) > Date.now());
	const active = !focus.mode || focus.mode === "active";
	const paused = focus.mode === "paused";
	const due = paused && focus.reviewDate && focus.reviewDate <= today;
	const plan = async (patch: TonightPlan) => {
		if (await save({ action: "update_focus", ...patch })) edit(null);
	};
	function start(mode: "paused" | "released") {
		edit(mode);
		setReason(focus.reason ?? "");
		const nextMonth = new Date(Date.parse(today) + 30 * 86400000).toISOString().slice(0, 10);
		setDate(focus.reviewDate && focus.reviewDate > today ? focus.reviewDate : nextMonth);
	}
	return (
		<div className="mt-3 space-y-2 text-xs leading-relaxed" data-testid="tonight-review">
			{!active && (
				<div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 p-2.5">
					<div className="min-w-0 flex-1 break-words">
						<strong>{paused ? (zh ? "已暂缓" : "Paused") : (zh ? "已放下" : "Set aside")}</strong>
						{paused && focus.reviewDate && <span> · {due ? (zh ? "到复看这件事的日子了" : "Ready to revisit") : focus.reviewDate + (zh ? " 再看" : " revisit")}</span>}
						{focus.reason && <p className="whitespace-pre-wrap text-muted-foreground">{focus.reason}</p>}
					</div>
					<button type="button" className={chip} disabled={busy} onClick={() => void plan({ mode: "active", reason: "", reviewDate: "" })}>{zh ? "恢复做法" : "Resume"}</button>
				</div>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<button type="button" aria-expanded={open} className="inline-flex min-h-8 items-center gap-1.5 font-medium text-primary" onClick={() => setOpen(!open)}>
					<ChevronDownIcon className={open ? "size-4 rotate-180" : "size-4"} />
					{zh ? "回顾与补记" : "Review & edit"}
					<span className="font-normal text-muted-foreground">{zh ? `近 ${days.length} 晚 · ${stats.done} 晚做到` : `${stats.done} done in ${days.length} nights`}</span>
				</button>
				{active && focus.reminderEnabled && <button type="button" disabled={busy} className="inline-flex min-h-8 items-center gap-1 text-muted-foreground hover:text-primary" onClick={() => void plan({ muteUntil: muted ? "" : new Date(Date.now() + 86400000).toISOString() })}>
					<MoonIcon className="size-3.5" />{muted ? (zh ? "恢复提醒" : "Unmute") : (zh ? "静默 24 小时" : "Mute for 24h")}
				</button>}
			</div>
			{open && <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="tabular-nums text-muted-foreground">{days[0]?.date.slice(5)} – {today.slice(5)}</span>
					<div className="flex gap-1">
						{[false, true].map(two => <button key={String(two)} type="button" className={chip} disabled={two && !payload.historyDays} aria-pressed={twoWeeks === two} onClick={() => { setTwoWeeks(two); select(""); }}>{two ? 14 : 7}{zh ? " 晚" : " nights"}</button>)}
					</div>
				</div>
				<div className="grid grid-cols-7 gap-1">
					{days.map(d => {
						const [symbol, , , color] = marks[d.status ?? "unknown"];
						const label = d.date + " " + statusLabel(d.status, zh);
						return <button type="button" key={d.date} title={label} aria-label={label} aria-pressed={d.date === selected}
							className="flex min-h-12 flex-col items-center justify-center rounded-md border border-transparent bg-background tabular-nums hover:border-primary/60 aria-pressed:border-primary aria-pressed:bg-primary/10"
							onClick={() => select(selected === d.date ? "" : d.date)}>
							<span className="text-[11px] text-muted-foreground">{d.date.slice(-2)}</span>
							<span className={"text-base leading-5 " + color}>{!zh && d.status === "exempt" ? "–" : symbol}</span>
						</button>;
					})}
				</div>
				{day && <div className="space-y-2 border-y border-border py-2">
					<p className="font-medium">{day.date} · {statusLabel(day.status, zh)}</p>
					<div className="flex flex-wrap gap-1.5">
						{choices.map(key => <button key={key} type="button" disabled={busy} className={chip} aria-pressed={(day.status ?? "unknown") === key}
							onClick={async () => { if (await save({ action: "log", date: day.date, status: key === "unknown" ? null : key })) select(""); }}>
							{key === "unknown" ? (zh ? "撤回记录" : "Clear") : statusLabel(key, zh)}
						</button>)}
					</div>
				</div>}
				<div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
					{choices.map(key => <span key={key}><span className={marks[key][3]}>{key === "exempt" && !zh ? "–" : marks[key][0]}</span> {marks[key][zh ? 1 : 2]} {stats[key]}</span>)}
				</div>
				<p>{zh ? `可核实 ${stats.known} 晚，其中 ${stats.done} 晚做到了。休息和未记录的晚上不参与比较。` : `${stats.done} done across ${stats.known} known nights. Exempt and unknown nights are excluded.`}</p>
				{active && <p className="text-muted-foreground">{zh ? stats.tip : stats.tipEn}</p>}
				<p className="text-muted-foreground">{zh ? "点日期补记或修改。凌晨 5 点前算前一晚。" : "Tap a date to edit. Before 05:00 Beijing time counts toward the previous night."}</p>
				<div className="flex flex-wrap gap-2 border-t border-border pt-2">
					<button type="button" className={chip} onClick={() => start("paused")}>{paused ? (zh ? "改暂缓安排" : "Edit pause") : (zh ? "暂缓一阵" : "Pause")}</button>
					<button type="button" className={chip} onClick={() => start("released")}>{focus.mode === "released" ? (zh ? "改放下的原因" : "Edit reason") : (zh ? "先放下" : "Set aside")}</button>
				</div>
				{editing && <form className="space-y-2" onSubmit={e => { e.preventDefault(); void plan({ mode: editing, reason, reviewDate: editing === "paused" ? reviewDate : "" }); }}>
					<label className="block">{zh ? "原因（可不填）" : "Reason (optional)"}
						<textarea className="mt-1 w-full rounded-md border border-border bg-background p-2" rows={2} maxLength={200} value={reason} onChange={e => setReason(e.target.value)} />
					</label>
					{editing === "paused" && <label className="flex flex-wrap items-center gap-2">{zh ? "哪天再看" : "Revisit on"}
						<input className={chip} type="date" required min={today} value={reviewDate} onChange={e => setDate(e.target.value)} />
					</label>}
					<p className="text-muted-foreground">{zh ? "保留记录，暂停提醒。只有点恢复才会继续。" : "History stays. Reminders stop until you resume."}</p>
					<div className="flex gap-2">
						<button type="submit" disabled={busy} className={chip}>{zh ? "保存安排" : "Save plan"}</button>
						<button type="button" className={chip} onClick={() => edit(null)}>{zh ? "取消" : "Cancel"}</button>
					</div>
				</form>}
			</div>}
		</div>
	);
}
