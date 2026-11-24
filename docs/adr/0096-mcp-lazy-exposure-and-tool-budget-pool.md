# ADR-0096 · MCP 工具渐进披露（描述先行）与工具预算分池

- 状态：草案（Proposed）
- 日期：2026-11-20
- 决策者：Kernel / Plugins Team
- 关联：ADR-0090（Browser Agent 主线）、ADR-0091（工具结果媒体链）、ADR-0093（strict schema 按工具降级）、ADR-0094（终端 PTY）、ADR-0095（浏览器会话隔离）、ADR-0085（工具准确性治理）、[PROGRESS §81]
- 标签：mcp / tool-registry / prompt-budget / progressive-disclosure

## 1. 背景

### 1.1 事故现象

2026-11-20 实测：`ask_user` 工具不在模型的工具列表中。系统提示要求「歧义即问，先 `ask_user`」，但模型只能退化为在正文里手写问题。

复现（`ToolRegistry.select()`，生产同参：`maxSchemaTokens: 6000`）：

| 工具面 | schema tokens | `ask_user` |
|---|---|---|
| 仅内置 | 4984 | 在 |
| 内置 + 11 个 MCP 浏览器工具 | 5948 | **被裁** |

第二次的 `dropped` 集合与该会话实际可见的工具清单**完全吻合**：缺失项为 `ask_user, finish_run, list_dir, file_info, apply_patch, todo_read, report_progress, scratchpad_write, codeintel_*, terminal_status/kill, memory_*, checkpoint_*, create_skill`。

### 1.2 根因

三条同构事实叠加：

1. **MCP 工具无条件常驻**。`packages/plugins/src/browser-host-launch.ts` 自动把 Browser Host 写进 `mcp.json` 且 `enabled` 默认 `true`；`packages/desktop/src/main/main.ts` 启动即 `connectAll` + `attachToRegistry`；`packages/plugins/src/mcp-bridge.ts` 的 `attachToRegistry` 对每个连接的工具**无条件全量注册**。不存在任何 intent / 阶段 / 按需路由。
2. **预算额度按「只有内置工具」标定**。`packages/kernel/src/runtime/bootstrap-runtime.ts` 的 `maxSchemaTokens: 6000` 是纯内置时代的额度；MCP 工具是后加的挤占者，且其 manifest 携带 server 端**完整 `inputSchema`**（`mcp-bridge.ts` 的 `toManifest`），单件成本远高于内置工具。
3. **淘汰排序系统性偏袒「无 intent 映射」的工具**。`tool-registry.ts` 的 `scoreIntent` 只奖励命中 `INTENT_TOOL_MAP`（+10）、命中 stage（+5）、命中 intent tag（+3）。生产路径 `bootstrap-runtime.ts` 调 `select()` 时**不传 `intent`**（该参数仅测试使用），因此所有工具只有 stage 分；MCP 工具 `stages` 覆盖全部阶段，与 `ask_user` 同为 +5。同分时稳定排序保持注册序 —— 内置先注册、MCP 后注册，于是**内置的通用工具先被淘汰，MCP 后被淘汰**，而恰好命中 `PROTECTED_MCP_TOOL_PATTERN` 的那 11 件活了下来。

仓库已有两次同型事故的修复记录（2026-11-18 附件链、2026-11-19 终端链），均以「新增 `PROTECTED_*_TOOL_PATTERN` 保护位」收尾；**唯独漏掉了人机交互链**。

### 1.3 目标

1. MCP server 须经用户配置且启用方可生效；自动注入的 server 不再自动启用。
2. 已启用 server 默认只暴露**描述信息**，不把完整 schema 塞进 `tools[]`。
3. 内置工具预算与 MCP 工具预算**分池**，MCP 工具数量再多也不得挤占内置工具（含 `ask_user`）。
4. 保留「模型按需渐进获取」的能力，而非「全量下发后靠预算裁剪」。

## 2. 备选项

