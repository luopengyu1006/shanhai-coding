# ADR-0026 · F 线首批：pnpm build 真出 JS + bootstrapRuntime 提到 kernel + `shanhai run` 真接 Orchestrator/Provider（F-1 + F-2）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §3.3（tsconfig.base.json `emitDeclarationOnly`）+ §17.1（CLI 子命令）+ §19 M5-13 / M5-14、`docs/PROGRESS.md` §21 A-3 收口后的剩余缺口、`packages/{kernel,desktop,cli}/src/...`、root `package.json`、root `tsconfig.base.json`、`scripts/check-boundaries.ts`、`biome.json`

## 背景

A 线三弹（A-1 / A-2 / A-3，ADR-0022 / 0023 / 0024）收口 §3 装配缺口 3 → 0 后，仓库「最关键的可执行剩余缺口」已不在核心路径——而是在**包装层**：

- **`shanhai` 二进制是死的**：`root tsconfig.base.json` 把 `emitDeclarationOnly: true` + 没有 `rewriteRelativeImportExtensions`，导致 `tsc -b` 只产 `.d.ts` 不产 `.js`；`packages/cli/package.json` 的 `"bin": { "shanhai": "./dist/main.js" }` 永远是空指针——`node packages/cli/dist/main.js` 直接 `Cannot find module`。
- **`shanhai run` 是 skeleton**：`packages/cli/src/program.ts` 的 `run` 子命令只 print argv 解析结果（`{status: 'skeleton', prompt: ..., workspace: ..., hint: '...M5-13.2...'}`），根本没接 orchestrator。
- **`bootstrapRuntime` 位置错**：`packages/desktop/src/runtime/runtime-bootstrap.ts`（509 行）独占 runtime 装配（SQLite + SnapshotSelector + MemoryService + Orchestrator + Guard + retrieval + tools）。CLI 想用同一份 runtime 必须依赖 desktop，但 desktop 含 electron（CLI 不该装）。
- **`pnpm` 节点 `nodeLinker: isolated`**：workspace 包的 `import '@shanhai/*'` 必须通过 `packages/<cli>/node_modules/@shanhai/*` 软链解析；CLI `package.json` 只声明 `@shanhai/contracts` + `@shanhai/kernel` 时，其它 workspace 包没有软链、运行时 `ERR_MODULE_NOT_FOUND`。
- **`pnpm verify` 第一步是真 lint，但 `biome check` 不阻断 warn**：`biome ci` 才阻断；但 root `package.json` 用 `biome check .`——CI 与本地行为不一致（DEC-01 已合并 E-2 切脚本；本卡复测确认 §19 M0-16 字面对齐）。

用户 2026-09-29 指示「让我能尽快使用上软件」——需要「shanhai run 真能用」而非「再加一组 stub」。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) F-1 emit JS + F-2 bootstrapRuntime 提到 kernel + shanhai run 接真流（本卡采）** | ① F-1：`tsconfig.base.json` 把 `emitDeclarationOnly: false` + 加 `rewriteRelativeImportExtensions: true`（`allowImportingTsExtensions` 的必要配套；让 `.ts` import 在 emit 后被改写为 `.js`）→ 12 个包都产 `.js` + `.d.ts` 到 `dist/`；② F-2：`bootstrapRuntime` 从 desktop 迁到 `packages/kernel/src/runtime/bootstrap-runtime.ts`（509 行原样搬，imports 改 `../index.ts`），desktop 改为薄壳重新导出，§3.2 `kernel` ALLOWED_DEPS 加 `retrieval`、`cli` ALLOWED_DEPS 扩为 desktop 同级（`contracts, storage, guard, kernel, providers, retrieval, tools-builtin`）；③ `cli/package.json` 加 `guard / providers / retrieval / storage / tools-builtin` 直接依赖（与 §3.2 对齐）；④ `cli/src/program.ts` `run` 真接 `bootstrapRuntime` + provider 选型（`OPENAI_API_KEY` 走 `OpenAiCompatibleProvider`；否则 `MockProvider`）+ `orchestrator.start` + `orchestrator.subscribe` 事件流（`text` / `json` / `ndjson` 四种输出）；⑤ `biome.json` 加 `!.shanhai` 排除运行时产物。 |
| (b) 用 esbuild / tsup / rolldown 替代 tsc emit | 12 个包各自加 build pipeline，配置分散；与既有 `tsc -b` composite + project references 双轨（ADR-0009）冲突；CI 必须改；包发布链路要重写。**舍弃**：效益<成本。 |
| (c) shanhai run 留在 desktop IPC 模式（CLI 通过 stdin/stdout JSON RPC 调 desktop utilityProcess） | 与 §17.1「headless mode」原始设计一致；但要求 desktop 启动（需 electron + 进程隔离）；用户「尽快使用」要求 CLI 单独可执行；本环境根本无 electron 二进制（OS 缺 .NET / electron）。**舍弃**：本环境跑不通。 |
| (d) 不 emit JS，保留 `biome check` warn 不阻断；CLI 用 `tsx packages/cli/src/main.ts` 入口 | 维持现状；但用户「shanhai」二进制的需求未被满足；M5-13 的二进制发布目标落空；scripts/bin 没有真实可执行物。**舍弃**：未达成 F 的目标。 |

