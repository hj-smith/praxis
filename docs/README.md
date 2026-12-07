# Praxis 文档目录

## 用户文档（中文）

面向所有使用 Praxis 电脑端、网页版与手机端的学习者：

- [快速开始](quickstart.md) — 下载安装 Windows 完整版、首次启动四步开课、界面入口总览与常用做法。
- [接入模型指南](models.md) — 自带 API 密钥、本机 Antigravity / Claude Code CLI、Magpie 等四大模型网关横向对比、AI 配图与一键安装本地语音识别。
- [手机连接电脑指南](mobile-connect.md) — 同一 Wi-Fi 直连、Tailscale 异地专线、Tailscale Funnel / Cloudflare Tunnel 公网域名三种配置方案及 6 位配对码安全机制。
- [学习方法与进度口径](learning-method.md) — 零泡沫五档掌握度与双层进度条、四类深水区摸底题型、1 层追问上限与资料学习页排课机制。
- [科学配图说明](science-visuals.md) — 四层科学配图分工、资料原图直出、确定性程序定量曲线与课堂配图按钮用法。

---

## 开发者与插件文档（English）

面向二次开发、架构研究、桌面打包与本地插件作者的原始技术参考：

- [Development](development.md) — local setup, configuration, debugging, and checks.
- [Architecture](architecture.md) — runtime flows, storage layout, and integration boundaries.
- [Desktop builds and releases](desktop-release.md) — Electron packaging, release gates, and auto-updates.
- [Device protocol (v0.1)](praxis-device-protocol-v0.1.md) — mobile-desktop pairing codes, device tokens, and route allowlist.
- [Plugin authoring](plugin-authoring.md) — authoring guide and capability map for trusted local plugins.
- [Plugin architecture](plugin-architecture.md) — host internals, isolation, and lifecycle.
- [Plugin API reference](plugin-api/README.md) — contracts for chat, graph, questions, problems, submissions, view context, and UI.
- [Plugin examples](plugin-examples.md) — runnable plugin templates and contracts.
- [Getting started (upstream reference)](getting-started.md) · [Keyboard shortcuts](keyboard.md) · [Claude Code CLI](claude-code.md) · [Custom providers](custom-providers.md) · [Context, caching, and costs](compaction-accounting.md) · [Themes](themes.md)
- [Prompt composition](../src/agent/prompts/README.md) · [Tool-content recovery](tool-content-recovery.md) · [Teaching methodology](teaching-methodology.md) · [Archive](archive/README.md)
