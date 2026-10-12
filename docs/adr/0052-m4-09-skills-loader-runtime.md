# ADR-0052 · §19 M4-09 Skills 加载器（runtime 装配层 + IPC + UI 面板）

- 状态：已采纳（2026-10-12）
- 范围：§19 M4-09「`index_symbol` Skills 加载器（builtin / user / project 三源 + front-matter 解析 + 正文章按需）」+ §9.8 全部机制
- 影响包：`packages/plugins` / `packages/contracts` / `packages/desktop` / `apps/renderer`

## 1. 背景

### 1.1 既有实现（v1.57 之前）

`packages/plugins/src/skills-loader.ts` 自 M0-13 起已实现：
- `SkillsLoader` 类（front-matter 解析 + 触发匹配 jaccard + activate / deactivate）
- `SkillsFileSystem` 接口（filesystem 抽象）
- `SlashCommandRegistry` + `DEFAULT_SLASH_COMMANDS`（§14.6 全部 16 个内置命令）

但缺少：
1. **runtime-friendly 薄壳**（Node fs 适配 + 工厂 + catalogView）
2. **desktop 装配链路**（`SkillsLoaderRuntime` 实例化 + 注入到 IPC router）
3. **IPC 通道**（renderer 无法调用）
4. **renderer UI**（用户看不到 catalog、无法手动激活 / 取消激活）

### 1.2 §19 M4-09 验收口径

```
未激活的 skill：catalog 段只含 name + description + whenNotToUse（轻量）
instructions 按需加载（classifier 判定或 /skill-name 触发）
```

### 1.3 关键约束（§0.1 硬规则）

- **§3.2 分层**：`kernel` 不得依赖 `plugins`（plugins 与 retrieval / providers 同层）；`desktop` 是上层装配层，已允许依赖 `plugins`（§19 H-1 / ADR-0028）
- **§0.4 显式失败**：未装配 skillsLoader 时 IPC 必须返 `E_NOT_READY`（向后兼容）
- **§9.5 / §9.8**：`McpBridge` 走 `onAfterBoot` 模式（kernel 不依赖 plugins）；Skills 与 MCP 同型，desktop main.ts 在 runtime 就绪后构造 `SkillsLoaderRuntime`
- **§17.2 / ADR-0031**：错误码 `E_NOT_READY` / `E_BAD_REQUEST` 一致
- **§13.1 IPC envelope**：与 M5-11 / M5-16 / M5-17 / M5-18 同范式（renderer 端不 brand）

## 2. 决策

**方案 a（采纳）**：同型最小面 + caller 注入 + renderer 纯展示。

### 2.1 packages/plugins — 新增 `skills-loader-runtime.ts`

新增 `SkillsLoaderRuntime` 包装层（~200 行）：
- 包 `SkillsLoader`（既有）+ 暴露 runtime-friendly API
- `createNodeSkillsFileSystem()` 默认实现（`node:fs/promises.readdir/readFile`）
- `InMemorySkillsFileSystem` 测试替身（按 path 存 `Record<path, {kind, content}>`）
- `defaultSearchDirs()` 三源根目录（builtin / user / project）
- `makeSkillMd()` 生成 SKILL.md front-matter（测试 fixture 工厂）
- `joinFsKey()` path 归一化 helper
- 6 个方法：`scan / list / catalogForInjection / matchTrigger / activate / isActivated / deactivate / activatedInstructions / buildSkillSlashCommands / catalogView`

§0.4 显式失败：未扫描前所有查询方法返空 / null，不抛。

### 2.2 packages/contracts — 新增 IPC 类型

新增 3 channel + 6 envelope 类型：
- `IpcChannel` 扩：`shanhai.skills.catalog` / `.activate` / `.deactivate`
- `IPC_WHITELIST` 同步
- `SkillCatalogView` / `SkillActivatedView`（与 `skills-loader-runtime` 输出对齐）
- `SkillsCatalogParams` / `SkillsCatalogResult` / `SkillsActivateParams` / `SkillsActivateResult` / `SkillsDeactivateParams` / `SkillsDeactivateResult`

### 2.3 packages/desktop — IpcRouter 加 3 channel

- `RouterOptions.skillsLoader?: SkillsLoaderRuntime`（与 `taskQueue` / `guard` / `history` / `traceRepository` 同型）
- `private readonly skillsLoader` 字段 + constructor 注入
- `needPool` 守门扩 3 条豁免（`skills.*` 不需 session_lock）
- `handle()` switch cases + 3 私有 method：
  - `handleSkillsCatalog`：返 `SkillCatalogView[] + totalCount + activatedCount`；`origin` 参数过滤
  - `handleSkillsActivate`：缺 `name` → `E_BAD_REQUEST`；未找到 → `ok + skill=null`
  - `handleSkillsDeactivate`：缺 `name` → `E_BAD_REQUEST`；返 `deactivated: wasActivated`
- `desktop/src/main/main.ts`：在 `bootstrapRuntime` 之后构造 `SkillsLoaderRuntime({ builtinDir: <dataDir>/skills/builtin, userDir: <dataDir>/skills/user, projectDir: <cwd>/.shanhai/skills })`，`await slr.scan()`，注入 IpcRouter；失败 try/catch 吞（与 MCP `connect()` 内置 try/catch 同型，§9.5 规则 4）
- `packages/desktop/package.json` dependencies 加 `@shanhai/plugins: workspace:*`
- `packages/desktop/tsconfig.json` references 加 `../plugins`
- `scripts/check-boundaries.ts` `ALLOWED_DEPS.desktop` 加 `plugins`

### 2.4 apps/renderer — Skills 目录面板

