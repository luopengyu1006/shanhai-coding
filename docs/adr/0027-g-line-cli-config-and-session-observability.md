# ADR-0027 · G 线首批：`~/.shanhai/config.json` 持久化 + `shanhai session list/show` 真接 SQLite（让 CLI 日常可观测）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §17.1（CLI 子命令——config / session）、`docs/PROGRESS.md` §23 A-3 收口后的剩余缺口、`packages/cli/src/{config.ts,program.ts,config.test.ts}`、`packages/cli/package.json` / `tsconfig.json`、`scripts/check-boundaries.ts`、`.gitignore`

## 背景

F-1+F-2（commit `d0417cf`）让 `shanhai run` 真接 orchestrator + provider（mock / OpenAI-compatible）后，CLI 仍有两个日常使用摩擦：

- **配置摩擦**：用户每次开新 shell 都得 `export OPENAI_API_KEY=sk-...`，多 profile（工作 / 个人 / 临时）切换要 export 多次；API key 在 shell history 留痕。
- **可观测性摩擦**：`shanhai session list` 仍是 M5-13.1 skeleton（返回 `sessions: []`），用户跑过什么 run 完全看不到，没法追溯 / 续跑 / 排查。

SPEC §17.1 早已定义 16 个子命令——`config init/show/profile` + `session list/show` 在「config 命令组」与「会话管理」节里都列了；本卡是 G-1 一次性把这两组从 skeleton 推到「真能日常用」。

E-1+E-2 + F-1+F-2 已收口 A 线三弹全部能力 + 卫生 + 让软件真能用。G-1 是「真能用 → 真日常用」的最后一里——用户感受上从「能跑」变成「顺手」。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) `~/.shanhai/config.json` 持久化 + 多 profile + env 永远覆盖 + `shanhai config` 命令组 + `session list/show` 真接 SQLite（本卡采）** | 1) config 路径用 `~/$HOME/.shanhai/config.json`（可用 `SHANHAI_CONFIG_PATH` env 覆盖；CI / 测试友好）；2) 多 profile 支持（activeProfile + profiles 字典），便于切换 provider / 模型 / 团队工作流；3) env 永远覆盖 config：OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL / SHANHAI_PROFILE / SHANHAI_DATA_DIR；4) `shanhai config {init,show,use,set,profile{list,add,remove}}` 命令组（init 走 readline 交互 + pipe 兼容；show 脱敏打 apiKey）；5) `shanhai session list/show` 真接 SQLite（开 `cwd/.shanhai/shanhai.db` → `SessionRepository.list/getById` → closeDb；默认 dataDir 跟随 `shanhai run` 的 `cwd/.shanhai`，SHANHAI_DATA_DIR 覆盖）。 |
| (b) 只做 config 不做 session list/show | 解决「config 摩擦」但不解决「可观测性摩擦」；用户跑 10 次 run 还是看不到历史；scope 减半。**舍弃**：两件事都是「日常可用」必备。 |
| (c) 只做 session list/show 不做 config | 不解决每次开 shell 都要 export 的摩擦；用户「尽快用」依然需要手动 export。**舍弃**：config 是更低门槛的快速胜利。 |
| (d) 用 sqlite 而不是 json 做 config | 增依赖 + 增复杂度；json 在 ≤10 profile 量级够用；用户可以 `cat ~/.shanhai/config.json` 直接看（脱敏后）。**舍弃**：over-engineering。 |

## 决策

采 **(a)**。设计要点：

### 1. `~/.shanhai/config.json` Schema（v1）

```jsonc
{
  "version": 1,
  "activeProfile": "default",
  "profiles": {
    "default": {
      "provider": "openai_compatible",  // 或 "mock"
      "baseUrl": "https://api.openai.com",
      "apiKey": "sk-...",                // null = mock 模式
      "model": "gpt-4o-mini",
      "dataDir": null                    // null = 走 cwd 推断
    },
    "work": { ... },                     // 多 profile 示例
    "personal": { ... }
  }
}
```

- `version: 1` —— schema version；后续 schema 变更时 bump
- `activeProfile: string` —— 当前激活的 profile 名（必存在）
- `profiles: Record<string, ProfileConfig>` —— profile 字典
- `ProfileConfig.provider: 'openai_compatible' | 'mock'` —— ProviderKind 联合；`mock` 显式选 mock 即便有 apiKey 也走 mock（F-2 行为延续）
- `ProfileConfig.apiKey: string | null` —— `null` 表示 mock 模式；config show 时脱敏输出为 `****1234`

### 2. 优先级链：env 永远覆盖 config

```
config.<activeProfile>.<field>
  ↑ env (OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL) override
  ↑↑ env SHANHAI_PROFILE 切换激活 profile
  ↑↑↑ env SHANHAI_DATA_DIR 切换 dataDir
  ↑↑↑↑ env SHANHAI_CONFIG_PATH 切换 config 文件路径
```

设计意图：**配置文件是默认值，env 是临时覆盖**。CI 用 env 覆盖 baseUrl + model 跑测试；日常工作用 config 持久化；临时跨账号用 SHANHAI_PROFILE 切激活 profile。

### 3. config 命令组（拆分 cognitive complexity 至 ≤ 15）