| 方案 | 评估 |
|---|---|
| A. 仅加保护位（`ask_user` / `finish_run` 进 `PROTECTED_*`） | 止血最简、一行 regex；但事故类（新增一批常驻工具 → 挤占内置）未根治，MCP 工具面仍随 server 数量线性膨胀 |
| B. 抬高 `maxSchemaTokens` 到能容纳全量 | 治标；额度需随 server 数量漂移，且 MCP 完整 schema 本身浪费——模型在不需要浏览器时仍要读 17 份 schema |
| C. 阶段化（browser 任务才注入 MCP 工具） | 对浏览器有效，但需为每个 server 写触发规则，且阶段检测是 heuristic，漏判即不可用 |
| D. **渐进披露 + 预算分池**（描述先行 → 按需激活整组 schema → 内置/MCP 分池） | 与仓库既有 `skill` 工具的 list/load 范式同构；server 无关（任意 MCP server 通用）；预算不再被跨类别挤占 |

选 **D**，并以 **A** 作为 Phase 0 先行止血。

## 3. 决策

### 3.1 Phase 0 · 止血（独立可发布）✅ 已落地（2026-11-20）

实施记录：
- `packages/kernel/src/tools/tool-registry.ts`：新增 `PROTECTED_HUMAN_INPUT_TOOL_PATTERN`，接入预算裁剪 filter 链。
- `packages/kernel/src/tools/tool-registry.test.ts`：新增 3 个用例（filler 被裁仍保留 / MCP 挤占回归 / 名单精确匹配不误伤）。
- 实测（内置 + 11 个 MCP 浏览器工具，`maxSchemaTokens: 6000`）：修复前 `ask_user` 被裁；修复后 `ask_user` 在 explore / implement / verify 三阶段均在列，`artifact_read` 未受影响。
- 备注：`finish_run` 的 manifest `stages` 为 `['verify','review','cleanup']`，故在 explore / implement 阶段本就不应出现（非缺陷），在 verify 阶段已验证保留。

### 3.1.1 配套修复 · dev 链路缺失 packages 编译（2026-11-23）

Phase 0 首次实施后**重启服务仍不生效**。根因不在工具面逻辑，而在构建链：

- Electron 主进程走 `import('./dist/index.js')`（`packages/desktop/electron-main.cjs` 头注释），跑的是**编译产物**；renderer 走 vite dev server，改源码即生效。
- 但 `packages/desktop/scripts/dev.mjs` 原本**只拉 vite + electron，没有任何编译步骤** —— packages 的 `dist/` 停留在上次手动 build 的快照。
- 结果：改 packages 源码（`tool-registry.ts`）后，`npm run dev` 起来跑的仍是旧 `dist`。现象极具迷惑性：**单测全绿、直连 dist 验证也通过，唯独 dev 链路看不见改动**。

修复（`packages/desktop/scripts/dev.mjs`，新增 §0.55 `buildPackages()`）：
- dev 启动前执行 `tsc -b` 增量编译 `packages/desktop`（其 `references` 覆盖 contracts / kernel / plugins / tools-builtin / cli 等全链）与 `packages/browser-agent`（不在 desktop references 内 —— 边界纪律；Browser Host 是独立 MCP stdio 子进程，跑自己的 `dist/mcp/main.js`）。
- 编译失败时**告警但继续启动**（不阻塞 dev），明确提示「可能跑的是陈旧 dist」。

### 3.1.2 实测数据修正（真实 MCP schema）

先前用合成 schema 复现，实测 Browser Host 真实 `listTools`（19 个工具，非先前假设的 11 个）：

| 阶段 | schema tokens | `ask_user` | `finish_run` |
|---|---|---|---|
| explore | 5902 | ✅ | —（阶段语义不含） |
| implement | 5902 | ✅ | —（阶段语义不含） |
| verify | 5987 | ✅ | ✅ |

MCP schema 总字符 6291（19 个工具）。验证分别在**源码**与 **dist 产物**两条路径下均通过。