新增 `apps/renderer/src/app/skills-catalog.tsx`（~250 行，6 个组件）：
- `SkillsOriginFilter`：5 档 tab（all / builtin / user / plugin / mcp_prompt）+ counts
- `SkillRow`：单行展示 origin badge / name / displayName / description / triggers / whenNotToUse / status + 激活/取消激活按钮
- `SkillsCatalogEmpty`：空态文案（origin=all 引导放三源目录，origin=其它 显示 scope）
- `SkillsCatalogPanel`：容器，visible 守门 + stats（total + activated）+ error 展示 + origin 过滤切片

`apps/renderer/src/main.tsx`：
- `AppProps` 加 9 个 optional 字段（`skillsCatalog` / `skillsOriginFilter` / `skillsTotalCount` / `skillsActivatedCount` / `skillsBusy` / `skillsError` / `onChangeSkillsOriginFilter` / `onActivateSkill` / `onDeactivateSkill`）
- `buildSkillsCatalogPanelProps(props)` helper（visible = `onActivateSkill !== undefined`，向后兼容）
- `<SkillsCatalogPanel {...skillsPanelProps} />` 集成

§0.1 硬规则 9：未实现 `/` 输入补全（M4-11 范围）；未实现自动激活（M4-10 范围）；未实现编辑 skill UI。

## 3. 不采纳的备选项

- **b. 在 kernel 内依赖 `@shanhai/plugins`**：违反 §3.2（kernel 不允许依赖 plugins 在 M4-09 之前；skills 是与 plugins 同型的运行时扩展点，不属于 kernel 核心契约）。**不采纳**。
- **c. 把 SkillsLoader 搬到 kernel**：将 skills 提升为 kernel 内核契约，违反 §9.8「Skills 由 plugins 包提供」。**不采纳**。
- **d. 复用 MCP 的 `onAfterBoot` 注入模式**：技术上可行，但 desktop main.ts 必须保持 `runtime.pool` 等就绪后才连 plugins 副作用；skills 是 cold-start 即需要的（catalog 必须早于首个 IPC 请求）。构造直接在 desktop main.ts 顺序路径中（与 `bootstrapRuntime` 同步），失败 try/catch 吞。**部分采纳**——失败降级同型，但生命周期管理更简单。

## 4. 验收

`pnpm verify` 全绿（v1.57 闸门不变）：
- biome 0 errors / 19 warnings（既有，与本卡无关）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest 2128 → 2160 (+32)：
  - plugins `skills-loader-runtime.test.ts` 10 cases
  - desktop `ipc-router.test.ts` 新增 7 cases（+54 → +61）
  - renderer `skills-catalog.test.tsx` 12 cases（+0 → 12）
  - renderer `main.test.tsx` 3 cases（+18 → +21）

实测：
- `SkillsLoaderRuntime.scan()` 三源扫描完成 → `list()` 含全部条目（按 directory order，project > user > builtin 优先级）
- IPC `shanhai.skills.catalog` 返 `{ skills, totalCount, activatedCount }`
- `shanhai.skills.activate` 后 `shanhai.skills.catalog.activatedCount` 增 1
- `shanhai.skills.deactivate` 后 `activatedCount` 减 1
- `shanhai.skills.activate` 不存在 → `ok + skill=null`
- 未注入 `skillsLoader` → 3 channel 全部 `E_NOT_READY`
- renderer `<SkillsCatalogPanel>` 渲染 catalog 行 + 激活/取消激活按钮 + error 透传

## 5. 与 §19 其它卡的关系

- **M4-10 自动激活**（classifier）：占位 `matchTrigger` jaccard 已暴露，classifier 接真是下一张卡（复用 `autoActivate`/`onAfterBoot` 模式）
- **M4-11 斜杠命令系统**：SlashCommandRegistry 已就绪 + `buildSkillSlashCommands()` 转换方法已就绪；handler 路由 + `/` 输入补全是下一张卡
- **§0.5 DoD 第 1 条 verify 守门** ✓

## 6. 后续工作（出本卡范围）

- §0.1 硬规则 9 守门：未实现：
  1. 输入框 `/` 补全 UI（M4-11）
  2. 自动激活 classifier（M4-10）
  3. skill 编辑 UI（M5-22 性能轮范围）
  4. skill markdown 渲染（M6-08 i18n）

## 7. 变更文件

新增：
- `packages/plugins/src/skills-loader-runtime.ts`（runtime 薄壳 ~200 行）
- `packages/plugins/src/skills-loader-runtime.test.ts`（10 cases）
- `apps/renderer/src/app/skills-catalog.tsx`（~250 行）
- `apps/renderer/src/app/skills-catalog.test.tsx`（12 cases）
- `docs/adr/0052-m4-09-skills-loader-runtime.md`

修改：
- `packages/plugins/src/index.ts`（export `skills-loader-runtime`）
- `packages/contracts/src/types/ipc.ts`（+3 channel + 6 envelope）
- `packages/desktop/src/ipc/ipc-router.ts`（+`RouterOptions.skillsLoader` + 3 handler + switch cases）
- `packages/desktop/src/ipc/ipc-router.test.ts`（+7 cases）
- `packages/desktop/src/main/main.ts`（构造 `SkillsLoaderRuntime` + 注入 IpcRouter）
- `packages/desktop/package.json`（+`@shanhai/plugins`）
- `packages/desktop/tsconfig.json`（+`../plugins` reference）
- `apps/renderer/src/main.tsx`（+9 AppProps + `buildSkillsCatalogPanelProps` + 集成）
- `apps/renderer/src/main.test.tsx`（+3 cases）
- `scripts/check-boundaries.ts`（+`desktop.ALLOWED_DEPS.plugins`）
- `SPEC.md §19 M4-09` 勾选 + `§21.4` v1.58 变更行
- `docs/PROGRESS.md` §69 流水