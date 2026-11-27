import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider } from "../lib/i18n/provider";
import { LanguageProvider } from "../components/language/language-context";
import { SayBlock } from "../components/language/say-block";
import { LanguagePicker } from "../components/language/language-picker";
import { QuestionDock } from "../components/question-dock";
import { DictationBar, useDictation, joinDictation } from "../components/dictation";
import { TooltipProvider } from "../components/ui/tooltip";
import { ScenePractice } from "../components/language/scene-practice";
import { sceneFixture, sceneFinishedFixture, sceneConclusionFixture, sceneCoachFixture } from "../components/language/scene-fixtures";
import type { LanguageContext } from "../src/core/index";

const params = new URLSearchParams(location.search);
const locale = params.get("locale") === "en" ? "en" : "zh-CN";
const mode = params.get("mode") ?? "audio";

function Fixture() {
	const [language, setLanguage] = useState<LanguageContext | undefined>({ target: "zh-CN", native: "en" });
	const [open, setOpen] = useState(true);
	const [text, setText] = useState("");
	const dictation = useDictation({ append: (words) => setText((value) => joinDictation(value, words)) });
	const sceneEvent = (name: string, detail?: string) => document.dispatchEvent(new CustomEvent(name, { detail }));
	return <main className="mx-auto min-h-screen max-w-3xl space-y-6 bg-background p-4 text-foreground sm:p-8">
		<LanguageProvider value={language}>
			{mode === "audio" && <>
				<h1 className="text-xl font-semibold">在餐馆 · At the restaurant</h1>
				<SayBlock source={"你好，请问几位？ | Nǐ hǎo, qǐngwèn jǐ wèi? | Hello, how many of you?\n两位，有靠窗的位置吗？ | Liǎng wèi, yǒu kào chuāng de wèizhi ma? | Two. Is there a table by the window?"} />
				<SayBlock mode="listen" source="不好意思，靠窗的位置已经坐满了。 | Bù hǎo yìsi, kào chuāng de wèizhi yǐjīng zuò mǎn le. | Sorry, all the window tables are taken." />
			</>}
			{mode === "spoken" && <QuestionDock toolName="probe" toolCallId="spoken-fixture" expanded onExpand={() => {}}
				input={{ question: "The waiter asks how many people are dining. Ask for a table for two, then ask whether there is one by the window.",
					answerType: "spoken", referenceAnswer: "Say there are two diners and ask for a window table.",
					expected: "两位，有靠窗的位置吗？", explanation: "Use 位 when counting diners." }}
				onSubmit={(answer) => document.dispatchEvent(new CustomEvent("fixture:answer", { detail: answer }))} />}
			{mode === "language" && <>
				<h1 className="text-xl font-semibold">LearnHarness</h1>
				<textarea className="lh-field min-h-32 w-full" placeholder="想用这门语言办成什么事？" />
				<LanguagePicker value={language} onChange={setLanguage} open={open} onOpenChange={setOpen} />
			</>}
			{mode === "dictation" && <>
				<textarea value={text} onChange={(event) => setText(event.target.value)} className="lh-field min-h-32 w-full" />
				<DictationBar dictation={dictation} />
			</>}
			{(mode === "scene" || mode === "recap") && <ScenePractice
				state={mode === "recap" ? sceneFinishedFixture : sceneFixture}
				chatId="scene-fixture" coachNotes={sceneCoachFixture}
				conclusion={mode === "recap" ? sceneConclusionFixture : undefined}
				onCoach={(question) => { sceneEvent("fixture:coach", question); }} onEnd={() => { sceneEvent("fixture:end"); }} />}
			{mode === "long-question" && <QuestionDock toolName="quiz" toolCallId="long-fixture" expanded onExpand={() => {}}
				input={{ question: "Listen carefully, then choose the reply that asks for a table and follows the waiter’s question.\n\n```say\n你好，请问几位？ | Nǐ hǎo, qǐngwèn jǐ wèi? | How many of you?\n```",
					answerType: "single", options: Array.from({ length: 18 }, (_, index) => ({
						label: `${index + 1}. ${index === 2 ? "两位，有靠窗的位置吗？" : "我们想先了解一下今天有什么菜，还想问问有没有比较安静的位置。"}`,
						value: String(index),
					})), correctAnswer: "2", explanation: "Use 位 when counting diners." }}
				onSubmit={(answer) => document.dispatchEvent(new CustomEvent("fixture:answer", { detail: answer }))} />}
		</LanguageProvider>
	</main>;
}

createRoot(document.getElementById("root")!).render(<I18nProvider initialLocale={locale}>
	<TooltipProvider><Fixture /></TooltipProvider>
</I18nProvider>);
