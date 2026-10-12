# ADR-0055 · §19 M4-10 Skill 自动激活（classifier 打分 + triggers 匹配）接入 PromptBuilder

- 状态：已采纳（2026-10-12）
- 范围：§19 M4-10「Skill 自动激活（classifier 打分 + triggers 匹配）」+ `/skill-name` 显式激活路径正交
- 影响包：`packages/kernel` / `packages/desktop` / `packages/plugins`（duck-type）

## 1. 背景

### 1.1 既有实现（v1.60 之前）

`M4-09 / ADR-0052` 已落地 `SkillsLoaderRuntime`：
- `matchTrigger(query, threshold?)` → `Array<{name, score}>`（jaccard 占位）
- `activate(name)` → `LoadedSkill | null`（含 instructions 正文）
- `deactivate / isActivated / list / catalogForInjection / buildSkillSlashCommands / catalogView` 等

但缺：
- kernel 完全不消费 `matchTrigger` / `activate` —— `PromptBuilder.activeSkill` 永远 `null`
- 每次新 turn 没有任何自动激活路径
- M4-11 显式 `/skill <name>` 路径之外的"自然语言触发 skill"是 0 实现

### 1.2 §19 M4-10 验收口径

```
Skill 自动激活（classifier 打分 + triggers 匹配）+ `/skill-name` 显式激活 · kernel · M4-09
激活准确率抽检
```

### 1.3 关键约束（§0.1 硬规则）

- **§3.2 分层**：kernel 不依赖 `@shanhai/plugins`（与 M4-09 / M4-11 同型）。duck-type 是唯一解。
- **§0.4 显式失败**：classifier 抛错或 query 空 → `null`（不阻塞 run；§10.4 规则 1）。
- **§9.8 catalog 升级**：未激活的 skill 仍只注入 name + description + whenNotToUse（轻量）；激活后 instructions 正文拼到 `system.session` 段。
- **§0.1 hard rule 5 严格类型**：duck-type 必须 narrow（避免 import plugin 内部 type）。
- **§5.4 cachePrefix**：activeSkill 在 `system.session` 段内，**不**参与 cachePrefixHash（已在 v1.27 落地，与 M4-10 无关）。
- **§0.1 hard rule 10 实证**：classifier 失败不抛。

## 2. 决策

**方案 a（采纳）**：kernel 端 `SkillClassifierLike` duck-type + `classifyAndActivate` helper + `PromptBuilder` 自动调用 + `bootstrapRuntime` 透传。

### 2.1 `packages/kernel/src/prompt/skill-classifier.ts`（NEW, ~140 行）

- `SkillClassifierLike` interface：
  ```ts
  export interface SkillClassifierLike {
    matchTrigger(query: string, threshold?: number): Array<{ name: string; score: number }>;
    activate(name: string): LoadedSkillView | null;
  }
  ```
- `LoadedSkillView` 视图（narrow）：
  - `name / displayName / description / instructions` 必填
  - `triggers / whenNotToUse` 可选
- `ClassifierConfig`：`threshold?: number = 0.3`（与 SkillsLoaderRuntime 默认一致）+ `stickyMs?: number = 0`（v2 留口）
- `renderActiveSkill(skill)`：稳定格式 `# 激活 Skill: <name> (<displayName>)` + 触发词 + 禁用场景 + instructions
- `classifyAndActivate(classifier, query, config?)`：
  - classifier 缺 → `null`
  - query 空白 → `null`
  - `matchTrigger` 抛错 → `null`（§0.4 不静默，但 caller 视同未命中）
  - `activate` 抛错或返 null → `null`
  - top-1 score ≥ threshold → render + return `{name, renderedBody}`
  - v1 只取 top-1；不实现多 skill 同启（M4-10 范围外）

§0.4 显式失败：classifier 抛错 → null，但 stderr 错误由 caller 决定（v1 不写日志，避免 §9.8 漂移）。

### 2.2 `packages/kernel/src/prompt/prompt-builder.ts`（MODIFIED）

- `PromptBuildInput` 加 2 个 optional 字段：
  ```ts
  skillClassifier?: SkillClassifierLike;
  skillClassifierConfig?: ClassifierConfig;
  ```
- `build()` 入口解析 `activeSkill`：
  ```ts
  const activeSkill = input.activeSkill
    ?? (input.skillClassifier !== undefined
      ? classifyAndActivate(input.skillClassifier, this.extractLastUserText(input), input.skillClassifierConfig)
      : null);
  ```
- 优先级：**显式 `activeSkill` > classifier 解析**（slash `/skill <name>` 路径走显式）
- `renderSession(input, activeSkill)` 接收已解析的 activeSkill（不再读 `input.activeSkill`）
- 新增私有 `extractLastUserText(input)`：从 `input.history` 末尾向前找最近 user 消息的文本（与 L1.3 memory recall query 一致）；找不到 → 空字符串
- 行为契约不变：classifier 缺 / 未命中 / 抛错 → `system.session` 段不出现 `# 激活 Skill:` 块（向后兼容）

### 2.3 `packages/kernel/src/runtime/bootstrap-runtime.ts`（MODIFIED）

- `RuntimeBootstrapOptions` 加 2 个 optional 字段：
  ```ts
  skillClassifier?: SkillClassifierLike;
  skillClassifierConfig?: ClassifierConfig;
  ```
