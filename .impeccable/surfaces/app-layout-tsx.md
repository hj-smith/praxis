---
version: 1
slug: "app-layout-tsx"
primary_target: "app/layout.tsx"
related_targets: ["components/chat.tsx","components/sidebar.tsx"]
---

# Surface brief: LearnHarness app shell (all working screens)

Scope: the whole desktop/web app UI (sessions, teaching, practice, review, knowledge graph, settings, upcoming language surfaces). Mode: Operate. Audience: self-directed adult learners in 1–2 hour sessions, light and dark rooms, Chinese/English mixed text, later phones. Constraints: functions and interactions preserved; i18n en/zh-CN; whole-UI scaling; WCAG AA; keyboard-first. Build path: code-led.

## Direction contract
THESIS: The knowledge graph is terrain and every lesson is a course across it, control by control. Refuses the category default of a grey chat column with a neutral stepper.
OWN-WORLD: White (light) / deep night-forest (dark) reading ground; ISOM inks as functional colour — open-yellow, thicket-green, contour-brown, water-blue for graph terrain and states; course purple reserved for the active route, current step and primary action. Condensed sans for numerals/labels, readable text face + Noto Sans SC for prose.
STORY: The learner sees where they are on today's course, what the next control asks, and which old controls are due to be revisited.
FIRST VIEWPORT: Left sidebar (doors 讲课/练习/复习/语言, sessions); centre reading column with explanation then check card; right 400px panel: mini terrain map with numbered purple course above the control description table (已打卡/当前/未到). Primary action purple, bottom-right of the card.
FORM: orienteering map & control descriptions (catalog challenger, chosen over assigned candidate 7); seed:afd588300f8296e4
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
