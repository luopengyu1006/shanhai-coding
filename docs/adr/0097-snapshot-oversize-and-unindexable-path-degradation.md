# 0097 — 快照韧性：大文件诚实降级与异常路径自愈

- 状态：已接受（2026-12-06）
- 关联：0017（SnapshotPort 宽版本）、0020（ShadowGit gc 与 SHA 校验）、turn-checkpoint-service / turn-snapshot-store

## 背景

两起真实事件暴露了快照管线的韧性缺陷：

1. **tela 事故（P1）**：`comfyui` 工作区 12/5 14:53 出现一个 `git init` 后零提交的空壳仓库
   `github/tela`（HEAD 指向不存在的分支）。影子仓库的全量 `git add -A --ignore-errors`
   无法解析 gitlink SHA → exit 1 硬错误。写前栅栏按 fail-closed 设计拦截写入
   → 该会话此后 **112 次**写操作全部被 `E_CHECKPOINT_REQUIRED` 阻断，且错误文案
   没有任何「如何脱困」的提示。单个毒路径毒化了整个会话的写能力。
   （修复动作：删除 tela 空壳目录；本 ADR 落地代码层面的根治。）
2. **11GB 工作区的持续成本**：comfyui 工作区 11.4GB，其中 ~2.4GB 未被 ignore 的
   生成产物（114 张 ×19MB PNG、151MB tar.gz、96MB zip、视频）每次变化都全量
   hash 入对象库，影子仓库已涨到 3.08GB。

## 决策

三条规则，全部遵循「**分级 + 如实披露，不做静默排除**」：

### P1 — 无法索引路径的识别与自愈（`TurnSnapshotStore.add`）

`git add` 失败（exit≠0）时，解析 stderr 中「无法索引」的路径特征
（`'<path>' does not have a commit checked out`、`unable to index file '<path>'`），
**排除后用不带 `--ignore-errors` 的严格参数重试一次**：

- 成功 → 快照继续，路径记入 `excluded`（reason=index_error），日志提示修复建议；
- 仍失败 → 抛出含问题路径与修复建议的错误（保留 fail-closed，但可诊断）。

既有「exit=0 但 stderr 命中静默失败特征 → 严格重试」的防护路径同样接入该自愈。
判定是实时进行的，无持久化排除名单：工作区修复后下次捕获自动回归正常跟踪。

### L2 — 大文件阈值降级（默认 100MB，`largeFileThresholdBytes`，0=关闭）

「新增/变更」且超过阈值的文件**不再把内容写入对象库**（保护单次 O(size) 的
全量 hash），但其**路径、大小、原因如实登记**进 `capture().excluded`：

- **未变的旧大文件零成本**（git stat 缓存），不受任何影响；
- **已跟踪文件改到超大**：树中保留最后一次入库的旧版本（回退该轮 =
  恢复旧版本，语义正确），新内容不入库；
- **新产生的超大文件**：不进任何树；
- 排除路径随 post commit 的 `shanhai-meta:` 行（`excluded=<URI 编码 JSON>`）
   落库。树未变化时使用 `forceNew` 强制新建 commit 承载 meta，防止复用父
   commit 导致元信息丢失。

### 回退契约 — 排除路径映射为 conflict（保持当前内容）

`analyzeFiles` 读取覆盖窗口内各轮 meta 的 excluded 集合，这些路径在回退
预检里一律呈现为 `action: 'conflict'`：

- 绝不自动还原/删除**我们手里没有的版本**（无法恢复大文件的新内容，也绝不
  用旧版本静默覆盖；新产生的超大文件不会随回退被静默删除——安全快照同样排除了它，
  自动删除等于无备份的永久丢失）；
- 用户在确认弹窗勾选风险后可强制回退（沿用既有 conflict UI 语义），文件保持
  当前内容；`plan().blockedReason` 会区分「合并冲突」与「超大/异常文件未纳入快照」。

## 语义总结

| 场景 | 捕获 | 回退 |
| --- | --- | --- |
| 大文件未变 | 零成本复用 | 正常恢复 |
| 已跟踪文件改成超大 | 树保留旧版本 | 按旧版本恢复 |
| 新增超大文件（本轮） | 不入树 + meta 登记 | conflict：保持当前内容，用户确认 |
| 嵌套空壳仓库等毒路径 | 自动排除 + 日志建议 | conflict：保持当前内容（内容本来就没进快照） |
| 排除重试仍失败 | fail-closed + 可诊断错误 | 不涉及 |

## 已知边界

- post 捕获**进行中**才新发现的排除路径（理论上 changedPaths 预筛已覆盖）只能记
  日志，无法写入已定型的 commit message；
- 旧快照（无 excluded 字段）解码兼容为空数组；编码兼容旧解码器（未知 token 忽略）；
- meta 读取代价：`analyzeFiles` 对窗口内每轮多一次 `git log -1`（仅毫秒级）。

## 后续（不在本次范围）

L3：跨捕获统计对象来源，识别「持续产出大对象的生成物目录」（如
qwen21/gateway/generated/）并主动建议加入 ignore 清单——治理对象库膨胀的根因。

> AI生成