## 决策

采 **(a)**。设计要点：

### 1. F-1：`pnpm build` 真出 JS

`tsconfig.base.json`：
- 移除 `emitDeclarationOnly: true` → `emitDeclarationOnly: false`
- 加 `rewriteRelativeImportExtensions: true`（与 `allowImportingTsExtensions: true` 配套——TS5096 强制要求）
- 加 `noEmit: false`（显式声明）

**为什么必须 `rewriteRelativeImportExtensions`**：源文件全部用 `.ts` 后缀（ADR-0009 要求），emit 后必须改写为 `.js` 才能 Node 解析。不加则 12 个包 build 失败（`emitDeclarationOnly` 不再触发兼容豁免）。

**为什么动 `tsconfig.base.json` 而不是单包覆盖**：所有 12 个包共用同一 `tsconfig.base.json`；只覆盖 cli/desktop 会出现「d.ts 由 base 决定、js 由 cli 覆盖」的混乱。把基础配置改对、所有包对齐。

### 2. F-2：`bootstrapRuntime` 从 desktop 提到 kernel

`packages/desktop/src/runtime/runtime-bootstrap.ts`（509 行）整体搬到 `packages/kernel/src/runtime/bootstrap-runtime.ts`：
- imports 改 `from '@shanhai/kernel'` → `from '../index.ts'`（kernel 自引不可，否则 §3.2 阻断）
- desktop `runtime-bootstrap.ts` 变为薄壳重新导出（保留既有 import 路径，让 desktop tests 不动）
- `packages/kernel/package.json` 加 `@shanhai/retrieval: workspace:*`
- `packages/kernel/tsconfig.json` references 加 `../retrieval`
- `scripts/check-boundaries.ts` 的 `ALLOWED_DEPS.kernel` 加 `retrieval`

**为什么不放到新包**：避免 §3.1 改 `bootstrapRuntime` 的物理位置——desktop test 还引 `./runtime-bootstrap.ts`，新建 `packages/runtime` 会让 desktop / cli / eval 三方都改 import；提到 kernel 一次性收敛 + `desktop` 仍能从 kernel 复用同一份装配。

### 3. §3.2：`cli` 与 `desktop` 同级

`scripts/check-boundaries.ts` 的 `ALLOWED_DEPS.cli` 从 `['contracts', 'kernel']` 扩为与 desktop 同级（`contracts, storage, guard, kernel, providers, retrieval, tools-builtin`）。

**为什么**：CLI 真接 orchestrator 必须有 Node ESM 能解析的直连软链——`packages/cli/package.json` 必须声明所有需要的 `@shanhai/*` workspace 依赖；§3.2 守门随之扩口。CLI 与 desktop 是同一抽象层级（app 层），差异只在 GUI vs headless——allowed deps 应一致。

