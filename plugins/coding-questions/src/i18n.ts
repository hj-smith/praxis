const chinese: Readonly<Record<string, string>> = {
  "Saved test result is unavailable.": "无法读取已保存的测试结果。",
  "Coding answers must be strings.": "请以文本形式提交代码。",
  "Code answer": "代码答案",
  "Submitted code": "已提交的代码",
  "Plain text": "纯文本",
  "Loading highlighting…": "正在加载语法高亮…",
  "Syntax highlighting unavailable: {detail}": "语法高亮加载失败：{detail}",
  "Tests passed": "测试通过",
  "Tests failed": "测试失败",
  "Could not run tests": "无法运行测试",
  "Test output": "测试输出",
  "Stdout": "标准输出",
  "Stderr": "标准错误",
  "{label} output was truncated (beginning and end preserved).": "{label}输出过长，已保留开头与末尾内容。",
  "Model solution": "参考解答",
};

export function pluginText(english: string, values?: Record<string, string | number>): string {
  const isChinese = globalThis.document?.documentElement.lang?.startsWith("zh");
  const copy = isChinese && Object.hasOwn(chinese, english) ? chinese[english]! : english;
  return values ? copy.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key])) : copy;
}
