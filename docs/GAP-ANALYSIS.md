# GAP-ANALYSIS · 对标成熟 vibecoding harness 的差距分析

> **文档定位**：面向人类决策者的**差距评估报告**，不是任务卡。
> §19 仍是唯一执行清单；本文只回答「距离成熟 vibecoding 软件还差什么、差多少、先做哪个」。
>
> **证据基线**：SPEC **v1.89** / PROGRESS **§93**（2026-10-17）· git HEAD `8cc7c8b` · 179 commits
> **SPEC / PROGRESS 状态**：两者因体积过大已从工作区移除（有意为之），本文所有引用均取自 git 历史副本（`git show HEAD:SPEC.md` / `git show HEAD:docs/PROGRESS.md`）。
>
> **证据强度声明**：⚠️ 本次分析撰写时，仓库的 `grep` 与 `codeintel_symbols` 工具返回 0 命中（对已知包含目标字符串的文件亦然），`glob` 漏检 git 已跟踪文件。因此本文结论基于**文档 + 定向 read_file + git 实测**，**不是全仓符号级扫描**。工具修复后建议复核 P2-1（巨型文件）一节的结论。

---

## 0. 一句话结论

**内核工程质量已经到位，产品化与「能真正闭环地干活」还差得远。**

架构纪律、测试密度、ADR 治理水平**高于多数同类开源 agent 项目**；但对照成熟的 vibecoding harness，缺的不是架构，而是**闭环能力**与**交付面**。

关键坐标：**SPEC §19 共 193 项任务卡，勾选 147、未勾选 46**。这 46 项未完成项，高度集中在「让 Agent 能真正完成真实前端 / 全栈任务」与「能被普通用户安装使用」两处——即决定产品是否成立的部分，而非锦上添花。

---

## 1. 已经成熟、不要重做的部分

以下能力已达到甚至超过同类开源项目水平，构成当前护城河。追新功能时**不应拆解**这些：

| 能力域 | 现状 | 证据 |
|---|---|---|
| 分层 monorepo | 十余个包 + 独立 `eval` workspace；依赖边界由 `check:boundaries` 棘轮守门 | `scripts/check-boundaries.ts`；ADR-0015 |
| 测试密度 | 207 文件 / **3007 passed** / 20 skipped / 2 todo | PROGRESS §93.3 |
| CI | 三平台矩阵（ubuntu / windows / macos）+ `pnpm verify` 五段串行 | `.github/workflows/ci.yml` |
| 权限体系 | execution-plan 判定 + 敏感操作人工闸门 + 决策缓存 | ADR-0067 / ADR-0070；`packages/guard` |
| 上下文管理 | 三级压缩 + artifact 外置 + token 预算分配 | `kernel/src/context/context-compactor.ts` |
| 可观测性 | Trace 浏览器（火焰图 / span 下钻）+ 仪表盘 v2 | ADR-0051 / ADR-0048；PROGRESS §65 / §68 |
| 扩展接入 | MCP stdio / HTTP(SSE) + prompts→slash + 资源读取 | ADR-0028~0030、0071、0072 |
| Skills | 加载器 + 分类器自动激活 + `create_skill` 工具 | ADR-0052 / ADR-0055 / ADR-0068 |
| 记忆 | working / longterm / project 三层 + 密钥扫描 + 冲突消解 | `kernel/src/memory/`；ADR-0019 |
| 检索 | ripgrep 词法通道 + ONNX/API 语义双通道 + 符号索引 | ADR-0018 / ADR-0022 / ADR-0023 |
| 恢复 | shadow git（不污染用户 .git）+ turn checkpoint + 一键还原 | ADR-0020 / ADR-0042 |

> 尤应肯定：**shadow git 不触碰用户仓库历史**这一设计，避开了同类产品最常见的信任崩塌点。

---

## 2. 差距清单（按对「vibecoding」的杀伤力排序）

### P0-1 · 视觉反馈闭环完全缺失 —— 最致命

**未勾选卡**：M4-12 / M4-13 / M4-14 / M4-15 / M4-16（SPEC §19，五张连续卡全空）

缺失能力：

- 无 Playwright 集成 / `BrowserService`（页面池、生命周期）
- 无 `browser_*` 九个工具
- 无 `http_request` / `web_fetch` / `web_search`
- 无「截图 → image part → vision 路由 → 模型自判 → 迭代收敛」
- 无浏览器预览面板（`<webview>` + 工具栏 + Console/Network）
- 无视觉 `oscillation` LoopGuard（连续 3 次截图无变化即拦截）

**为什么是 P0**：成熟的 vibecoding harness **必须能看见自己的产出**。前端任务缺此环，Agent 只能盲写 CSS 与布局，无法判断对错、无法收敛。这不是「功能丰富度」问题，而是 vibecoding 的**定义性能力**——当前状态在前端场景下退化为盲写。

**附带损失**：M4-18 图片输入未做，意味着用户连「把设计稿丢给 Agent」这条最自然的路径都走不通。