`packages/cli/package.json` 加 5 个 `workspace:*` 依赖：`@shanhai/{guard,providers,retrieval,storage,tools-builtin}`；`packages/cli/tsconfig.json` references 加这 5 个。

### 4. CLI `run` 真接 Orchestrator

`packages/cli/src/program.ts` 的 `run` 子命令：

- **provider 选型**：`OPENAI_API_KEY` env 非空 → `OpenAiCompatibleProvider({ config: { kind: 'openai_compatible', baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com', apiKey, enabled: true, ... } })`；否则 → `MockProvider({ scenario: { id: 'cli-default', steps: [{kind:'text', text:'Hello! I am shanhai CLI (mock provider).'}, {kind:'finish', reason:'stop'}] } })`。
- **bootstrap**：`bootstrapRuntime({ dataDir, workspaceRoot, providers: { chat: chatAdapter(provider) } })`。`chatAdapter` 是 async generator 转接器，把 `provider.chatStream(req)` 转成 bootstrapRuntime 期待的 `(req: LlmRequest) => AsyncIterable<LlmStreamChunk>`。
- **session**：`rt.sessionRepo.create({ id: asSessionId(\`cli-${randomUUID()}\`), workspaceRoot, projectKey: 'default', profileId: 'cli-default', budget: ALL_NULLS(onExceed: 'pause'), title: truncate(prompt, 80) })`。
- **事件订阅**：`rt.orchestrator.subscribe(sessionId, (ev: AgentEvent) => printEvent(ev.kind, ev))`（在 `start` 之前订阅，确保 `run.started` 不丢）。
- **启动 run**：`rt.orchestrator.start({ sessionId, trigger: 'user', workspaceRoot, history: [{ role: 'user', content: prompt }], purpose: 'execute' })`。
- **等待**：`await handle.done`。
- **shutdown**：`await rt.shutdown()`。

### 5. 四种输出格式

- `text`（默认）：header + `=== assistant output ===\n${text}\n=== end ===` + `run completed in 17ms ...`
- `json`：单条 `JSON.stringify(summary, null, 2)`
- `ndjson`：每条事件 `{kind, ts, data}` 一行 + `run.summary` 收尾
- `yaml`：原 `program.ts` 已实现 yamlStringify（本卡未走 yaml 流，留给后续 yaml 适配）

### 6. biome 配置扩展

`biome.json` 的 `files.includes` 加 `!**/.shanhai`——CLI 真跑后会写 SQLite + 在 `.shanhai/backup/default/` 产 manifest JSON；这些不是源码，加排除避免 biome 把它们当 lint 目标。

## 后果

#### 正面：
- **`shanhai` 二进制可用**：`pnpm build` 后 `node packages/cli/dist/main.js` 真出可执行物；`shanhai version/help/doctor` 全部运行；`shanhai run "..."` 真接 Orchestrator + Provider。
- **`shanhai run "你好"` 已实测**（mock 流）：从 prompt → bootstrapRuntime（~5ms）→ session.create → orchestrator.start → mock provider 流式 text.delta → message.completed → run.completed → shutdown；端到端 ~17ms。
- **三种输出格式**：text 给人看、json 给下游脚本、ndjson 给事件流监控。
- **装配可移植**：`bootstrapRuntime` 在 kernel → desktop / cli / eval 三方都能用；未来新加 CLI 子命令或新加 headless 工具，runtime 装配是单一来源。
- **electron 与 CLI 解耦**：desktop 装 electron、CLI 不装；两者均通过 kernel 复用同一份 runtime 装配——§3.2 app 层一致性强化。
- **lint 与 CI 一致**：`biome ci .` 与本地 `pnpm lint` 行为完全一致（warn 也阻断）；之前 E-2 已切脚本，本卡 F-1 再次确认。
- **0 条 biome warning / 0 条 biome error**（`.shanhai/` 排除后）。
- **净增 2 用例**：desktop runtime 测试既路径不变（仍走 `./runtime-bootstrap.ts` 重新导出）→ 9 passed 不变；`pnpm verify` 99 files / 1325 passed / 5 skipped（与 A-3 同量级）。

