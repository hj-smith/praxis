/** Deterministic spoken rendering; keep quantities, years, options and currency. */
export function voiceRender(text: string, maxSentences = 5): string {
 const chinese = /[\p{Script=Han}]/u.test(text);
 let complex = false;
 const omit = () => { complex = true; return " "; };
 let plain = text.replace(/^\u3014[^\n]*session_id=[^\n]*\u3015\s*/gm, "")
  .replace(/\b(?:session_id|turn_id)=[\w-]+/g, "")
  .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, omit)
  .replace(/!\[[^\]]*\]\([^)]*\)|!\[[^\]]*\]\[[^\]]*\]/g, omit)
  .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)/g, omit)
  .replace(/\$([^$\n]+)\$/g, (match, body: string) => /\\[A-Za-z]+|[_^{}=]|[A-Za-z]\s*[+*/-]\s*[A-Za-z\d]/.test(body) ? omit() : match)
  .replace(/^.*\|.*$/gm, omit)
  .replace(/<svg[\s\S]*?<\/svg>/gi, omit).replace(/<[^>]*>/g, " ")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/https?:\/\/\S+|data:\S+/g, " ")
  .replace(/\\[a-zA-Z]+(?:\{[^}]*\})*/g, omit)
  .replace(/^\s*(?:[-*+>#]+|\d+[.)])\s/gm, marker => {
   const option = /\d+/.exec(marker);
   return option ? (chinese ? `\u9009\u9879${option[0]}\uff0c` : `option ${option[0]}, `) : "";
  })
  .replace(/[`*_#|\\{}]/g, " ").replace(/\s+/g, " ").trim();
 plain = plain.slice(0, 1200);
 const sentences = plain.split(/(?<=[\u3002\uff01\uff1f!?])\s*|(?<!\d)\.\s*|(?<=\d)\.(?!\d)\s*/).filter(Boolean);
 const limit = Math.max(1, Math.min(5, maxSentences));
 const spoken = sentences.slice(0, complex ? limit - 1 : limit).map(sentence => /[\u3002\uff01\uff1f.!?]$/.test(sentence) ? sentence : sentence + (chinese ? "\u3002" : "."));
 if (complex) spoken.push(chinese ? "\u8be6\u7ec6\u56fe\u8868\u3001\u516c\u5f0f\u6216\u4ee3\u7801\u53ef\u5728\u5b8c\u6574\u5185\u5bb9\u4e2d\u67e5\u770b\u3002" : "See the full text for diagrams, formulas or code.");
 return spoken.join(" ") || (chinese ? "\u5185\u5bb9\u5df2\u66f4\u65b0\uff0c\u8bf7\u67e5\u770b\u5b8c\u6574\u5185\u5bb9\u3002" : "The content has been updated. Please see the full text.");
}
