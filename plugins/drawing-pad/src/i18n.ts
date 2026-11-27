const chinese: Readonly<Record<string, string>> = {
  "This LearnHarness build does not expose the session view context required by Drawing Pad.": "此版本的 Praxis 无法提供画板所需的会话视图。",
  "Drawing pad": "画板",
  "Draw (unsent)": "画图（未提交）",
  "Draw": "画图",
  "Undo drawing": "撤销绘画",
  "Toggle pen/eraser": "切换画笔与橡皮擦",
  "Hand": "平移",
  "Dark mode ink color": "深色模式笔迹颜色",
  "Light mode ink color": "浅色模式笔迹颜色",
  "Six-digit hex color. Recolors all unsent ink when this app theme mode is active.": "请输入六位十六进制色值。启用此主题模式时，未提交的笔迹会统一换色。",
  "Image scale": "导出图像比例",
  "Export percentage (default 50%). Applied before the fixed 2000 × 2000 pixel cap. Does not change the drawing surface.": "导出比例默认为 50%，先缩放，再应用 2000 × 2000 像素的上限。画布尺寸保持原样。",
  "Drawing Pad resync failed; retaining existing work.": "画板同步失败，已保留当前草稿。",
  "The captured drawing sheet was reset. Review the current input and submit again.": "画布截图已重置。请检查当前内容后重新提交。",
  "Problem": "练习题",
  "Probe": "摸底",
  "Recall": "回忆",
  "Prediction": "预测",
  "Check": "理解检查",
  "Explain": "解释",
  "Question": "问题",
  "I don't know": "我不知道",
  "Other…": "其他…",
  "Drawing sheet": "画布",
  "Frozen question reference": "题目参考快照",
  "Draw with a mouse or pen; pan with Hand or a right mouse drag": "用鼠标或笔绘画；使用平移工具或拖动右键移动画布",
  "Could not create the drawing canvas.": "无法创建画布。",
  "Pen": "画笔",
  "Eraser": "橡皮擦",
  "Undo": "撤销",
  "Clear": "清空",
  "Preparing drawing sheet…": "正在准备画布…",
  "Drawing tools. {tool} selected.": "绘图工具。已选择{tool}。",
  "Could not prepare the drawing background. {detail} Close and reopen Draw to try again.": "无法准备画布背景。{detail} 请关闭画板后重新打开。",
  "Could not confirm the current practice problem. Your drawing has been kept.": "无法确认当前练习题，已保留画图草稿。",
};

export function pluginText(english: string, values?: Record<string, string | number>): string {
  const isChinese = globalThis.document?.documentElement.lang?.startsWith("zh");
  const copy = isChinese && Object.hasOwn(chinese, english) ? chinese[english]! : english;
  return values ? copy.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key])) : copy;
}