```
shanhai config init          # 交互式（TTY 用 readline；pipe 用 readSync）
                            # 写入 ~/.shanhai/config.json
shanhai config show [--profile X]    # 脱敏打当前 profile + env 状态
shanhai config use <name>   # 切换 activeProfile
shanhai config set [--profile X] [--api-key K] [--base-url U] [--model M]
                            # 在当前 profile 上更新字段
shanhai config profile list  # 列出所有 profile + 标记 active
shanhai config profile add <name>
shanhai config profile remove <name>  # 不允许移除 active
```

执行拆分：`dispatchConfig` → `dispatchConfigUse` / `dispatchConfigProfile` / `dispatchConfigProfileRemove`，每个 function cognitive complexity ≤ 15（biome `noExcessiveCognitiveComplexity` 卡 15 阈值）。

### 4. `shanhai session list/show` 真接 SQLite

- **路径解析**：`resolveDataDir(dataDir)` —— 优先级：`--data-dir` > `SHANHAI_DATA_DIR` env > `cwd/.shanhai`。**与 `shanhai run` 默认行为对齐**（`run` 默认写 `cwd/.shanhai/shanhai.db`），便于「在同一 shell 中先 run 后 list」直接可用。
- **每次开 DB → SessionRepository.list/getById → closeDb**（不持长连接，避免并发修改）
- **status 过滤白名单**：`idle / running / awaiting_permission / paused / failed / archived`——非法值返空（非合法 type 由 TS 编译期拒绝，但 CLI 运行时仍校验）
- **show 返回完整 session 字段**（id / title / status / workspaceRoot / profileId / parentSessionId / createdAt / updatedAt / lastEventSeq / budget / totals / tags）

### 5. 文件位置 & .gitignore

- `~/.shanhai/config.json` —— **不入 git**（含 API key）。F-2 已加 `/.shanhai/` 入 .gitignore；config 文件同理不入。
- `cwd/.shanhai/shanhai.db` —— 同不入（运行时产物）。

## 后果

#### 正面：
- **CLI 真正日常可用**：`shanhai config init` 一次性配 apiKey + provider；后续 `shanhai run "..."` 直接用——**用户再也不用每次开 shell 都 export**
- **可观测性：`session list` 真接 SQLite**：实测显示 8 个历史 session（含 F-2 §23 测试期间 run），按 `updated_at DESC` 排序；`session show <id>` 看完整 metadata
- **env 永远覆盖 config**：CI / 测试场景用 `OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_MODEL=llama3.1` 切本地 LLM 不污染 config；SHANHAI_PROFILE 跨账号切换（work ↔ personal）一行 env 搞定
- **20 新单元测试**（config.test.ts 覆盖 defaultConfig / loadConfig / saveConfig / resolveEffectiveProfile / mergeEnvOverrides / setActiveProfile / upsertProfile / redactApiKey 7 组共 20 用例），全绿；pnpm verify 1345 passed / 5 skipped
- **零 §3.2 边界变更**：CLI 没新增 workspace 依赖；`config.ts` 与 `program.ts` 都在 cli 包内；storage 已在 F-2 加过

#### 负面 / 边界：
- **config show 仍把 apiKey 完整 hash 输出 `****1234`**（保留后 4 位）：如果用户 apiKey 只有 4 位以内，整串被 redact 成 `****`——正确但偶尔不直观
- **`session list` 默认 dataDir = `cwd/.shanhai`**：用户切换工作目录到无 DB 的地方，list 会返空 + hint「先 run 一个」；跨项目追踪要靠 SHANHAI_DATA_DIR 全局化（暂未做）
- **`config init` 在非 TTY 用 readSync 0**：阻塞读直到 EOF；CI pipe（echo | shanhai config init）能 work；真 TTY 下走 readline async——已实测
- **`task list` 仍 skeleton**：task 表 schema 未实现（M5-10）；本卡不连带
- **MCP / 本地 ONNX embedding / semantic indexer 装配 / electron 仍 stub**：本卡不连带

#### 约束：
- 任何 `~/.shanhai/config.json` 写入必须走 `saveConfig`（不要直接 `fs.writeFile`）；schema 校验失败抛错而非静默
- `redactApiKey` 是 CLI 输出唯一允许显示 apiKey 的路径（永远不出完整 key）；secret 永远不写入日志或事件流
- 后续 provider 扩展（Anthropic / Gemini / Ollama native）：改 `ProviderKind` 联合 + `selectProvider` switch case，不动 config schema（baseUrl / apiKey / model 已足够覆盖）
- `task list` 留待 M5-10（task schema）+ M5-13.3（CLI 后续子命令）；本卡不做

## 与 QQ 谱系的关系

- 不引入新 QQ；G-1 是「让 CLI 真日常用」的最后一里，无架构决策触发
- 仍仅剩 **QQ-0002**（`.vscode/extensions.json`，与代码无关）

## 缺口收敛

| 缺口 | 状态 |
|---|---|
| 每次 shell 都要 `export OPENAI_API_KEY` | ✅ G-1 已消（`shanhai config init` 一次性写入 + `OPENAI_API_KEY` env 临时覆盖） |
| `shanhai session list` 是 skeleton 返空数组 | ✅ G-1 已消（真接 `SessionRepository.list(20)`，实测显示 8 个历史 session） |
| `shanhai session show <id>` 不存在 | ✅ G-1 已消（`SessionRepository.getById` + 返回完整 metadata） |
| §4 stub 仍有 3 处（McpBridge / electron / task schema） | McpBridge / electron 仍未动；task schema 待 M5-10 |
| local ONNX embedding + sqlite-vec + semantic_indexer 装配 | 未动 |
| **仅剩 1 项待裁决**：QQ-0002 | 未动 |
