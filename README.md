# Praxis

**把“以为懂了”变成真会用——以知识图谱为主场、学习科学驱动的本地优先 AI 学习工作台。**

[▶ 宣传动画](https://hj-smith.github.io/praxis/) · [下载 Windows 完整版](https://github.com/hj-smith/praxis/releases/latest) · [iPhone 测试版](https://testflight.apple.com/join/zwtq2Pda) · [下载安卓版](https://github.com/hj-smith/praxis/releases/latest/download/Praxis-Android-0.9.2-arm64.apk) · [中文文档](docs/README.md) · [English Summary](#english-summary)

![Praxis 知识山脉](docs/assets/praxis/hero-knowledge-mountain.jpg)

---

## 为什么做 Praxis

通用聊天 AI 擅长答疑，却往往一口气输出一整篇讲义——读着顺畅、频频点头，关掉窗口过三天依然一片空白。传统刷卡软件擅长抗遗忘，却把理解与记忆拆成两截；双链笔记擅长归档，却只存不测。

人在阅读专业材料时，大脑会自动制造四重“以为懂了”的错觉：

1. **加工流畅性错觉**：术语眼熟、排版顺畅，把“认得”误判为“会用”。
2. **解释深度错觉**：记住了结论标题，一旦追问中间两步因果怎么衔接立刻卡壳。
3. **经验直觉替代证据**：靠老经验排除荒唐干扰项蒙对选择题，却漏掉了材料里的定量边界与反直觉机制。
4. **短时记忆回声**：刚听完课趁热答对，其实只是工作记忆回声，隔三天脱离提示就忘了。

Praxis 把**摸底定位、最小路径讲课、即时提取验证、科学配图、知识图谱沉淀、FSRS 间隔复习与多端衔接**拧成一套闭环工作台：把后勤复杂度留给系统，把全部专注力还给思考本身。

---

## 核心功能

### 1. 知识图谱学习主场

知识图谱不再是看完就关的静态标本柜，而是直接开课、速测、走路线与整理思路的主场课桌：

- **WebGL2 等高线地形与语义缩放**：山体海拔表达推理深度，拉远自动聚合为按资料归组的区域总览卡片，拉近浮现星点、联合推导链与零重叠标签；可一键开启「记忆薄弱底色」让遗忘洼地无所遁形。
- **亮暗即掌握，琥珀环即到期**：实心亮星随实时可提取度连续变化，临近遗忘外圈浮起琥珀环，卡壳处给出提示并标出薄弱前提。
- **常驻学习抽屉**：点中任意节点无需离页，直接发起「讲这个」「练这个」「30 秒原地速测」「问老师」「规划到这的路线」「易混双子星辨析」「工程批注与图钉」以及「在资料中定位原文」。
- **五种视角与人机共修**：大地图、路径树、资料结论、记忆体检、局部 2 跳随时切换，另支持 3D 立体浏览与知识时间轴；支持原地改写、拖放连前提、拆分合并与一键撤销，或用「AI 帮我理一理」生成虚线整理提案由你勾选采纳。

![知识图谱学习主场与常驻学习抽屉](docs/assets/praxis/desktop-knowledge-graph.jpg)

### 2. 资料学习页：系统吃透整份专业材料

把 PDF、HTML 技术报告、Markdown 笔记或整个文件夹导入资料库，自动提炼命题与推导链并生成每份资料的专属主页：

- **全书等比热力带 + 双层进度条**：按原文一级章节等比排开，各章掌握结构（稳了 / 刚懂 / 卡壳 / 讲过 / 没学）一秒尽收眼底；底层浅条记录已学覆盖，顶层实条只认真实答题掌握。
- **按章 / 结论攻防 / 存疑三标签**：既可按章节账本逐章推进，也可切到「结论攻防」由核心结论倒推缺口前提；读到对原文假设有疑问处随时记入「存疑」账本，边学边审。
- **整份深水区摸底 + 3–5 盲区微课**：新资料引导做 10–12 题自适应摸底，随后每节先热身 1–2 题到期复习，再聚焦拆解 3–5 个真盲区（手机 8–12 分钟一节）。

![资料学习页：全书热力带、双层进度条与按章盲区](docs/assets/praxis/desktop-material-study.jpg)

### 3. 先摸底、只讲盲区，一步一讲与随堂检查

- **独立摸底与最小依赖路径**：开课前先探测当前理解边界，跳过已掌握分支，生成可视化学习路线图与顶栏旅途条。
- **单步推进与防剧透检查**：每次只迈出一个推理步，末尾紧跟默认折叠的随堂检查题；答错最多追问 1 层反例，绝不玩无休止猜谜。
- **十余种真实题型与课中旁问**：支持单选、多选、带单位校验的数值题、填空、简答、匹配、排序、数学公式、编程代码判分、手绘画板、纸笔推导拍照粘贴以及外语口语题；听课途中选中任意句子即可拉起非阻塞旁问子线程，结合上下文与图注即时答疑。

### 4. 四层科学配图体系

按认知对象严格分流，拒绝纯文字硬讲，也拒绝让模型凭感觉画失真坐标：

| 层级 | 方式 | 适用对象与特点 |
| --- | --- | --- |
| **L0** | **资料原图直出** | 导入 HTML / PDF 资料自动按图号、图注与章节建目录，讲到对应小节零延迟亮出原图 |
| **L0.5** | **多源权威搜图** | 题卡一出现即后台预取，并行检索中英文维基、Europe PMC、arXiv 等源并看图打分，本地缓存直出不裂图 |
| **L1** | **程序确定性绘图** | 定量函数曲线、半对数标尺、SMILES 单行化学反应式与流程图全由程序精确求值绘制，零数学失真 |
| **L2** | **概念示意与图解** | 三维空间构象、实验装置与结构流程按需生成，帮大脑快速建立画面感 |

![课堂讲课与程序精确绘制的定量曲线](docs/assets/praxis/desktop-teaching-plot.jpg)

### 5. 零泡沫掌握度与 FSRS 间隔复习

- **只认真实答题证据**：刚导入未测的资料严格显示掌握 `0%`；听过课、手动点「我会了」或间接点亮只计入「已学覆盖」，掌握度记 `0`；答错或重学显式归零；刚考对记为「刚懂」，须经历跨 3 天无提示复测答对且保持率 ≥ 80% 才晋升「稳了」。
- **学伴「今天」页**：把每日 10 分钟快速复习、对话式间隔复习、把握度校准（揪出“有把握却答错”的高价值盲区）、当日小结与每周复盘收进一页。
- **全库回收站**：会话、文件夹、图谱节点、资料、闪卡、主题与生词全部支持自由新建、原地编辑与删除进回收站原样恢复。

![学伴今天页与 FSRS 快速复习](docs/assets/praxis/desktop-review-today.jpg)

### 6. 口语直听、双语阅读、音频漫步与内置插件

- **外语口语原声直听（两拍闭环）**：录音直接交由多模态模型直听原声，不先转文字“洗白”错音——第一拍输出原样逐字稿、自动高亮夹杂中文专业词一键存词、指出影响听懂的具体错音与地道改写；第二拍听 1× / 0.75× 范读原地跟读复盘。中文口述思路则支持纯 CPU 本地 SenseVoice 亚秒出字。
- **双语对照阅读与统一生词本**：外文 PDF 自动拼段按自然段双语对照，划词查译、朗读、存生词一步到位；生词与术语表直接汇入统一 FSRS 复习队列，按原句语境复测。
- **音频漫步与内置插件**：把学习路线或资料结论串讲成边走边听的音频课程；内置原生闪卡（FSRS-6）、编程练习、手绘画板与富代码块（化学结构、乐谱、技术图）四大插件，并支持本地社区插件扩展。

---

## 三端协同与手机连接电脑

![手机、电脑、网页三端协同](docs/assets/praxis/hero-multi-device.jpg)

| 客户端形态 | 说明与获取方式 |
| --- | --- |
| **Windows 完整版** | [前往 GitHub Releases 下载](https://github.com/hj-smith/praxis/releases/latest)。自带完整本地学习服务、模型引导、本地离线语音一键安装与自动更新，解压即用，数据与密钥完全留在自己电脑。 |
| **网页版** | 电脑与手机浏览器直接访问本地或自建服务，窄屏自动切换底部「今天 / 会话 / 图谱 / 更多」四栏导航。 |
| **iPhone 原生 App** | [TestFlight 公开测试链接](https://testflight.apple.com/join/zwtq2Pda)（已开放，装 TestFlight 后点链接加入）。12 大页面完整对齐，支持独立离线/自带密钥与一键融合个人电脑双模式。 |
| **安卓原生 App** | [直接下载 APK](https://github.com/hj-smith/praxis/releases/latest/download/Praxis-Android-0.9.2-arm64.apk)（55 MB，64 位安卓手机；第一次安装需允许“安装未知来源应用”）。与 iPhone 同款界面与双模体验，装好后打开 App 自动更新。 |

![手机端四屏界面：今天页、知识图谱、课堂科学配图与资料学习页](docs/assets/praxis/mobile-showcase.jpg)

### 手机安全连接电脑

在电脑端「设置 → 通用」开启「让手机连接这台电脑」，支持**同一 Wi-Fi 直连**、**Tailscale 异地专线**与**公网 HTTPS**。部署者可通过 `LH_REMOTE_PUBLIC_URL` 配置自己的公网地址。开启后可生成 5 分钟有效的一次性 6 位配对码与二维码，随时可在电脑端撤销设备令牌。详见 [手机连接电脑配置指南](docs/mobile-connect.md)。

![电脑端设置中的手机连接与 6 位配对码](docs/assets/praxis/desktop-settings-mobile-pair.jpg)

---

## 接入模型：你的密钥，你的数据

Praxis 不设平台订阅费或加价，支持三条路线自由混搭，所有配置与学习记录均以可读文件保存在本机：

- **自带 API 密钥 / 官方订阅**：直接接入 OpenAI、Anthropic、Google Gemini、DeepSeek 等官方密钥，或任意 OpenAI 兼容端点（硅基流动、火山方舟、阿里云百炼、本地 Ollama 等）。
- **本机外部执行器 CLI**：界面一键检测并启用本机已登录的 **Antigravity** 或 **Claude Code** CLI（启用 Antigravity 同时解锁外语口语原声直听）。
- **模型网关**：自动探测本机 **Magpie**（`127.0.0.1:3425/v1`）一键同步模型，也支持 OpenRouter、LiteLLM、new-api 等网关。
- **分槽与自动容灾**：讲课、练习、复习、提取、视觉可按用途分派不同模型；主模型遇限流或额度耗尽时自动无感切换至备用模型，课堂不断线。

详见 [接入模型指南](docs/models.md)。

---

## 学习科学依据

Praxis 的每项核心交互都对应一条经过认知科学研究验证的原理（完整口径见 [学习方法与进度口径](docs/learning-method.md)）：

| 学习科学原理 | 核心认知机制 | 在 Praxis 中的落点 |
| --- | --- | --- |
| **双状态与自明性理解** | 明确起点与目标边界，让结论在因果网络中不言自明 | 摸底—讲课双阶段交接、命题节点与联合推导链图谱 |
| **最小依赖树与单步推进** | 裁剪已懂分支、系统承担后勤，一次迈一步并即时检验 | 可视化依赖路线图、顶栏旅途条、每步折叠随堂检查题 |
| **提取练习与必要难度** | 无提示主动提取远胜被动重读，听懂不等于会用 | 十余种互动题型、先预测再揭晓、独立练习、零泡沫掌握度 |
| **间隔重复与记忆衰减** | 在将忘未忘的临界点拉回记忆，逐次拉长稳定度 | FSRS-6 记忆调度、刚懂短初稳与跨 3 天升稳、答错归零、课前热身 |
| **解释深度与专家逆转** | 破除脑补中间步骤，避免基础术语铺垫拖累专业读者 | 资料结论地图、核心结论倒推前提、专家复盘口吻与存疑账本 |
| **双重编码与空间邻近** | 图文同屏对齐分担工作记忆，同时守住科学保真度 | 四层科学配图体系（资料原图、多源搜图、程序定量曲线、概念图） |
| **苏格拉底摸底与高信心纠错** | 用最少题目精准探明断层，利用高信心错题深化记忆 | 四类深水区诊断题、10–12 题整份摸底、1 层反例追问上限、把握校准 |

---

## 系统架构

![Praxis 总体分层架构](docs/assets/praxis/architecture.svg)

Praxis 采用**本地优先、服务端统筹、多端共享协议**的分层设计：服务端持有智能体回合与流式事件回放（网页刷新、手机锁屏不断课），纯逻辑层保证多端掌握度与 FSRS-6 算式完全一致，所有学习资产以纯 JSON / JSONL 与本地图片目录存储在你自己的磁盘上。

---

## 文档目录

### 用户文档（中文）

- [快速开始](docs/quickstart.md) — 下载安装 Windows 完整版、首次设置、功能入口与日常用法
- [接入模型指南](docs/models.md) — 自带 API 密钥、Antigravity / Claude Code CLI、Magpie 等四大模型网关对比、AI 配图与离线语音识别
- [手机连接电脑指南](docs/mobile-connect.md) — 同一 Wi-Fi、Tailscale 异地专线与公网 HTTPS 的配置和配对方式
- [学习方法与进度口径](docs/learning-method.md) — 零泡沫掌握度规则、四类深水区摸底与长资料排课机制
- [科学配图说明](docs/science-visuals.md) — 四层配图分工、资料原图直出、程序定量曲线与课堂配图按钮

更多开发者与插件契约文档请见 [完整文档索引](docs/README.md)。

---

## 本地开发与构建

环境要求：Node.js 22+ 与 npm。

```bash
npm ci
npm run plugins:setup
npm run dev        # 启动本地开发服务 http://localhost:3000
npm run build      # 生产构建
npm test           # 运行自动化测试
```

如需构建 Windows 桌面安装包或开发本地插件，请参阅 [开发指南](docs/development.md)、[系统架构文档](docs/architecture.md)、[插件开发指南](docs/plugin-authoring.md) 与 [桌面构建与发布](docs/desktop-release.md)。安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

---

## 致谢与协议

Praxis 起源于 Amos Blomqvist 的开源项目 [LearnHarness](https://github.com/amosblomqvist/learnharness)，遵循 [AGPL-3.0](LICENSE) 开源协议发布。

「第二大脑」采用 BodyParts3D v4.0 的左右大脑半球、小脑与脑干表面。Praxis 选取外部结构，合并、减面、量化并压缩网格，在皮层表面建立测地坐标供命题分区和学习进度着色。BodyParts3D, © The Database Center for Life Science licensed under CC Attribution 4.0 International. [原始网格](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/download.html) · [署名与许可](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/lic.html)

---

## English Summary

**Praxis** is a local-first, learning-science-driven AI study workbench built around an interactive knowledge graph, structured material study pages, deterministic scientific visuals, zero-inflation mastery tracking, and FSRS-6 spaced repetition.

- **Active learning loop**: Probes your understanding boundary first, plans a minimal dependency path, teaches one reasoning step at a time with spoiler-free checks, and schedules spaced review automatically.
- **Knowledge graph & material study**: WebGL2 topographic knowledge map with semantic zoom and persistent node drawer; chapter heatmaps, claim-defense view, and doubt ledgers for long PDFs and technical reports.
- **Scientific visuals & voice**: Automatic source figures, multi-source scientific image lookup, deterministic formula plotting & chemical structures, local CPU speech-to-text (SenseVoice), and direct-audio spoken-language feedback.
- **Multi-device & bring your own keys**: Windows standalone desktop app ([Releases](https://github.com/hj-smith/praxis/releases/latest)), responsive web app, native iOS app ([TestFlight](https://testflight.apple.com/join/zwtq2Pda)), and Android app ([APK](https://github.com/hj-smith/praxis/releases/latest/download/Praxis-Android-0.9.2-arm64.apk)). Connect via API keys, local Antigravity / Claude Code CLIs, or OpenAI-compatible gateways such as Magpie — your keys and learning records stay local.
- **Interactive overview**: [Watch the showcase](https://hj-smith.github.io/praxis/) · **Docs**: [Documentation Index](docs/README.md) · **Origin & License**: Originated from Amos Blomqvist's [LearnHarness](https://github.com/amosblomqvist/learnharness), licensed under [AGPL-3.0](LICENSE).
