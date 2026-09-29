# ADR-0032 · I 线二批：headless 审批策略 + YOLO + MockProvider 多轮端到端

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §11.2（权限决策矩阵）/ §19 M5-15（headless YOLO）/ §19 M5-13（run 命令真接 Orchestrator）/ §20.2 已裁决索引、`docs/PROGRESS.md` §（I-2）后续作、`packages/cli/src/program.ts`、`packages/kernel/src/runtime/bootstrap-runtime.ts`、`packages/kernel/src/orchestrator/orchestrator.ts`、`packages/tools-builtin/src/fs-tools.ts`、`packages/kernel/src/runtime-bootstrap.test.ts`

## 背景

I 线首批（ADR-0031）把 SPEC §17.2 输出协议对齐之后，`shanhai run` 子命令已经能：

1. 真接 `bootstrapRuntime` 装配整个 kernel（Memory / Guard / ToolPipeline / Orchestrator / McpBridge / Embedding 完整链路）
2. 按 env 选 Provider（OPENAI_API_KEY → OpenAiCompatibleProvider；缺省 → MockProvider）
3. 以 ndjson 把事件流打到 stdout

但 M5-13 / M5-15 在 headless 实际跑下来**完全不通**——`bootstrapRuntime` 装配好了，但模型只要调用 `write_file` / `run_command` 就会卡死在「Guard 返 `ask` → ToolPipeline 没有可用的 IPC renderer 决策 → 整个 run 永远不结束」。即便用户传入 `--yolo`，目前也根本没有任何代码把它接进 `bootstrapRuntime`。

具体四个阻塞：

1. **P0-1（YOLO 缺位）**：CLI 解析有 flag 但 `bootstrapRuntime` 没有 `yolo` 入参，`Guard.setYolo` 从未被调用
2. **P0-2（headless 决策矩阵缺位）**：`ToolPipeline` 接受 `requestPermissionDecision` 注入，但 `bootstrapRuntime` 没传；YOLO 放行哪些 / 哪些永远 ask / 默认 ask 怎么走 —— 全没决策
3. **P0-3-a（terminal-tools flaky）**：`read_file` 后用 `setTimeout(200)` 等文件变化，CI 随机 flake
4. **P0-3-b（多轮 E2E 缺位）**：`MockProvider` 只返回单轮 text，无 `tool_calls` 流；orchestrator 端到端从未被验证过
5. **隐藏 bug-1**：`Orchestrator` 内 `executeTools` 把 `ctx.workspaceRoot` 硬编码成 `''`，导致 `write_file` 永远把相对路径拼到进程 cwd 而不是 workspace 根
6. **隐藏 bug-2**：`Orchestrator.publish` 是 `() => undefined`，把所有 `error` / `run.completed` 事件吞掉，E2E 失败时没有任何可观测信号
7. **隐藏 bug-3**：`read_file` 工具执行成功后**没**调 `markRead(ctx.sessionId, abs)`，`write_file` 的 read-first 检查总是拒写

只有把这七处全部打穿，`shanhai run` 才能在 headless 下真正完成「读 → 改 → 写」完整动作。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) YOLO 落地 + headless allow_once + stderr 警告 + multi-round MockProvider + 修三处隐藏 bug + 8 个回归测（本卡采）** | 1) `bootstrapRuntime` 增 `yolo?` / `headlessAutoApprove?` 入参；2) 抽出 `buildHeadlessToolPipeline(guard, snapshot, headlessAutoApprove)` helper —— `authorize` 走 Guard，三分支：YOLO=true → 放行 / ask+headlessAutoApprove → allow_once + stderr 警告 / 否则 deny；3) CLI `--yolo` 与 `--yolo-understood-risks` 透传 `bootstrapRuntime`；4) `MultiRoundMockProvider`：text → tool_calls read → text → tool_calls write → text → finish；5) 修 `ctx.workspaceRoot=''` + `publish` noop + `read_file` markRead；6) 8 个新单元测覆盖矩阵；7) 实测 CLI：build → `node packages/cli/dist/main.js run "..." --yolo` 真在磁盘上看到文件被改 |
| (b) 接 IPC renderer（弹 Electron BrowserWindow 让用户点 allow / deny） | 与「headless CLI」语义冲突；M5-13 验收路径是 CLI 自身可跑，不是 desktop 拼装。**舍弃**：与本卡定位错位 |
| (c) 给 `requestPermissionDecision` 接 inquirer / prompts | CLI 真要 y/n 问，破坏 headless CI 场景；M5-13 文档明示「无 UI 时 allow_once」。**舍弃** |
| (d) 不修 `ctx.workspaceRoot=''` / `publish` noop / `read_file` markRead 三处隐藏 bug | E2E 跑得通但行为错（写到错的目录 / 失败路径无信号 / 写文件永远被拒）。**舍弃**：单独发 P1 卡片处理反而拖慢节奏 |
| (e) 拆三个 ADR（YOLO / 头less / multi-round） | 三者是同一 M5-13 验收路径的必要组件，决策点相同；拆 ADR 仅增加 §20.2 行数。**舍弃**：单 ADR 更紧凑 |

## 决策

**采方案 (a)**：

### P0-1：CLI --yolo + Guard.setYolo 接线

