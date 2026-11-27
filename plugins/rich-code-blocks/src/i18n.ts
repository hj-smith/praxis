const chinese: Readonly<Record<string, string>> = {
  "Rich code blocks settings resync failed; retaining the last accepted settings.": "富代码块设置同步失败，继续使用最近保存的设置。",
  "Use one SMILES molecule per block, without prose or reaction notation.": "每个代码块输入一个 SMILES 分子，将说明文字和反应写在代码块外。",
  "ABC requires X:, M:, L: and K: headers.": "ABC 乐谱须包含 X:、M:、L: 和 K: 标头。",
  "Use one ABC tune per block.": "每个代码块输入一首 ABC 曲谱。",
  "ABC did not produce a score.": "ABC 内容无法生成乐谱。",
  "Unsupported code-block language.": "不支持这个代码块语言。",
  "Chemical structures": "化学结构",
  "Musical notation": "乐谱",
  "Technical diagrams": "技术图",
  "TeX rendering failed.": "TeX 渲染失败。",
  "TeX compilation failed: {value1}{context}": "TeX 编译失败：{value1}{context}",
};

export function pluginText(english: string, values?: Record<string, string | number>): string {
  const isChinese = globalThis.document?.documentElement.lang?.startsWith("zh");
  const copy = isChinese && Object.hasOwn(chinese, english) ? chinese[english]! : english;
  return values ? copy.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key])) : copy;
}