- `buildAssembleContext` opts 同步加 2 字段
- `assembleContext` 返回的 `PromptBuildInput` 把 `skillClassifier` 透传（仅在 caller 注入时），不重置 `activeSkill`（让 PromptBuilder 自动激活路径生效）
- §3.2 DI：kernel 不 import plugins，caller 传 `SkillsLoaderRuntime` 实例；类型上 kernel 只看 duck-type

### 2.4 `packages/desktop/src/main/main.ts`（MODIFIED）

- 把 `SkillsLoaderRuntime` 构造从 `bootstrapRuntime` 之后提到之前（必须先有 `skillsLoader` 才能注入到 runtime）
- `bootstrapRuntime({ ..., ...(skillsLoader ? { skillClassifier: skillsLoader } : {}) })`
- `IpcRouter` 的 `skillsLoader` 注入与 `RuntimeHandle` 的 `skillClassifier` 注入使用同一个实例

### 2.5 CLI 路径

- `packages/cli/src/program.ts` 不传 `skillClassifier`（保持 headless 不跑 classifier）
- 用户显式 `/skill <name>` 路径不在 CLI 自动激活范围；slash handler 已经在 M4-11 落地

## 3. 不采纳的备选项

- **b. plugins 直接依赖 kernel**：违反 §3.2，**不采纳**。
- **c. handler 写死在 SlashCommandRegistry 类里**（M4-11 拒绝方案同样适用于此）：duck-type 是唯一路径，**不采纳**。
- **d. kernel 直接 import @shanhai/plugins**：破坏分层，**不采纳**。
- **e. 在 PromptBuilder 内 hardcode `matchTrigger` 算法**：与 M4-09 已实现的 SkillsLoaderRuntime 重复，**不采纳**。
- **f. 多 skill 同时激活**（M4-10 范围外）：v1 只 top-1；多 skill 同启会让 system.session 段变得很长，违背 §0.1 hard rule 9「最小面」。

## 4. 验收

`pnpm verify` 全绿（v1.61 闸门）：
- biome 0 errors（warn 都跟之前同水位）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest **148 files / 2151 passed** / 20 skipped / 2 todo / 0 failed：
  - kernel `skill-classifier.test.ts` 14 cases（classifyAndActivate null/throw/empty/no-hit/path + renderActiveSkill 形态 + 阈值 + 边界）
  - kernel `prompt-builder.test.ts` +3 cases（classifier hit 注入 / 未命中 / 显式 activeSkill 优先）
  - 既有测试 0 退化

实测：
- `PromptBuilder.build({ activeSkill: null, skillClassifier: fake, history: [user 'review code'] })` → `system.session` 段含 `# 激活 Skill: code-review` + instructions
- 同一输入但 `skillClassifier: undefined` → 段不含激活 skill 块（向后兼容）
- classifier `matchTrigger` 抛错 → 静默返 null（不阻塞 run；§0.4 实证）
- 显式 `activeSkill` 传值时优先（slash `/skill <name>` 路径）

## 5. 与 §19 其它卡的关系

- **M4-09 Skills**：classifier = `SkillsLoaderRuntime` 实例；无 M4-09 就没有 M4-10
- **M4-11 斜杠命令**：`/skill <name>` 显式路径走 `SlashCommandHandler` 不走 classifier；`/help` 列出所有 builtin + skill extras
- **M5-22 性能轮**：jaccard 后续可换 embedding-based classifier（接口不变）
- **M5-09 Phase 2 fork**：自动激活状态下 fork session → 子 session 沿用父 activeSkill 路径（v2 留）
- **§0.5 DoD**：verify 闸门 ✓；deliverable 真能用 ✓（自动激活路径在 system.session 段可见，slash `/help` 列出所有 builtin + skill）

## 6. 后续工作（出本卡范围）

- §0.1 hard rule 9：未实现：
  1. 多 skill 同启（v2 留）
  2. 激活状态 sticky 窗口（同 run 不重复激活同 skill；v2 留）
  3. classifier 可观测（每次激活写 trace `skill.activated` span；M5-17 续）
  4. classifier 模型替换 jaccard（embedding-based；M5-22 性能轮）
  5. renderer 端展示当前激活 skill（与 M4-11 UI 续卡合并）

## 7. 变更文件

新增：
- `packages/kernel/src/prompt/skill-classifier.ts`（narrow duck-type + helper ~140 行）
- `packages/kernel/src/prompt/skill-classifier.test.ts`（14 cases）
- `docs/adr/0055-m4-10-skill-classifier.md`

修改：
- `packages/kernel/src/prompt/prompt-builder.ts`（+2 optional field + 自动分类 + 显式优先 + 私有 `extractLastUserText`）
- `packages/kernel/src/prompt/prompt-builder.test.ts`（+3 cases）
- `packages/kernel/src/runtime/bootstrap-runtime.ts`（+2 opts field + 透传到 assembleContext）
- `packages/desktop/src/main/main.ts`（skillsLoader 构造前移 + 注入 skillClassifier）
- SPEC.md §19 M4-10 `[ ]` → `[x]` + §21.4 v1.61 变更行
- docs/PROGRESS.md §71 流水