1. `packages/kernel/src/tools/tool-registry.ts` 新增：
   ```ts
   export const PROTECTED_HUMAN_INPUT_TOOL_PATTERN = /^(ask_user|finish_run)$/u;
   ```
   并在预算裁剪的 filter 链中追加该条件（与既有三条保护模式并列）。
   - 理由：`ask_user` 是会话级阻塞能力，被裁后模型完全丧失提问手段；其 schema 很小，常驻成本可接受（与 11-18 / 11-19 两次事故的修复思路一致）。
2. 补回归测试：照 `tool-registry.test.ts` 既有浏览器保护用例写法，断言「预算极小时 filler 被裁，`ask_user` / `finish_run` 仍保留」。

### 3.2 Phase 1 · 配置闸门

1. `McpServerConfig`（`packages/contracts/src/types/plugin.ts`）新增可选字段：
   ```ts
   /** 工具面暴露模式：lazy=描述先行（默认）；eager=完整 schema 常驻。 */
   exposure?: 'lazy' | 'eager';
   ```
2. `ensureBrowserServer`（`packages/plugins/src/browser-host-launch.ts`）自动注入时 `enabled` 默认改为 `false`。
   - ADR-0090 的自动注入行为保留（用户不必手动添加），但**不自动生效**；用户在 MCP 设置中显式启用。
   - 已存在的 `id: "browser"` 条目一律保留用户配置（现状不变）。
3. `exposure: 'eager'` 作为逃生舱保留：用户显式声明某 server 需常驻时不受渐进披露约束。

### 3.3 Phase 2 · 渐进披露（三段式）

沿用 `packages/tools-builtin/src/skill-tools.ts` 的 list/load 范式（DeepSeek Harness 式渐进披露），对 MCP 同样成立：

| 段 | 内容 | 载体 | 成本 |
|---|---|---|---|
| A · 目录（常驻） | serverId + 工具名 + 一行描述 | system prompt 独立段（**不进 `tools[]` 数组**） | ≈ 15 token/工具 |
| B · 激活（本轮） | 模型调用 stub `mcp_use(serverId)` | `execute` 内触发 `bridge.activate(serverId)` → 该 server 全部工具注册进 registry → **下一轮** `select()` 输出其完整 schema | 1 轮延迟 |
| C · 执行 | 模型直接调用 `mcp__<server>__<tool>` | 常规 tool call | — |

1. **目录来源**：`<dataDir>/mcp-catalog.json`（新文件 `packages/plugins/src/mcp-catalog.ts`），结构 `{ serverId, tools: { name, description }[], discoveredAt }`。
   - 首次发现（server 激活时 `listTools`）后落盘；启动时读缓存，**无需 spawn 子进程即可展示描述目录**。
   - TTL 默认 7 天；激活时强制刷新（真实 schema 以激活时的 `listTools` 为准）。
   - 缓存与实际不符的风险：仅影响描述文本的准确性（可能误导模型），不影响可执行性（激活时以实时 `listTools` 覆盖）。
2. **stub 工具**：`mcp_use`，入参 `{ serverId, action: 'activate' | 'list' }`。
   - `list` → 返回该 server 的工具名 + 一行描述（与目录段同源，便于模型二次确认）。
   - `activate` → 触发连接 + `listTools` + 全量注册该 server 工具 + 刷新 catalog 缓存。
3. **激活的幂等与边界**：
   - 同一 server 重复 `activate` 幂等（`attachToRegistry` 已 `replace: true`）。
   - `activate` 失败（server 崩溃 / 超时）→ 返回显式错误（ADR-0018：不静默），目录段保留该 server 条目并标注 `status: 'error'`，模型可改用其他工具。
   - 激活状态**run 内有效**；跨 run 不保留（对齐 `skill` 的 run 内冻结语义，避免工具面跨 run 抖动导致缓存前缀失效）。
4. **执行期活视图要求**：激活必须写进**同一个** `ToolRegistry` 实例，且 `orchestrator.deps.tools` 保持活视图（`orchestrator.ts` 的 `tools: { get, values }` 契约已满足）；`assembleContext` 每轮重新 `select()`，因此下一轮工具面即含新激活的 server。

