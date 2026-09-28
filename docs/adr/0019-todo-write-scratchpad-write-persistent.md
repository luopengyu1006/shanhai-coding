# ADR-0019 · todo_write / scratchpad_write 从模块级 Map 切换为 WorkingMemoryServiceHandle 注入（QQ-0006 谱系 · B-02）

- 状态：已采纳
- 日期：2026-09-28
- 关联：`SPEC.md` §0.4 / §3.2 / §7.3 / §19（`M1-13`/`M3-08`）、`docs/QUESTIONS.md` QQ-0006、`docs/PROGRESS.md` 快照 §4、`packages/contracts/src/types/tool.ts`、`scripts/check-boundaries.ts`

## 背景

审计快照 §4 列出 `tools-builtin/src/shell-tools.ts` 内的两处功能性 stub：

```ts
const todoStore = new Map<string, TodoItem[]>();
const scratchpadStore = new Map<string, string>();
```

两个 Map 以**模块级**形式存在于 `tools-builtin` 包内（`todoStore.set(ctx.sessionId, …)`、`scratchpadStore.set(ctx.sessionId, …)`）。后果与 QQ-0006 一脉相承——**进程重启即丢**，§7.3 工作记忆四组件的"持久性"承诺在工具侧被静默打破；§15.3 §0.4「不得吞异常」看似未违，但比吞异常更隐蔽的是**让工具调用方以为生效**。

§7.3 与 §3.2 的本意：工具通过 `ctx.services.working` 注入 service，由 runtime 装配（M1-21 / M5-*）把 `kernel.WorkingMemoryService`（已具备 `upsertTodo` / `upsertScratchpad` / `list*` 等完整 CRUD，背靠 `storage.WorkingMemoryRepository` 的 `working_memory` 表）挂入；工具侧**不直接依赖 kernel**（防 §3.2 循环依赖），与既有 `memory-tools.ts` 中 `MemoryServiceHandle` 同型。

## 备选项

| 方案 | 评估 |
|---|---|
| (a) 保留 Map，挂个 SQLite 持久化兜底 | 把占位变实现仍违反 §3.2（工具层不应持 IO）；且 §7.3 契约面（kernel.WorkingMemoryService）的语义不一致地复制到工具侧 |
| (b) 工具侧接 `ctx.services.working` 注入（缺失必抛），runtime 装配时挂 kernel.WorkingMemoryService（推荐） | 与 memory_* 同型，最小改动，零新增依赖；runtime 装配属 M1-21/M5-* 范围，本卡不交付 |
| (c) 工具侧直接 `import { WorkingMemoryService } from '@shanhai/kernel'` | 立即可跑，但破 §3.2 防循环规则（kernel 已允许依赖 tools-builtin） |

## 决策

人类裁决（2026-09-28）：**采 (b)**。

1. **接口契约**：`packages/tools-builtin/src/shell-tools.ts` 导出最小 `WorkingMemoryServiceHandle`（`replaceTodos` + `upsertScratchpad`），工具通过 `ctx.services.working` 拿；缺失或形状不符（缺任一方法）即 `ToolValidationError`，**绝不退回内存 Map**（QQ-0006(b) 教训）。
2. **§7.3 状态契约桥接**：工具入参保留 `'completed'` 以保 API 稳定（前端 / LLM 调用方无破坏）；`toCanonicalTodoStatus`（已 export）将 `'completed' → 'done'`、`'pending'/'in_progress' → 原值`，供 runtime adapter 把 `TodoWriteItemInput[]` 转换为 `kernel.WorkingMemoryService` 期望的 `TodoItem[]`。
3. **物理删除**：原 `todoStore` 与 `scratchpadStore` 两个 Map **彻底删除**（不是包一层 fallback），与 QQ-0006 / ADR-0018 同型——「沉默留下占位尾巴」是最大的失信。
4. **contracts 扩 `ToolServices.working?`**：可选用 `?`（runtime 装配前其他工具不被影响），注释明确挂载点。
5. **白名单更新**：`scripts/check-boundaries.ts` 的 `ALLOWED_DEPS['tools-builtin']` 由 `['contracts','guard','retrieval']` → `['contracts','storage','guard','retrieval']`，与 §3.2「tools-builtin 与 desktop 同层」一致（desktop 已依赖 storage）；同步更新 `tools-builtin/tsconfig.json` references 与 `package.json` dependencies。
6. **回归防线**：新增测试 §「red line · no in-memory placeholder」——断言 module 不再导出 `todoStore` / `scratchpadStore`。
7. **runtime 装配留白**：M1-21 / M5-* 装配时把 `kernel.WorkingMemoryService` 包成 `WorkingMemoryServiceHandle`（保留 `replaceTodos` 桥接语义）挂到 `ctx.services.working`——属后续装配卡，不在本 ADR 范围内。

## 后果

- 正面：两处静默占位源头物理消除；测试覆盖 Stub 形态 + SQLite 真持久化两条路径（`openDb(':memory:')` + `runMigrations` + `SessionRepository` 预建 session 行绕外键）；tools.test.ts 中两处断言更新为「无 service 必抛」（接真后的正确行为）；`pnpm verify` 实测保持全绿（96 files / 1268 passed / 0 failed）。
- 负面 / 边界：`ctx.services.working` 在 runtime 装配前**必须**显式注入——任何走 `M1-21/M5-*` 之前的路径调用 `todo_write` / `scratchpad_write` 都会失败。这是「接真」应有的副作用，与 QQ-0006(b)「无 transport 必抛」一致。
- 约束：未来 §7.3 四组件中的 `FileTouchSet` / `OpenQuestions` 若也需工具暴露，应沿用同型接口（`WorkingMemoryServiceHandle` 加法：加 `recordFileTouch` / `upsertOpenQuestion` 方法），禁止再开 Map；任何回归占位必须立即触发红线测试。