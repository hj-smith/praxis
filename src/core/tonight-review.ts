type Night = { date: string; status: "ordinary" | "fallback" | "partial" | "missed" | "exempt" | null };

/** Only explicit outcomes enter the comparison. Exempt and unknown are separate. */
export function summarizeNights(days: ReadonlyArray<Night>) {
	const counts = { ordinary: 0, fallback: 0, partial: 0, missed: 0, exempt: 0, unknown: 0 };
	for (const { status } of days) counts[status ?? "unknown"]++;
	const done = counts.ordinary + counts.fallback;
	const known = done + counts.partial + counts.missed;
	const [tip, tipEn] = known === 0
		? ["还没有可比较的记录。点日期可以补记，想不起来就留空。", "No results to compare yet. Tap a date to log it, or leave it blank."]
		: known < 5
			? ["记录还少。下次做完就点一下，忘记的那晚可以留空。", "Only a few nights recorded. Tap after the action and leave uncertain nights blank."]
			: counts.partial + counts.missed >= 2
				? ["试着把保底做法改成一个随手就能做的动作。", "Try making the fallback a single easy step."]
				: counts.fallback > counts.ordinary
					? ["保底用得更多。可以把它当作寻常做法的第一步。", "The fallback was more frequent. Try it as the first step of the usual action."]
					: ["先保持现在的做法，下周再看变化。", "Keep the current routine and check again next week."];
	return { ...counts, known, done, tip, tipEn };
}