---

### P0-2 · 无执行沙箱 / 隔离层

全仓检索未见 seatbelt / bubblewrap / container / VM 级隔离机制。

现有 `Guard` 是**策略层**（是否允许执行），不是**遏制层**（失败时破坏力上限）。`run_command` 获得的仍是宿主权限。

**为什么是 P0**：成熟 harness 的底线是「最坏情况可控」。当前策略层再严密，一旦命令进入破坏性分支，系统没有兜底隔离。这既是安全问题，也是「敢不敢让 Agent 自动跑」的信任前提。

---

### P0-3 · 无子 Agent / 任务委派

未发现 multi-agent fan-out 机制。

**为什么是 P0**：无法「派 N 个 agent 并行改 N 个模块再汇总」。这是成熟 harness 的主要能力轴之一，也是**大型重构任务能否完成**的分水岭。单 agent 串行改 10 个模块，受上下文与注意力衰减限制，成功率会快速崩塌。

---

### P0-4 · Hook 机制未完成，生态上限被锁死

**未勾选卡**：M4-07（`HookRegistry` + 全部 21 个 HookPoint + 内置 hook 迁移 + 超时保护）、M4-08（插件管理 UI）

**为什么是 P0**：扩展点目前只到「工具 / Skill」两层，**到不了生命周期拦截**。没有 hook，外部就无法注入：审计日志、策略管控、计费、CI 联动、审批链。这直接封死了生态与商业化路径——这也是 M4-08 插件 UI 未做的根因。

---

### P1-1 · 产品交付面基本为 0

**未勾选卡**：M6-05 首启引导 / M6-06 关于页+更新检查 / M6-07 DB 自动备份 / M6-08 i18n / M6-09 主题与快捷键 / M6-10 空态与错误态 / M6-11 `INSTALL.md` / M6-12 `USER_GUIDE.md` / M6-13 `PLUGIN_GUIDE.md` + 示例插件 / M6-14 无障碍 / M6-15 性能验收 / M6-16 三平台手工验收

连同 §19 中未勾选的**验收类条目**：

- 「全新用户 5 分钟内跑通首个任务」（M6-05）
- 「安装包 ≤ 250MB / 冷启动 ≤ 2.5s / 单会话内存 ≤ 512MB」（M6-15）
- 「Windows 安装包双击安装 → 首启引导 → 配真实 Provider → 跑通真实编码任务」
- 「macOS dmg 与 Linux AppImage 同样可用」
- 「卸载后 `<userData>` 可被完全清理」

**判断**：当前形态是**开发者自用工具**，不是可分发的软件。三份用户文档全缺，意味着所有设计意图只存在于开发者脑中。

---

### P1-2 · 打包与原生模块是持续出血点

- **M6-03 未做**：ripgrep 与 WASM grammar 资源打包、首次启动能力探测、缺失时降级提示。当前无 rg 时无下载指引。
- **M6-04 未做**：本地 embedding 模型按需下载器（分文件断点续传 + sha256 校验 + 进度推送 + 内网镜像覆盖 + 完整降级链）。
- **ABI 反复成为阻塞**：`better-sqlite3` NODE_MODULE_VERSION **130 / 127 错配**曾直接导致 `pnpm verify` typecheck 阶段整体失败（ADR-0074、§93.2.a），桌面端首启依赖 `rebuild-electron.cjs` 手工还原 ABI。

**判断**：成熟产品发布预编译二进制，**不让用户碰原生模块**。当前这条链每次 Electron / Node 升级都会复发，属结构性债而非一次性 bug。

---

### P1-3 · 真实世界 E2E 是 mock-only —— 质量从未被真实测量

- PROGRESS **§32 原文自述**：「I 线 E2E 是 mock-only，38 个待完成卡点」
- **M4-20 未做**：Playwright E2E 五条关键路径（新建会话跑任务 / 审批 / 回滚 / 切换 Profile / 查看仪表盘）
- 现有 `eval/` 以 fixture + MockProvider 为主（`memory-fixtures.ts` / `recovery-fixtures.ts`），基线对比机制健全（回退 > 5% 阻断），但**测的是「接线是否正确」，不是「写出来的代码好不好」**

**判断**：这是本文**最被低估**的一条。没有「真实模型 + 真实仓库任务」的端到端分数（类 SWE-bench 口径），一切关于 agent 编码质量的结论都停留在推断。当前无法回答「这个 Agent 写出来的代码到底能不能用」。

---

### P1-4 · 模型面窄，且主动放弃了本地模型路径

- 仅 **OpenAI-compatible + Anthropic + mock** 三类 provider
- PROGRESS **§34.3** 明确决定：**不做 GeminiProvider / OllamaProvider**

**代价**：没有离线路径 ⇒ 没有「本地模型 + 本地检索」的隐私闭环。而这正是敏感代码场景下 vibecoding 的强需求，也是与成熟 harness 的显著差异点（其本地模型支持通常是一等公民）。

---

### P2-1 · 治理债：文档膨胀与门禁纪律反复破防

