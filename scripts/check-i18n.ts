import { en } from "../lib/i18n/en.ts";
import { zhCN } from "../lib/i18n/zh-CN.ts";
const english = new Set(Object.keys(en)),
  chinese = new Set(Object.keys(zhCN));
const missingChinese = [...english].filter((key) => !chinese.has(key));
const missingEnglish = [...chinese].filter((key) => !english.has(key));
console.log(
  JSON.stringify(
    {
      english: english.size,
      chinese: chinese.size,
      missingChinese,
      missingEnglish,
    },
    null,
    2,
  ),
);
if (missingChinese.length || missingEnglish.length) process.exitCode = 1;
