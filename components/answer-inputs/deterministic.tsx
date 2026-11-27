"use client";

import { MathChoice } from "./math-choice";
import { useT } from "@/lib/i18n";
import { useState } from "react";
import { ToolContentResponse } from "@/components/ai-elements/message";
import { normalizeOptions, seededRandom, shuffleOptions, type AnswerRequest, type QuizToolInput } from "@/src/core";



interface Props {
	input: QuizToolInput;
	value: AnswerRequest;
	onChange: (value: AnswerRequest) => void;
	disabled?: boolean;
	idPrefix: string;
}

const fieldClass = "lh-input w-full min-w-0 rounded-lg border bg-background px-3 py-2 text-sm outline-none focus:border-primary disabled:opacity-50";

export function DeterministicAnswerInput({ input, value, onChange, disabled = false, idPrefix }: Props) {
	const t = useT();
	const labels = { numeric: t("answerInput.numeric"), unit: t("answerInput.unit"), ordering: t("answerInput.ordering"), orderingHint: t("answerInput.orderingHint"), moveUp: t("answerInput.moveUp"), moveDown: t("answerInput.moveDown"), position: t("answerInput.position"), matching: t("answerInput.matching"), chooseMatch: t("answerInput.chooseMatch"), matchFor: t("answerInput.matchFor"), blank: t("answerInput.blank") };
	const [announcement, setAnnouncement] = useState("");
	const options = normalizeOptions(input.options);
	const initialOrder = shuffleOptions(options, seededRandom(idPrefix));
	const order = value.orderedValues ?? initialOrder.map((option) => option.value);
	const move = (from: number, to: number) => {
		const next = [...order];
		const [item] = next.splice(from, 1);
		next.splice(to, 0, item!);
		onChange({ ...value, orderedValues: next });
		setAnnouncement(`${options.find((option) => option.value === item)!.label}. ${labels.position} ${to + 1} / ${order.length}`);
	};

	if (input.answerType === "numeric") {
		return <div className="flex flex-wrap gap-3 pb-3" data-testid="numeric-answer-input">
			<label className="min-w-40 flex-1 text-sm" htmlFor={`${idPrefix}-number`}>
				<span className="mb-1 block text-muted-foreground">{labels.numeric}</span>
				<input id={`${idPrefix}-number`} type="number" step="any" value={value.numericValue ?? ""} disabled={disabled}
					onChange={(event) => onChange({ ...value, numericValue: event.target.value === "" ? undefined : event.target.valueAsNumber })} className={fieldClass} />
			</label>
			{input.unit && <label className="w-36 text-sm" htmlFor={`${idPrefix}-unit`}>
				<span className="mb-1 block text-muted-foreground">{labels.unit}</span>
				<input id={`${idPrefix}-unit`} value={value.unit ?? ""} disabled={disabled} onChange={(event) => onChange({ ...value, unit: event.target.value })} className={fieldClass} />
			</label>}
		</div>;
	}

	if (input.answerType === "ordering") {
		return <div className="pb-3" data-testid="ordering-answer-input">
			<p id={`${idPrefix}-order-label`} className="mb-1 text-sm font-medium">{labels.ordering}</p>
			<p id={`${idPrefix}-order-help`} className="mb-2 text-xs text-muted-foreground">{labels.orderingHint}</p>
			<ol aria-labelledby={`${idPrefix}-order-label`} aria-describedby={`${idPrefix}-order-help`} className="flex flex-col gap-2">
				{order.map((key, index) => {
					const option = options.find((item) => item.value === key)!;
					return <li key={key} tabIndex={disabled ? -1 : 0} draggable={!disabled} aria-disabled={disabled} data-order-value={key}
						className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
						onDragStart={(event) => { event.dataTransfer.setData("text/plain", key); event.dataTransfer.effectAllowed = "move"; }}
						onDragOver={(event) => { if (!disabled) event.preventDefault(); }}
						onDrop={(event) => { event.preventDefault(); if (!disabled) move(order.indexOf(event.dataTransfer.getData("text/plain")), index); }}
						onKeyDown={(event) => {
							if (disabled || event.target !== event.currentTarget || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
							event.preventDefault(); event.stopPropagation();
							const target = index + (event.key === "ArrowUp" ? -1 : 1);
							if (target >= 0 && target < order.length) move(index, target);
						}}>
						<span className="tabular-nums text-muted-foreground">{index + 1}.</span>
						<div className="min-w-0 flex-1"><ToolContentResponse>{option.label}</ToolContentResponse></div>
						<button type="button" disabled={disabled || index === 0} aria-label={`${labels.moveUp}: ${option.label}`} className="rounded border px-2 py-1 hover:bg-accent disabled:opacity-40" onClick={(event) => { move(index, index - 1); event.currentTarget.parentElement!.focus(); }}>↑</button>
						<button type="button" disabled={disabled || index === order.length - 1} aria-label={`${labels.moveDown}: ${option.label}`} className="rounded border px-2 py-1 hover:bg-accent disabled:opacity-40" onClick={(event) => { move(index, index + 1); event.currentTarget.parentElement!.focus(); }}>↓</button>
					</li>;
				})}
			</ol>
			<p role="status" aria-live="polite" className="sr-only">{announcement}</p>
		</div>;
	}

	if (input.answerType === "matching") {
		const left = normalizeOptions(input.leftOptions);
		const right = shuffleOptions(normalizeOptions(input.rightOptions), seededRandom(idPrefix));
		return <fieldset disabled={disabled} className="flex flex-col gap-2 pb-3" data-testid="matching-answer-input">
			<legend className="mb-2 text-sm font-medium">{labels.matching}</legend>
			{left.map((option, index) => <div key={option.value} className="grid grid-cols-1 sm:grid-cols-2 items-center gap-3 rounded-lg border p-3 text-sm">
				<label htmlFor={`${idPrefix}-match-${index}`}><ToolContentResponse>{option.label}</ToolContentResponse></label>
				<MathChoice id={`${idPrefix}-match-${index}`} label={`${labels.matchFor}: ${option.label}`} placeholder={labels.chooseMatch} value={value.matches?.find(pair=>pair.left===option.value)?.right ?? ""} disabled={disabled} options={right.map(item=>({...item,disabled:value.matches?.some(pair=>pair.left!==option.value && pair.right===item.value)}))} onChange={right=>onChange({...value,matches:[...(value.matches??[]).filter(pair=>pair.left!==option.value),{left:option.value,right}]})} />
			</div>)}
		</fieldset>;
	}

	if (input.answerType === "fill_blanks") {
		return <fieldset disabled={disabled} className="flex flex-col gap-2 pb-3" data-testid="fill-blanks-answer-input">
			{input.blanks!.map((blank) => <label key={blank.id} htmlFor={`${idPrefix}-blank-${blank.id}`} className="flex items-center gap-3 text-sm">
				<span className="shrink-0 text-muted-foreground">{labels.blank} {blank.id}</span>
				<input id={`${idPrefix}-blank-${blank.id}`} value={value.blanks?.find((item) => item.id === blank.id)?.value ?? ""} className={fieldClass}
					onChange={(event) => onChange({ ...value, blanks: [...(value.blanks ?? []).filter((item) => item.id !== blank.id), { id: blank.id, value: event.target.value }] })} />
			</label>)}
		</fieldset>;
	}
}
