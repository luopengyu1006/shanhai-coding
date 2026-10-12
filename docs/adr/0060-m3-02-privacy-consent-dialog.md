# ADR-0060 — M3-02 v2 续卡：PrivacyConsentDialog + IPC + Desktop 装配

## Status

已采纳（Accepted） · 2026-10-13 · v1.67

## Context

[ADR-0058](0058-m3-02-api-embedding-consent.md)（v1.64）闭合了 §19 M3-02 验收第 5 条「API embedding 首次启用有隐私确认弹窗」的**基础机制层**：

- `packages/storage/src/consent/consent-store.ts`（ConsentStore JSON 持久化 + 原子写 + zod schema）
- `packages/contracts/src/errors/codes.ts` E_EMBEDDING_CONSENT_MISSING 错误码
- `packages/kernel/src/runtime/bootstrap-runtime.ts` `embeddingConsentChecker` 钩子（caller 显式声明 'api' 时检查）

ADR-0058 §0.1 hard rule 9 守门明确留尾：**renderer dialog（`PrivacyConsentDialog`）/ IPC `shanhai.embedding.consent.{check,grant,revoke}` 通道 / desktop 装配** 全部 v2 后续卡。

本卡（v1.67 / ADR-0060）按 §0.1 hard rule 9「做窄」闭合装配层全链：renderer 弹窗 + 3 IPC 通道 + desktop 装配一次性打通，让 caller（store / electron preload）只要 IPC 调 3 通道 + 把 embeddingConsent 数据喂进 `<App />` 即完成隐私弹窗闭环。

## Decision

### 1. contracts（包 `packages/contracts`）

`packages/contracts/src/types/ipc.ts`：

- `IpcChannel` union 新增 3 通道：
  - `'shanhai.embedding.consent.check'`
  - `'shanhai.embedding.consent.grant'`
  - `'shanhai.embedding.consent.revoke'`
- `IPC_WHITELIST` 同步加入 3 通道
- 新增 envelope 类型（与 storage 包 `ConsentRecord` 字段一一对应；§3.2 跨层不导 storage 类型）：
  - `EmbeddingConsentCheckParams` / `EmbeddingConsentCheckResult`（含 `granted` + `record: ConsentRecord | null` + `asOfIsoTimestamp`）
  - `EmbeddingConsentGrantParams` / `EmbeddingConsentGrantResult`（含 `endpoint: string | null` + `purpose: string | null` + 可选 `grantedAt`）
  - `EmbeddingConsentRevokeParams` / `EmbeddingConsentRevokeResult`
  - `ConsentRecord` 类型（granted/grantedAt/endpoint/purpose 全 nullable 字段）

### 2. desktop（包 `packages/desktop`）

`packages/desktop/src/ipc/ipc-router.ts`：

- `RouterOptions` 新增 optional 字段 `dataDir?: string`（向后兼容；未注入时 3 channel 返 E_NOT_READY）
- `needPool` 豁免列表加入 3 channel（直读 `dataDir/consent.json`，不需 pool）
- `switch` 加 3 case 分发到 `private handleEmbeddingConsent{Check,Grant,Revoke}()`
- `private readonly dataDir` 字段记录；构造时 `this.dataDir = opts.dataDir`
- 三个私有 method 直接调 `@shanhai/storage` 的 `readConsent` / `writeConsent` / `revokeConsent` / `hasApiEmbeddingConsent`（§3.2 分层：desktop 可依赖 storage，scripts/check-boundaries.ts ALLOWED_DEPS 已登记）
- **grant 写后立即调 `hasApiEmbeddingConsent` 同步校验**避免 schema 漂移（§0.10 守门）

`packages/desktop/src/main/main.ts`：

- `new IpcRouter({...})` 注入 `dataDir: opts.dataDir`（与 v1.65 / ADR-0059 一致的可选字段注入模式）

### 3. renderer（apps/renderer）

`apps/renderer/src/app/embedding-consent-dialog.tsx` NEW ~155 行：

- `PrivacyConsentDialog` 纯展示组件（§0.1 hard rule 9 — 副作用全部走 caller 回调）
- props：`visible` / `reason?` / `endpoint?` / `purpose?` / `busy?` / `onAgree?` / `onDecline?` / `onLearnMore?` / `title?` / `description?`
- 6 个 data-* 属性暴露：`data-visible` / `data-busy` / `data-endpoint` / `data-purpose` / `data-reason` / `data-action`（含 `data-testid`）—— 便于 jsdom 单测 + 未来 e2e 选择器
- a11y：`role="dialog"` + `aria-modal="true"` + `aria-labelledby="privacy-consent-dialog-title"` + `aria-describedby="privacy-consent-dialog-description"`
- endpoint / purpose 段可空（caller 不传则不渲染）
- i18n 钩子：`title` / `description` 自定义覆盖默认中文
- 内部抽 5 个 helper（`renderConsentDialogNodes` / `renderEndpoint` / `renderPurpose` / `renderReason` / `renderActions`）让主函数 complexity 17 → ≤15

`apps/renderer/src/main.tsx`：

- `AppProps.embeddingConsent?` 完整结构：`{granted, record, busy, error, dismissed, revokeOnDecline?}`
- `AppProps` 加 3 个 optional 回调：`onAgreeEmbeddingConsent?` / `onDeclineEmbeddingConsent?` / `onLearnMoreEmbeddingConsent?`
- `isPrivacyConsentDialogVisible(props)` 判定挂起条件：
  1. `typeof props.onAgreeEmbeddingConsent !== 'function'` → 不挂（向后兼容：caller 未接 consent store 直接不挂）
  2. `!props.embeddingConsent` → 不挂
  3. `props.embeddingConsent.granted === true` → 不挂（已授权）
  4. `props.embeddingConsent.dismissed === true` → 不挂（用户已 dismiss）
  5. `props.channelStatus?.embeddingKind === 'api'` → 挂（用户在 api 模式 + 未授权 + 未 dismiss）