**现象**（均有文档自述佐证，非推测）：

| 现象 | 证据 |
|---|---|
| 文档体量失控 | SPEC **5014 行 / 946KB**；PROGRESS **1.25MB**；ADR **85 份** |
| 纪律反复破防 | QQ-0003 **第 7 次**命中、QQ-0010 **第 8 次**命中（§93 自述） |
| **阈值被调宽以让门禁通过** | `noExcessiveCognitiveComplexity` **15 → 100**；`noNonNullAssertion` warn → off（§93.2.c） |
| 巨型文件 | `kernel/src/orchestrator/orchestrator.ts` **3355 行 / 141KB**；`main.tsx` 66KB；`AppPropsBootstrap.tsx` 62KB |

**判断**：**改尺子代替改代码**。141KB 的 orchestrator 意味着后续任何 Agent（含本项目自身）修改 agent 核心时的冲突率与回归风险都极高——这是 vibecoding 项目在给自己制造障碍。ADR-0025 立下的「不加 ignore 抑制、改源码」纪律，在 §93 已被事实上破例，应尽快补回。

---

### P2-2 · 工具调用参数解析脆弱

ADR-0085 专门实施「参数流式解析三层防御 + 跨轮 transcript 续接」。

**判断**：该 ADR 的存在本身即证明厂商流式 delta 中的 tool-call 参数拼接是反复踩坑区。对 DeepSeek 这类工具调用格式漂移较大的模型，该层防御的强度**直接决定任务成功率**。建议将其提升为一等公民能力并建立真实模型下的鲁棒性指标，而非仅靠 fixture 单测。

---

### P2-3 · Git 集成停在「安全网」，未到「协作流」

shadow git + turn checkpoint + 还原做得扎实（见 §1）。但停留在**事后恢复**层面，缺少分支 / 提交 / PR 的协作语义。

**判断**：真实工程中 Agent 的产出必须可 review、可回滚、可进 PR。当前能做到「不弄坏」，做不到「好协作」。

---

## 3. 建议的优先级路线

| 阶段 | 目标 | 具体动作 |
|---|---|---|
| **立即** | 止血 | ① 固化本报告为基线；② 修复 `grep` / `codeintel_symbols` / `glob` 三个工具；③ 拆分 `orchestrator.ts`；④ 将 complexity 阈值改回并以重构兑现（ADR 化留痕） |
| **第一梯队** | 补 vibecoding 闭环 | M4-12 → M4-16 全链路（浏览器 + 截图 + vision + oscillation）；执行沙箱层；M4-07 `HookRegistry` |
| **第二梯队** | 变得可交付 | M6-05 首启引导；M6-03 资源打包；M6-11~13 用户文档；M6-15 性能验收；M6-04 模型下载器 |
| **第三梯队** | 变得可信 | 真实模型 + 真实仓库的 E2E 任务集，接入 baseline 回退门禁；子 Agent 委派 |
| **持续** | 生态 | M4-08 插件管理 UI + 示例插件 / Skill；本地模型路径 |

---

## 4. 建议更换度量口径

**建议停止以「SPEC 勾选率」作为主进度指标。**

当前 147/193 的完成度中，很大比例是内核工程 excellence；而决定产品是否成立的能力，恰好集中在未勾选的 46 项里。继续按勾选率推进，会系统性地把资源投向「让文档更好看」而非「让软件真的能用」。

建议改用两个产品级指标：

| 指标 | 定义 | 现状 |
|---|---|---|
| **① 前端任务自动收敛率** | 前端任务在无人工干预下，Agent 自行截图判断并收敛到可用状态的比例 | 未测量（缺 P0-1 闭环） |
| **② 首次成功跑通率** | 全新用户从安装到跑通首个真实任务的成功率与耗时 | 未测量（M6-05 未做） |

这两个指标当前大概率不好看，**且完全没有测量**。先建测量、再谈完成度。

---

## 5. 附录 · 待复核项

因工具失效，以下结论的置信度较低，建议工具修复后复核：

1. **P2-1 巨型文件规模** — LOC 统计命令因权限超时未取到，行数字节数取自 `read_file` 元数据（可信），但「超大文件数量」可能不完整。
2. **P0-3 无子 Agent** — 基于文件名与文档检索推断，未做符号级确认。
3. **P0-2 无沙箱** — 同上，基于关键词检索与文档检索。
4. **包依赖图的完整拓扑** — 未做符号级依赖分析，§1 所列包清单在读取时被截断。

---

## 6. 相关文档

- `SPEC.md` — 唯一执行清单（v1.89，已从工作区移除，见 git 历史）
- `docs/PROGRESS.md` — 执行流水（1.25MB，已从工作区移除，见 git 历史）
- `docs/QUESTIONS.md` — 待人类裁决事项
- `docs/adr/` — 85 份架构决策记录
- `docs/PLAN-multi-session-parallel.md` — 多会话并行方案
- `docs/E2E-multi-session.md` — 多会话 E2E