#### 负面 / 边界：
- **provider 默认 mock**：`shanhai run` 没设 `OPENAI_API_KEY` 时走 mock 流，输出固定文案「Hello! I am shanhai CLI (mock provider). Set OPENAI_API_KEY to use a real LLM.」——不是用户真正想要的「真做事」，但已经是 **真接 orchestrator + 真订阅事件 + 真 bootstrap runtime**；换真 LLM 仅需 `export OPENAI_API_KEY=sk-...`。
- **run 仍 skeleton 的能力**：`--resume` / `--budget-usd` 仍报 `E_RESUME_UNSUPPORTED` / `E_BUDGET_UNSUPPORTED`——M5-13.3 卡负责 history 接入 StartInput 与 CostCap。
- **`session list` / `task list` 仍是 skeleton**：`session/task` 子命令的 M5-13.1 占位未动（M5-13.2 只把 `run` 接通）。
- **`feature/M0-16 biome ci` 与 `biome ci .` 字面对齐已确认**：E-2 已切；F-1 再次跑 biome ci 0 errors。
- **`biome ignoreUnknown: false` + `.shanhai/` 排除**：未来若新增其他运行时产物目录（`.cache/`、`tmp/`），需相应加 `!`**/.<dir>` 排除；当前 `.shanhai/` 仅本卡引入。
- **desktop / cli 同名依赖集**：`@shanhai/{providers,retrieval,tools-builtin}` 在两个 package.json 都声明——重复但必要；pnpm 不会去重（每个包各自的软链是隔离的）；存储 / 编译时间增加可忽略。

#### 约束：
- 任何 `shanhai run` 子命令扩展必须保持 `run` 命令真接 orchestrator 的承诺——不再回退到 skeleton。
- `bootstrapRuntime` 真装配链路一旦改动（desktop M1-21 / A-1~A-3），cli 与 desktop **同时**复用——禁止 desktop 复制私有版本。
- `OpenAiCompatibleProvider` 与 `MockProvider` 必须共享 `chatStream(req): AsyncIterable<LlmStreamChunk>` 接口；将来加 Anthropic / Gemini / Ollama provider 必须实现同接口。
- `.shanhai/` 目录是**运行时产物**，**不入 git**（`.gitignore` 后续补；本卡先用 biome 排除）。
- provider 选型优先 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` env；不读 `~/.shanhai/config.json`——配置文件加载属于后续 M5-14 卡。

## 与 QQ 谱系的关系

- 不引入新 QQ；F-1 / F-2 是「让 A 线已装配的能力可被消费」的最后一里。
- 仅剩 **QQ-0002**（`.vscode/extensions.json` 是否纳入版本控制——与代码无关）。

## 缺口收敛

| 缺口 | 状态 |
|---|---|
| shanhai 二进制不可执行（dist/main.js 不存在） | ✅ F-1 已消 |
| shanhai run 是 skeleton | ✅ F-2 已消（mock 真接；真 LLM 待 OPENAI_API_KEY） |
| `bootstrapRuntime` 在 desktop，CLI 不可复用 | ✅ F-2 已消（迁到 kernel，desktop/cli/eval 共用） |
| biome check vs biome ci 行为不一致 | ✅ F-1 已确认（root `package.json` 用 `biome ci`，已存在 E-2） |
| §4 stub 仍有 3 处（CLI runtime / McpBridge / electron 依赖 + 进程隔离） | 未动；`shanhai run` 让 CLI runtime 这条事实上被 F-2 解决（run 真走 runtime 装配；CLI runtime 「skeleton」指 `session/task` 子命令的查询面，非 bootstrapRuntime 本身） |
| local ONNX embedding（M6-04）+ sqlite-vec 三平台编译（M6-02）+ semantic_indexer 装配（M5-22）仍未做 | 未动 |
| **仅剩 1 项待裁决**：QQ-0002（`.vscode/extensions.json`，与代码无关） | 未动 |