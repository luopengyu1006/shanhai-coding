# ADR-0058 · §19 M3-02 API embedding 隐私确认机制（v1.64 / P1-A 基础机制层）

- 状态：已采纳（2026-10-13）
- 范围：§19 M3-02 验收第 5 条「API embedding 首次启用有隐私确认弹窗」的基础机制层（kernel + storage + contracts）；renderer dialog / desktop IPC / 桌面装配留 v2 后续卡。
- 影响包：`packages/contracts` / `packages/storage` / `packages/kernel`

## 1. 背景

### 1.1 既有实现（v1.63 之前）

v1.62 / ADR-0056 留尾「API embedding 隐私确认弹窗」P1-A 收口。v1.63 / ADR-0057 / PROGRESS §73 §0.1 hard rule 9 守门里登记：

> ②API embedding 隐私确认弹窗（P1-A 范围，与 API embedding 真装配绑定）

§19 M3-02 验收第 5 条原文：
> 本地 embedding 断网可用；API embedding 首次启用有隐私确认弹窗

§15.5 隐私断言第 5 条：
> API embedding 首次启用有隐私确认弹窗

### 1.2 §19 M3-02 验收口径

```
M3-02 Embedding 双通道（§5.6 / ADR-0005）...
· providers · M1-01 · §5.6.2 四项前缀单测全过（含 embedding.prefix_violation 恒为 0）；
超长输入二次切分不静默截断；维度不匹配时退化词法+语法且 UI/CLI 提示重建；
零填充/截断/混用/静默重建四种禁止行为有负向测试拦截
```

第 5 条「API embedding 首次启用有隐私确认弹窗」直接对应。

### 1.3 关键约束（§0.1 硬规则）

- **§3.2 分层**：consent-store 在 storage 包；kernel / cli / desktop 都可依赖 storage
- **§0.4 显式失败**：caller 显式声明 `embeddingBackendKind='api'` 但 consentChecker 返 false → 抛 `EmbeddingConsentMissingError`（§0.4 显式失败不静默）
- **§0.1 hard rule 5 严格类型**：`ConsentRecord` / `EmbeddingConsentKind` / zod schema 严格校验
- **§0.1 hard rule 9 不超出本卡**：renderer dialog / IPC 通道 / 桌面装配全部留 v2 后续卡；本卡只落「基础机制层」让 caller 现在能调 `writeConsent(dataDir, record)` 模拟用户确认
- **§3.5 白名单**：zod 是 §3.5 白名单依赖（contracts 已用，storage 现加 zod@^3.23.8）

## 2. 决策

**方案 a（采纳）**：分层落地 — contracts 加错误码 + storage 加 consent-store JSON 持久化 + kernel 加 bootstrapRuntime 钩子。

### 2.1 `packages/contracts/src/errors/`（MODIFIED）

- `codes.ts` 加 `'E_EMBEDDING_CONSENT_MISSING'`
- `shanhai-error.ts` 加 `EmbeddingConsentMissingError`（retryable=false，userMessage="API embedding 首次启用需要用户确认隐私"）

### 2.2 `packages/storage/src/consent/consent-store.ts`（NEW ~145 行）

- `ConsentRecord` 类型：granted / grantedAt / endpoint / purpose
- `ConsentFileV1` schema：version=1 + consents: Record<string, ConsentRecord>
- zod schema 严格校验（`consentRecordSchema` / `consentFileV1Schema`）
- `resolveConsentPath(dataDir)` — `<dataDir>/embeddings/consent.json`
- `readConsent(dataDir)`：
  - 文件不存在 → 返 `{ version: 1, consents: {} }`
  - JSON.parse 失败 → 抛错（§5.6.4 / §15.5「不静默修复」）
  - schema 校验失败 → 抛错
- `writeConsent(dataDir, record, kind?)` — 原子写（tmp + rename），拒绝覆盖非法 schema
- `revokeConsent(dataDir, kind?)` — 撤销某 kind 的 consent；其他 kind 保留
- `hasApiEmbeddingConsent(dataDir)` — §0.10 守门；granted=false 也视同未授权；非法 schema → false 不抛错

### 2.3 `packages/storage/src/index.ts`（MODIFIED）

`export * from './consent/consent-store.ts';` — 让 kernel / cli / desktop 共享 consent-store API

### 2.4 `packages/storage/package.json`（MODIFIED）

`zod: ^3.23.8` 加入 dependencies（§3.5 白名单）

### 2.5 `packages/kernel/src/runtime/bootstrap-runtime.ts`（MODIFIED）

- `RuntimeBootstrapOptions` 加 2 optional 字段：
  - `embeddingBackendKind?: 'api' | 'local-onnx' | 'mock'` — caller 显式声明用哪种
  - `embeddingConsentChecker?: (dataDir: string) => Promise<boolean>` — consent 检查钩子
- `bootstrapRuntime` 主函数入口加 consent 检查：
  ```ts
  const embeddingBackendKind = opts.embeddingBackendKind ?? (opts.forceMockEmbedding ? 'mock' : 'local-onnx');
  if (embeddingBackendKind === 'api' && opts.embeddingConsentChecker) {
    const granted = await opts.embeddingConsentChecker(opts.dataDir);
    if (!granted) throw new EmbeddingConsentMissingError({ ... });
  }
  ```
- 缺省行为：caller 不传 `embeddingBackendKind` → 'local-onnx'；不传 `embeddingConsentChecker` → 不检查（向后兼容，§0.4 caller 显式失败的责任）

### 2.6 测试覆盖（16 cases）