### 3.4 Phase 3 · 工具预算分池

1. `SelectCriteria`（`packages/kernel/src/tools/tool-registry.ts`）新增 `maxMcpSchemaTokens?: TokenCount`。
2. `select()` 的预算裁剪改为**两池独立结算**：
   - 内置池：`maxSchemaTokens`（生产仍为 6000）。
   - MCP 池：`maxMcpSchemaTokens`（默认 1200），仅统计 `origin === 'mcp'` 的工具。
   - 裁剪顺序：先在各自池内按 `scoreIntent` 淘汰；**MCP 池的淘汰不得触及内置池**。
3. 由此「MCP 工具数量 / 数量级」与「内置工具可用性」**解耦** —— 这是事故类的根治点：新增任意 server 都不再可能挤掉 `ask_user`。
4. `scoreIntent` 的生产缺参问题一并记录为已知缺陷：`bootstrap-runtime.ts` 调用 `select()` 时不传 `intent`，导致排序退化为「仅 stage 分 + 注册序」。Phase 3 落地后该缺陷不再产生跨类别损害（同分工具的相对次序仍影响池内淘汰顺序，留作后续 ADR）。

### 3.5 明确不做

- **不改** `PROTECTED_MCP_TOOL_PATTERN`：浏览器交互链仍需在激活后完整常驻（`browser_navigate` 等是唯一入口，裁掉即链路断裂，同 ADR-0090 的实测结论）。
- **不改** CLI 现状：`packages/cli/src` 无 MCP 接线，CLI 工具面天然不含 MCP，不受本决策影响。
- **不改** `MODEL_HIDDEN_MCP_TOOLS`（`browser_preview` 面向 UI 面板，不对模型暴露）。

## 4. 后果

- 正面：
  - MCP server 数量不再线性推高工具面 token 成本；目录段成本与工具数成正比但常数极小。
  - 内置工具可用性不再受 MCP 数量影响（事故类根治）。
  - server 无关：任意第三方 MCP server 通用，无需逐个写触发规则。
  - 语义与仓库既有 `skill` 范式一致，认知成本低。
- 负面 / 代价：
  - 引入一轮激活延迟（模型需先 `mcp_use` 再调用具体工具）。
  - 新增 catalog 缓存一致性负担（TTL + 激活时刷新兜底）。
  - `mcp_use` stub 本身占固定 token。
- 风险：
  - 模型可能不调用 `mcp_use` 而直接尝试 `mcp__browser__browser_navigate` → 触发 `E_TOOL_NOT_FOUND`。**缓解**：目录段显式写明「具体工具需先 `mcp_use(serverId)` 激活」；执行期若收到未激活 server 的工具调用，改为返回可操作的引导错误（「该 server 未激活，请先调用 `mcp_use`」）而非泛化的「工具未注册」。
  - `attachToRegistry` 的全量注册语义保留不变 —— 懒的是「何时 attach」，不是「attach 多少」。

## 5. 落地顺序

| Phase | 内容 | 独立性 |
|---|---|---|
| 0 | 保护位（`ask_user` / `finish_run`）+ 回归测试 | 可独立发布，立即止血 |
| 1 | `enabled` 默认 false + `exposure` 字段 | 可独立发布 |
| 2 | catalog 缓存 + `mcp_use` stub + 渐进披露 | 依赖 1 |
| 3 | 预算分池 | 可独立于 2 发布；与 2 同做效果最佳 |

## 6. 待定决策点

1. `maxMcpSchemaTokens` 默认值：1200（保守）还是 2000（宽松）？取决于常用 server 的工具数与 schema 体积，需实测标定。
2. catalog TTL：7 天是否合理？Browser Host 工具面稳定，但第三方 server 可能频繁变更。
3. 激活状态是否跨 run 保留：本 ADR 建议 run 内有效（与 `skill` 语义一致、避免前缀缓存抖动）；若用户希望「一次启用长期可用」，需改为 session 级 —— 代价是工具面跨 run 抖动导致 prompt 缓存命中率下降。

> AI生成