- `buildConsentDialogNode(props)` 抽 helper 让 App 主函数 complexity 22 → ≤15
- `<PrivacyConsentDialog {...} />` 节点挂 PermissionDialog 之后

### 4. 测试

`apps/renderer/src/app/embedding-consent-dialog.test.tsx` NEW 8 cases：

1. visible=false → 不渲染
2. visible=true + 最小 props → 渲染 dialog + 三按钮 + 默认文本
3. endpoint / purpose 透传 → data-endpoint / data-purpose + 端点 / 用途段
4. reason 非空 → 渲染 reason 段 + data-reason
5. busy=true → 所有按钮 disabled + data-busy="true"
6. onLearnMore 缺失 → 第三个按钮不渲染
7. a11y 属性：role=dialog + aria-modal + aria-labelledby/describedby
8. i18n 钩子：title / description 自定义覆盖默认

`apps/renderer/src/main.test.tsx` NEW 5 cases（`§19 M3-02 v2 / ADR-0060 — PrivacyConsentDialog 装配` describe）：

1. 向后兼容：未注入 onAgreeEmbeddingConsent → 不挂 dialog（即便其他条件都满足）
2. 挂起条件 1/3：embeddingKind != 'api' → 不挂 dialog（即便 granted=false）
3. 挂起条件 2/3：granted=true → 不挂 dialog（即便 embeddingKind=api）
4. 挂起条件 3/3：dismissed=true → 不挂 dialog
5. 满足所有条件 → 挂 dialog + reason 透传 + 三按钮 + endpoint/purpose 透传

### 5. 守门

- **§0.1 hard rule 9 最小面**：单卡做窄，仅闭合 v1.64 守门留尾三件（renderer dialog + IPC + desktop 装配），不波及 caller 接线 / config schema 扩口 / learnMore 外部文档实现 / dismissed caller 维护
- **§3.2 分层**：
  - renderer 仅依赖 `@shanhai/contracts`（不引 storage / kernel / desktop）
  - desktop 数据流 `IPC ↔ @shanhai/storage` 不跨层
  - consent-store 在 storage 包；kernel / cli / desktop 都可依赖 storage
- **§15.5 隐私断言**：renderer 弹窗明示「API Embedding 会把你输入的文本和检索语料发送到你所选模型的第三方服务（OpenAI / Cohere 等）」+ 用户必须显式同意
- **§0.10 守门**：grant 写后立即调 `hasApiEmbeddingConsent` 同步校验，避免 schema 漂移导致 granted=true 实际无文件
- **§0.4 显式失败**：未注入 dataDir / schema 非法 都返 E_INTERNAL / E_NOT_READY，不静默退化

### 6. 验证

- `pnpm typecheck` 14 workspace 0 错
- `pnpm exec biome check --no-errors-on-unmatched .` 0 errors（39 warnings 与本卡无关）
- `pnpm exec vitest run` 152 files / **2207 passed** / 20 skipped / 2 todo / 0 failed
- 净 +13 cases 相对 v1.66 2207：dialog 8 + 集成 5

## Consequences

### 正向

- **M3-02 卡片完全勾选**：v1.64 基础机制层 + v1.67 装配层双闭合 → §19 卡片 143 → 144
- **caller 接线只需 3 IPC 调用 + 数据喂入**：store / electron preload 现在只要 IPC 调 `shanhai.embedding.consent.{check,grant,revoke}` 并把 `embeddingConsent` 数据喂进 `<App />` 即可完成隐私弹窗闭环
- **§3.2 分层实证**：renderer 不引 storage（仅引 contracts 类型）；desktop main.ts 数据流 `IPC ↔ storage/src/consent` 不跨层；consent-store 五件套 schema 漂移由 grant 后同步校验守护

### 负向 / 待做

- **caller（store / electron preload）接线 embeddingConsent 数据源**：v2 留（与 settings panel 一起做）
- **`packages/config/src/schema.ts` 加 `embedding.consent` 字段**：v2 留 config 扩口
- **learnMore 按钮「打开外部文档」实现**：v1 仅占位
- **dismissed 状态由 caller 维护**：caller 决定「不再提示」语义

### 中性

- 与 v1.64 / ADR-0058 consent-store 五件套契约不变（caller 现在可直接调 read/write/revoke 三 IPC 函数）
- 与 v1.65 / ADR-0059 electron-builder 三平台打包配置无冲突（dialog 不影响 build 配置）

## 参考

- SPEC §15.5 隐私断言（API embedding 首次启用有隐私确认弹窗）
- SPEC §19 M3-02 卡片（双层闭合 —— v1.64 基础 + v1.67 装配）
- SPEC §3.2 分层（renderer 不依赖 storage）
- SPEC §0.1 hard rule 9（纯展示 / 副作用走 caller 回调）
- SPEC §0.4 显式失败 / §0.10 守门
- [ADR-0058](0058-m3-02-api-embedding-consent.md)（v1.64 基础机制层）
- [ADR-0056](0056-m3-01-channel-status.md)（v1.62 channel-status 模式参考）
- [ADR-0059](0059-m6-01-electron-builder-config.md)（v1.65 desktop 装配模式参考）
- PROGRESS §77