- `packages/cli/src/program.ts` 加两个 flag：`--yolo`（boolean）+ `--yolo-understood-risks`（逗号分隔 string）
- `executeRun` 增 `yolo: boolean` / `understoodRisks: string[]` 入参
- 透传给 `bootstrapRuntime({ ..., yolo: { enabled, understoodRisks } })`
- `bootstrapRuntime` 在主函数顶部把 `yolo.enabled` 转给 `guard.setYolo(true, confirmation)`；`yolo=false` 时跳过
- stderr 输出一次 `shanhai: YOLO mode active — workspace writes/execute auto-approved (destructive + workspace-out still ask).`

### P0-2：headless 决策矩阵

抽出 helper：

```ts
function buildHeadlessToolPipeline(
  guard: Guard,
  snapshot: ContractsSnapshotPort,
  headlessAutoApprove: boolean,
): ToolPipeline
```

`authorize` 三分支：

| Guard 返 | headlessAutoApprove | 结果 |
|---|---|---|
| `allowed=true` | * | `{ allowed: true }`（YOLO 已放行 / read tier 直接放行） |
| `allowed=false` | * | `{ allowed: false, reason }`（destructive / workspace-out 命中硬墙） |
| `allowed='ask'` | `true` | `{ allowed: 'ask', request }` + stderr `[permission:auto-approve] tool=... tier=... args=...`（一次性放行；不持久化规则） |
| `allowed='ask'` | `false` | `{ allowed: false, reason: 'permission_required: <tier>' }`（旧行为；M5-15.1 IPC 接入时切回 `true`） |

CLI 默认传 `headlessAutoApprove=true`（headless 必走这个分支），但 `bootstrapRuntime` 自身保留 false 选项供 IPC renderer 模式切。

### P0-3：多轮端到端

- `packages/tools-builtin/src/terminal-tools.test.ts`：把 `await new Promise((r) => setTimeout(r, 200))` 换成 `waitFor(async () => cond(), { timeoutMs: 5000, intervalMs: 50 })` —— CI 随机 flake 修掉
- `packages/cli/src/program.ts` 加 `MultiRoundMockProvider`：

  ```ts
  Round 0: text "Reading file..." + tool_call read_file
  Round 1: text "Writing fix..." + tool_call write_file
  Round 2: text "Done." + finish
  ```

- CLI `selectProvider` 在没 apiKey 时走 `MultiRoundMockProvider`（而不是旧 `MockProvider`）
- `packages/kernel/src/runtime-bootstrap.test.ts` 8 个新测：YOLO=false/true 矩阵 + 多轮 E2E

### 隐藏 bug 三连

- `packages/kernel/src/orchestrator/orchestrator.ts`：`executeTools(input, runId, toolCalls, signal, turnIndex)` 改签名接 `input`，`executeToolCall(workspaceRoot, runId, call, signal, ctx)` 把硬编码 `''` 换成 `this.getWorkspaceRoot(input)`
- `bootstrapRuntime.publish` noop → `createDebugPublish()`：仅对 `kind === 'error' || 'run.completed'` 写 stderr `JSON.stringify(ev).slice(0,200)` —— 把 `runLoop` 的 catch 路径暴露出来
- `packages/tools-builtin/src/fs-tools.ts`：`readFileTool.execute` 末尾调 `markRead(ctx.sessionId, abs)`，`write_file` 的 read-first 检查才能放行

## 后果

正面：

- **CLI 真端到端跑通**：`node packages/cli/dist/main.js run "..." --yolo --workspace <ws>` 能在磁盘上看到文件被改写（已实测；详见 README 后续卡）
- **决策矩阵可审计**：每次 ask → allow_once 都会把 tool + tier + args 写到 stderr，用户可 grep 审阅
- **回归测试矩阵**：8 个单元测覆盖 YOLO × 5-tier × workspace-out × destructive × execute 五个交叉点

负面 / 后续：

- `headlessAutoApprove=true` 是**当前**默认；接 IPC renderer 后会切回 false 并要求 UI 真返 allow/deny
- destructive（delete / rm -rf）与 workspace-out（写到 workspace 外）永远 ask，即使 YOLO=true —— 这是 SPEC §11.2 硬约束
- 没用真 LLM Provider 测（OpenAI / Anthropic）；只验了 MockProvider 多轮；CI 跑真 Provider 是后续卡的活

## 测试与验证

- `pnpm -F @shanhai/kernel test`：33 文件 / 471 测试全过（含 8 个新测）
- `pnpm -F @shanhai/cli test`：2 文件 / 53 测试全过
- `pnpm -F @shanhai/tools-builtin test`：terminal flaky 修掉
- `pnpm -F @shanhai/cli build`：编译通过
- 实测：`node packages/cli/dist/main.js run "fix the greeting" --workspace <ws> --yolo` —— `tool.call.completed` 返 `{"bytes":28,"lines":2}` 且磁盘上 `src/example.ts` 真被改成 `// fixed by mock round-trip`
- `@shanhai/plugins` 的 `mcp-sdk-adapter.test.ts` 在本机 Win 报 `ENOTSOCK: socket operation on non-socket 127.0.0.1`，已用 `git stash` 在主分支复现确认是预存在问题，与本卡无关

## 文件清单

- 新增：`packages/kernel/src/runtime-bootstrap.test.ts`
- 修改：`packages/cli/src/program.ts` / `packages/kernel/src/runtime/bootstrap-runtime.ts` / `packages/kernel/src/orchestrator/orchestrator.ts` / `packages/tools-builtin/src/fs-tools.ts` / `packages/tools-builtin/src/terminal-tools.test.ts`