**storage**（`packages/storage/src/consent/consent-store.test.ts` NEW 12 cases）：
1. 文件不存在 → readConsent 返 `{ version: 1, consents: {} }`
2. JSON.parse 失败 → 抛错（§5.6.4 / §15.5「不静默修复」）
3. schema 不匹配（version=2 未知）→ 抛错
4. writeConsent 后 readConsent 可见 + 文件落盘（不留 .tmp 残留）
5. 拒绝覆盖非法 schema 文件（§5.6.4「不静默修复」）
6. 多次写不同 kind 不互相覆盖；同 kind 写覆盖
7. revokeConsent 删除某 kind；其他 kind 保留
8. revoke 不存在的 kind → noop
9-12. hasApiEmbeddingConsent 4 场景：无记录 / granted=true / granted=false / 非法 schema

**kernel**（`packages/kernel/src/runtime-bootstrap.test.ts` NEW 4 cases）：
1. embeddingBackendKind=api + consentChecker=false → 抛 `EmbeddingConsentMissingError`
2. embeddingBackendKind=api + consentChecker=true → bootstrap 成功
3. embeddingBackendKind=local-onnx + 无 consentChecker → 不抛（向后兼容）
4. embeddingBackendKind=api + 缺 consentChecker → 不抛（caller 责任）

## 3. 不采纳的备选项

- **b. consent-store 放 kernel 包**：违反 §3.2「kernel 是 runtime 装配入口，不直接持持久化 I/O」；consent-store 是数据持久化层，应归 storage 包。**不采纳**。
- **c. 把 consent 写成 SQLite 单独表**：consent 是小数据 + 单次读；JSON 文件更简单（与 secret-store 同型）。**不采纳**。
- **d. 强校验 consent 缺失时阻塞 CLI 启动**：CLI 当前不传 embeddingBackendKind → 缺省 local-onnx → 不检查；强制阻塞会破坏 CLI 路径。**不采纳**。
- **e. 在 renderer dialog 一起做**：scope 蔓延；P1-A 范围仅限「基础机制层」。**不采纳**。
- **f. consent 撤销走 §11.2 权限审批流程**：consent 是 §15.5 隐私维度，与 §11.2 工具权限正交。**不采纳**。

## 4. 验收

`pnpm verify` 全绿（v1.64 闸门）：
- biome 0 errors / 40 warnings（既有 +1 zod dependency；与本卡无关）
- check:boundaries 0
- ci:guard 通过
- typecheck 14 workspace 0 错
- vitest **151 files / 2194 passed** / 20 skipped / 2 todo / 0 failed（净 +16 cases 相对 v1.63 2178：storage +12 / kernel +4）

实测：
- `bootstrapRuntime({ forceMockEmbedding: true, embeddingBackendKind: 'api', embeddingConsentChecker: async () => false })` → 抛 `EmbeddingConsentMissingError`，message 含「user consent」+ details.dataDir + details.backendKind
- `bootstrapRuntime({ embeddingBackendKind: 'api', embeddingConsentChecker: async () => true })` → bootstrap 成功
- `writeConsent(dataDir, { granted: true, grantedAt: '2026-10-13', endpoint: 'https://api.openai.com/v1/embeddings', purpose: 'semantic-search' })` → 落盘到 `<dataDir>/embeddings/consent.json`
- `hasApiEmbeddingConsent(dataDir)` 读回返 true
- 文件 schema 非法（version=2）→ readConsent 抛错

## 5. 与 §19 其它卡的关系

- **P1-A 后续卡（renderer dialog）**：v2 留 — PrivacyConsentDialog 组件（apps/renderer）+ IPC `shanhai.embedding.consent.{check, grant, revoke}` 通道 + desktop main.ts 装配
- **M3-02 验收第 5 条**：本卡闭合「基础机制层」；renderer dialog 卡闭合「用户面」
- **§5.6 / §15.5**：consent 检查与 `§15.5 第 5 条 API embedding 首次启用隐私确认弹窗`直接对接
- **§6.8 熔断 / §9.7 钩子**：consent 与这些正交（consent 是出站前门；熔断是出站后超阈值）

## 6. 后续工作（出本卡范围）

- v2 renderer dialog：`apps/renderer/src/app/embedding-consent-dialog.tsx` 纯展示组件
- v2 IPC envelope：`shanhai.embedding.consent.{check, grant, revoke}` 3 channel
- v2 desktop 装配：`packages/desktop/src/main/main.ts` 在 bootstrapRuntime 之前调 `writeConsent()` 模拟用户确认（用户点 dialog 按钮 → 触发 grant handler）
- v2 config schema 集成：`packages/config/src/schema.ts` 加 `embedding.consent` 字段（v2，留 config 扩口）

## 7. 变更文件

新增：
- `packages/storage/src/consent/consent-store.ts`（~145 行）
- `packages/storage/src/consent/consent-store.test.ts`（12 cases）
- `docs/adr/0058-m3-02-api-embedding-consent.md`

修改：
- `packages/contracts/src/errors/codes.ts`（+`E_EMBEDDING_CONSENT_MISSING`）
- `packages/contracts/src/errors/shanhai-error.ts`（+`EmbeddingConsentMissingError`）
- `packages/storage/src/index.ts`（+export consent-store）
- `packages/storage/package.json`（+zod@^3.23.8 依赖）
- `packages/kernel/src/runtime/bootstrap-runtime.ts`（+2 optional 字段 + consent 检查入口）
- `packages/kernel/src/runtime-bootstrap.test.ts`（+4 cases）
- SPEC.md §19 M3-02 注释追加 v1.64 段（待 P1-A 后续）
- docs/PROGRESS.md §74 流水（待 P1-A 后续）
