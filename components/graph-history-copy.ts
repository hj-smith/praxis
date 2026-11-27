/** Timeline-local copy: this component does not add keys to the app-wide catalog. */
export function graphHistoryCopy(locale: string) {
	const zh = locale.startsWith("zh");
	return {
		title: zh ? "知识时间轴" : "Knowledge timeline",
		expand: zh ? "展开知识时间轴" : "Open knowledge timeline",
		close: zh ? "收起知识时间轴" : "Close knowledge timeline",
		transport: zh ? "时间轴播放控制" : "Timeline playback controls",
		reopen: zh ? "打开事件列表" : "Open event list",
		transportHelp: zh ? "方向键跳到相邻事件，Home / End 跳到时段边界；Esc 收起。" : "Arrow keys move to adjacent events; Home / End move to interval bounds. Esc closes.",
		present: zh ? "返回现在" : "Return to present",
		now: zh ? "现在" : "Present",
		play: zh ? "播放所选时段" : "Play selected interval",
		pause: zh ? "暂停播放" : "Pause playback",
		previous: zh ? "上一个记录事件" : "Previous recorded event",
		next: zh ? "下一个记录事件" : "Next recorded event",
		cursor: zh ? "浏览时间" : "Browse time",
		zoomIn: zh ? "缩小时间范围" : "Zoom in on time",
		zoomOut: zh ? "扩大时间范围" : "Zoom out on time",
		allTime: zh ? "全部时间" : "All time",
		from: zh ? "从" : "From",
		to: zh ? "到" : "To",
		apply: zh ? "应用时段" : "Apply interval",
		chooseInterval: zh ? "选择时间范围" : "Choose interval",
		localTime: zh ? "日期按此设备的本地时间显示。" : "Dates use this device’s local time.",
		invalidRange: zh ? "请选择记录范围内有效的起止时间，结束时间不能早于开始时间。" : "Choose valid dates within the recorded range, with the end on or after the start.",
		filters: zh ? "事件列表筛选（不筛选图谱）" : "Event list filters (do not filter the graph)",
		allKinds: zh ? "全部事件" : "All events",
		list: zh ? "事件列表，按时间从早到晚" : "Events, oldest first",
		empty: zh ? "此时段和筛选下没有记录事件。" : "No recorded events in this interval and filter.",
		noHistory: zh ? "暂无可用的历史事件。未知的历史不会被补造。" : "No historical events are available. Unknown history is never filled in.",
		invalidDates: zh ? "缺少有效的时间范围，暂时无法浏览。" : "A valid time range is unavailable.",
		extractionTime: zh ? "知识提炼时间是写入图谱的时间，不是讲课时间或学会的时间。" : "Extraction time records when knowledge entered the graph, not when it was taught or learned.",
		unknownHistory: zh ? "这里只展示保留的记录；未知的教学顺序和旧图谱状态不会被推断或补造。" : "Only retained records are shown. Unknown teaching order and past graph states are not inferred or invented.",
		intervalNote: zh ? "仅统计提炼记录中的去重 ID，不代表完整的旧图谱或掌握程度。" : "Unique IDs in extraction records, not a complete past graph or a measure of mastery.",
		keyboardTitle: zh ? "键盘操作" : "Keyboard controls",
		unattributedExtraction: zh ? "图谱提炼" : "Graph extraction",
		limitations: zh ? "记录说明" : "Record notes",
		keyboard: zh ? "时间滑块：方向键跳到相邻事件，Home / End 跳到时段边界；Esc 收起。" : "Time slider: arrow keys move to adjacent events; Home / End move to interval bounds. Esc closes.",
		showMore: zh ? "显示更多事件" : "Show more events",
		eventCount: (n: number) => zh ? `${n} 条事件` : `${n} ${n === 1 ? "event" : "events"}`,
		intervalSummary: (events: number, nodes: number, chains: number) => zh
			? `${events} 条事件 · 提炼记录：${nodes} 个节点、${chains} 条推理链`
			: `${events} ${events === 1 ? "event" : "events"} · Extraction records: ${nodes} ${nodes === 1 ? "node" : "nodes"}, ${chains} ${chains === 1 ? "chain" : "chains"}`,
		currentLinks: zh ? "当前关联：" : "Current links: ",
		recordedLinks: zh ? "本次记录涉及：" : "This record: ",
		related: (nodes: number, chains: number) => zh ? `${nodes} 个节点 · ${chains} 条推理链` : `${nodes} ${nodes === 1 ? "node" : "nodes"} · ${chains} ${chains === 1 ? "chain" : "chains"}`,
		kinds: {
			session: zh ? "会话" : "Sessions",
			extraction: zh ? "知识提炼" : "Extractions",
			source: zh ? "资料" : "Sources",
			review: zh ? "复习" : "Reviews",
		},
	};
}

