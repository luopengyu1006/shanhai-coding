# 山海烛龙 · shanhai-coding

**完全本地、零云端依赖的桌面级 AI 编码 Agent。**

山海烛龙（项目代号 `zh`）是一个运行在本机的 AI 编码助手：Electron 桌面端 + CLI + 守护进程三形态共用同一套内核。数据全部留在本机（SQLite 本地库 + ONNX 本地向量），不依赖任何云端托管服务即可完整运行。

![tech](https://img.shields.io/badge/TypeScript-7-blue) ![tech](https://img.shields.io/badge/Electron-33-green) ![tech](https://img.shields.io/badge/pnpm-11-purple) ![license](https://img.shields.io/badge/license-MIT-lightgrey)

## 特性

- **Agent 编排内核** —— 流式工具调用、子代理调度、阶段检测（implement / verify 复合态）、人工介入桥（AskUserDialog）、循环守卫与预算治理
- **多通道混合检索** —— ripgrep 精确通道 + tree-sitter 符号索引 + sqlite-vec 本地语义向量（ONNX embedding），RRF 融合召回
- **工具治理** —— 文件读写、git、shell、终端（node-pty）、记忆、技能、快照回退等内置工具，统一注册表 + 权限规则 + 审计
- **权限守卫（guard）** —— 敏感信息脱敏、影子 git 快照、turn 级检查点与回滚、.shanhai 运行时产物隔离
- **记忆系统** —— 双速记忆（稳定 Pack 进 prefix cache + 易变 Slice 随轮召回）、暴露-归因-固化闭环、记忆治理与回滚锁
- **快照回退** —— turn checkpoint、shadow git、操作审计轨迹（trace browser）
- **Provider 抽象** —— OpenAI 兼容网关 + Anthropic 直连 + 本地 mock，断线重试与熔断
- **插件系统** —— MCP stdio / HTTP 接入、技能（skill）加载与热加载、斜杠命令、插件运行时
- **远程控制** —— 飞书桥接，手机端远程驱动桌面 Agent（可选组件）
- **浏览器智能体** —— 基于 CDP 的浏览器自动化预览与接管
- **声明式 UI 协议** —— viewspec 驱动的面板注册与预览
- **东方深色设计系统** —— 玄夜底、朱砂瞳、铜金缘的完整 token 体系（[DESIGN_SPEC.md](DESIGN_SPEC.md)）

## 架构

pnpm monorepo，约 15 个 workspace 包，依赖边界由 `pnpm check:boundaries` 强制：

| 包 | 职责 |
|---|---|
| `packages/kernel` | Agent 编排内核：orchestrator、阶段检测、子代理、prompt 构建、记忆、任务调度 |
| `packages/storage` | better-sqlite3 持久层：21 个迁移、事件/会话/记忆/审计仓库 |
| `packages/contracts` | 跨包共享类型契约 |
| `packages/providers` | LLM provider 抽象：OpenAI 兼容、Anthropic、embedding 下载器 |
| `packages/retrieval` | 多通道检索：ripgrep、符号索引、语义索引、向量余弦 |
| `packages/tools-builtin` | 内置工具集：fs / git / shell / terminal / memory / skill / checkpoint |
| `packages/guard` | 权限守卫：secret 脱敏、影子 git、快照、审计 |
| `packages/plugins` | 插件宿主：MCP 桥、技能加载、斜杠命令 |
| `packages/remote` | 远程控制：飞书 SDK、意图路由、权限代理 |
| `packages/browser-agent` | 浏览器智能体：CDP 客户端、页面感知、爬虫 |
| `packages/desktop` | Electron 主进程：打包配置（Win/macOS/Linux）、窗口安全 |
| `packages/cli` | `shanhai` CLI 入口（bin） |
| `packages/telemetry` | 本地日志与 trace（无外发断言） |
| `packages/config` | 配置装载 |
| `apps/renderer` | React 18 + Vite 桌面 UI |
| `eval` | Agent 能力评测工作区（独立 workspace，不入运行时依赖图） |

## 快速开始

环境要求：

- Node.js ≥ 22
- pnpm 11（`npm i -g pnpm@11.17.0`）
- Windows 上需 VS 2022 + MSVC（better-sqlite3 / node-pty 原生构建）

```bash
git clone <repo-url> shanhai-coding
cd shanhai-coding
pnpm install
```

**桌面端（开发模式）**

```bash
pnpm dev          # 启动 Electron 桌面端
```

Windows 也可用一键脚本（自动处理 pnpm install、原生模块 ABI 切换、API key 检查）：

```powershell
.\start.ps1
```

**API key**（三选一，不设置则回退 mock provider）：

```bash
$env:OPENAI_API_KEY='sk-...'                       # 环境变量优先
pnpm exec shanhai config init                      # 交互式向导
pnpm exec shanhai config set provider.apiKey "sk-..."
```

**CLI**

```bash
pnpm --filter @shanhai/cli build
node packages/cli/dist/main.js --help
```

## 开发

```bash
pnpm verify     # 一键门禁：lint + 边界检查 + CI guard + typecheck + test
pnpm lint       # Biome 2
pnpm test       # Vitest 5
pnpm typecheck  # TypeScript 7
```

CI 在 Ubuntu / Windows / macOS 三平台矩阵运行 `pnpm verify`（见 [.github/workflows/ci.yml](.github/workflows/ci.yml)）。

## 文档

- [DESIGN_SPEC.md](DESIGN_SPEC.md) —— 界面设计系统（色彩 token、字体、节奏、组件规范），可整体迁移复用
- [docs/adr/](docs/adr/) —— 95 篇架构决策记录（ADR），记录每个关键决策的背景、备选项与后果
- [docs/BROWSER_AGENT.md](docs/BROWSER_AGENT.md) —— 浏览器智能体设计

## 隐私

- 全部数据落本地 SQLite（`~/.shanhai/`），无账号、无遥测外发（`packages/telemetry` 带无外发断言测试）
- 敏感信息（API key、私钥）在进入记忆/日志前自动脱敏
- 桌面端 dev 模式的 userData 重定向到 `.shanhai-dev/`，不污染系统目录

## 许可证

[MIT](LICENSE)