const RECORDED_TEXT_ZH: Record<string, string> = {
	"Recorded session creation.": "记录的会话创建时间。",
	"Recorded source import; the source record retains its latest import time.": "记录的资料导入时间；资料记录仅保留最近一次导入的时间。",
	"History is incomplete: past deletions and chain simplification can remove records; only surviving evidence is shown.": "历史不完整：删除和推理链简化可能移除旧记录；这里只展示仍保留的证据。",
	"Graph positions are the current layout, not historical positions.": "图谱位置采用当前布局，不代表历史位置。",
	"Records without a valid recorded timestamp are omitted; no times are estimated or interpolated.": "缺少有效时间戳的记录不予展示；不会估算或插补时间。",
	"Session and import links reflect current surviving provenance, not the graph or knowledge present at session creation or import time.": "会话与导入链接反映当前保留的来源关系，不代表创建会话或导入时的图谱和知识状态。",
	"Source records retain the latest import timestamp; earlier imports may no longer be recoverable.": "资料记录仅保留最近一次导入的时间戳；更早的导入历史可能无法恢复。",
	"Extraction events show recorded merges, including re-encounters and chain assertions, not measured learning progress.": "提炼事件展示记录的合并，包括再次遇到的节点和推理链断言，并非学习进度测量。",
	"Some raw records have missing or ambiguous source provenance; those merges are kept separate and are not assigned to a guessed source.": "部分原始记录缺少来源或来源不明确；这些合并单独保留，不会猜测其来源。",
	"Some provenance keys have no remaining session or imported-source record; their source identity is not inferred.": "部分来源标识已没有对应的会话或导入资料记录；不会推断其身份。",
	"The raw record has no source provenance; its merge cannot be attributed to a source.": "此原始记录没有来源信息，无法将合并归于某个来源。",
	"The provenance key matches both a session and an imported source; its source type is ambiguous.": "此来源标识同时匹配会话和导入资料，来源类型不明确。",
	"The provenance key is retained, but its session or source record is unavailable.": "来源标识仍保留，但对应的会话或资料记录已不可用。",
	"The raw record has incomplete source provenance; its merge cannot be attributed to one source.": "此原始记录的来源信息不完整，无法将合并归于单一来源。",
};

/** Translate only the data layer's known fixed notes; preserve unknown factual text verbatim. */
export function graphHistoryRecordText(text: string, locale: string): string {
	if (!locale.startsWith("zh")) return text;
	if (RECORDED_TEXT_ZH[text]) return RECORDED_TEXT_ZH[text];
	const merge = /^(\d+) proposition record\(s\), (\d+) chain assertion\(s\) at the recorded merge time\.(?: (.*))?$/.exec(text);
	if (merge) return `在记录的合并时间写入 ${merge[1]} 条命题记录、${merge[2]} 条推理链断言。${merge[3] ? ` ${graphHistoryRecordText(merge[3], locale)}` : ""}`;
	const sources = /^The raw record names multiple sources \((.*)\); its merge cannot be attributed to one source\.$/.exec(text);
	if (sources) return `此原始记录包含多个来源（${sources[1]}），无法将合并归于单一来源。`;
	const review = /^(Teaching check|Graded probe|Practice review); recorded FSRS grade\(s\): (.+) \/ 4; (\d+) proposition target\(s\)\.$/.exec(text);
	if (review) {
		const labels: Record<string, string> = { "Teaching check": "教学检查", "Graded probe": "评分摸底", "Practice review": "练习复习" };
		return `${labels[review[1]!]}; 记录的 FSRS 评分：${review[2]} / 4；${review[3]} 个目标命题。`;
	}
	return text;
}
