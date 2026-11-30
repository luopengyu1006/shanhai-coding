# 会话卡顿治理与历史知识化 —— 技术设计方案

> 状态：待评审
> 数据基线：`C:\Users\69551\AppData\Roaming\@shanhai\desktop\shanhai.db`（429 MB，2026-11-27 实测）
> 关联实现在：`packages/storage`、`packages/kernel`、`packages/desktop`、`apps/renderer`

---

## 0. 结论先行

两个原始想法方向正确，但**顺序要调整**，且"会话转知识库后不再展示"必须做成**可逆归档**而非删除。

实测数据推翻了两个初始假设：

| 假设 | 实测结论 |
|---|---|
| "会话数量太多" | ❸ 只有 **103 个会话**，侧栏 200 条上限根本没触及。数量不是原因。 |
| "前端渲染是瓶颈" | ❸ 真正瓶颈是**回放时把整条事件流全量解析+投影**，不是 DOM 数量。 |
| "200M 是聊天内容" | ❸ **134.98 MB 是 `tool.call.completed` 的工具输出**，其中最大单条 **27.92 MB**，且全部是 `inline` 未外部化。 |

---

## 1. 实测基线（只读诊断，脚本见 `tmp/diag2.mjs`）

### 1.1 事件表按类型分布

| type | 条数 | 合计体积 | 单条最大 |
|---|---:|---:|---:|
| `tool.call.completed` | 23,083 | **134.98 MB** | **27.92 MB** |
| `message.appended` | 17,119 | 51.11 MB | 107.1 KB |
| `tool.call.requested` | 23,083 | 14.82 MB | 42.6 KB |
| `run.completed` | 526 | 328.2 KB | 659 B |
| `todo.updated` | 210 | 222.9 KB | 2.4 KB |
| `run.started` | 525 | 77.5 KB | 175 B |
| 其余 | ~130 | <15 KB | — |
| **合计** | **64,635** | **≈201 MB** | |

### 1.2 会话体积 Top 8

| session_id | 事件数 | 体积 |
|---|---:|---:|
| `s-mwq4sx2z-q86l6v` | 2,107 | 36.94 MB |
| `s-mwfphi4z-6gd260` | 634 | 28.74 MB |
| `s-mwyam2hs-n7ulj8` | 5,158 | 11.19 MB |
| `s-mwvi0eb4-8sbrm6` | 3,302 | 9.07 MB |
| `s-mwwx0yaw-jk7f9x` | 4,949 | 7.90 MB |
| `s-mwxavmow-7xhn8g` | 4,110 | 6.90 MB |
| `s-mwvsg13y-rwsqio` | 3,214 | 5.87 MB |
| `s-mwudm2jd-1b2bu7` | 3,736 | 5.39 MB |

> 34 个会话贡献了绝大部分体积；其余 69 个都在 3 MB 以下。**典型的"少数热点"分布，对定向治理极其有利。**

### 1.3 大 payload 样本（证明未外部化）

```
[tool.call.completed] s-mwfphi4z-6gd260 seq=364  27.92 MB
  {"at":"2026-11-14T04:11:59.868Z","durationMs":229,"isError":false,
   "result":{"kind":"inline","text":"{\"content...
```

`result.kind` 是 **`inline`** —— 说明 `artifact.inlineThreshold: 8KB` 的外部化机制**没有作用在这批历史数据上**（该机制是后加的，历史数据仍是全量内联）。

**另外**：`s-mwq4sx2z-q86l6v` 的 seq=1683 与 seq=1846 是两条 **15.40 MB 的完全相同 payload**，属于重复存储 —— 按 `sha256` 去重可额外省一份。

### 1.4 其它表

| 表 | 行数 | 备注 |
|---|---:|---|
| `trace` | 78,712 | 占库体积的另一半，与 UI 无关 |
| `usage_record` | 32,642 | 费用统计，不可删 |
| `session_event` | 64,635 | 见上 |
| `session` | 103 | 全部 `idle` |
| `artifact` | — | 表存在，已有外部化链路 |

---

## 2. 根因分析（代码级）

### 2.1 回放路径是全量的

`apps/renderer/src/hooks/useShanhaiActions.ts:1726` `loadAndSeedSession()`：

```ts
for (let page = 0; page < MAX_PAGES; page += 1) {   // MAX_PAGES = 50
  const r = await loadOnePage(store, api, sessionId, cursor);  // PAGE_LIMIT = 200
  ...
}
```

切到会话时 `fromSeq = 0`，**从第一条事件开始全量拉**，最多 50 页 × 200 条 = 10,000 条，然后：

- 每条 `payload` 都 `JSON.parse`
- 每条都 dispatch 进 zustand reducer，重建 `messagesBySession` / `runsBySession`

对 27.92 MB 的单条 payload，光是 `JSON.parse` 就是几十到上百毫秒级，加上 IPC 序列化传输，累积到秒级卡顿。

### 2.2 写入路径有冗余事务

`packages/storage/src/repos/event-store.ts:45`：

```ts
const nextSeq = this.db.transaction((): number => {
  const last = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM session_event WHERE session_id = ?')...
  ...
})();
```

每条事件两次事务往返，且 `session.last_event_seq` 列已经存在却没用上。

### 2.3 外部化链路存在缺口（★ 阻塞项）

| 位置 | 现状 |
|---|---|
| `artifact-store.ts:134` | `externalized = bytes > inlineThreshold \|\| lines > 200` —— 写入侧逻辑正确 |
| `session-store.ts:1042` | renderer 对 `externalized` 只渲染 `[externalized] ${preview}`，`resultFull` 拿不到原文 |
| `ipc-router.ts:756` | **`shanhai.artifact.read` 是占位符，直接返回 `E_NOT_IMPLEMENTED`** |
| `runtime.artifacts` | `ArtifactStore` 实例**已经存在**并注入 IPC（`bootstrap-runtime.ts:210-211`） |

**结论：如果现在直接把历史 payload 外部化，用户就再也看不到那些工具输出原文了。**
必须先打通 `artifact.read` IPC + renderer 的按需加载，才能做 P0 回填。

---

## 3. 方案设计

### P0（前置）：打通 artifact 读取链路

**为什么必须先做**：这是 P1/P2 全部价值兑现的前提；且它本身独立有益（新数据已经外部化，现在也打不开）。

**改动清单**

1. **`packages/desktop/src/ipc/ipc-router.ts`**
   - 把 `case 'shanhai.artifact.read'` 从占位符改为真实路由
   - handler 调用 `this.runtime.artifacts.read(artifactId, { offset, limit, section, expectSha8 })`
   - 复用已有 `ArtifactStore.read()` 的完整能力（section 定位、digest 校验、分页）
   - 错误映射：`ArtifactNotFoundError` → `E_NOT_FOUND`；`ArtifactStaleError` → `E_STALE`（带 `actualSha8`）

2. **`apps/renderer/src/store/session-store.ts`**
   - `externalized` 分支保留 `artifactId`（当前被丢弃，只留了 `preview` 文本）
   - `resultFull` 不再拼 `[externalized] preview`，改为标记 `resultExternalized: { artifactId, summary, preview, totalBytes }`

3. **renderer 工具结果面板**
   - 点击「查看完整输出」时按需 `api.invoke('shanhai.artifact.read', { artifactId, offset, limit })`
   - 分页读取，不一次性拉 27 MB

**验收**：新产生的超阈值工具输出，点开能看到完整原文，且不触发全量加载。

---

### P1：历史大 payload 回填 + VACUUM（最高收益）

**目标**：把 `tool.call.completed` 里未外部化的 `inline` 大文本转成 `externalized`，payload 只留预览。

**实测收益上界**：135 MB（`tool.call.completed` 总量）中，超过 8KB 的部分可全部转出。保守估计**事件表内容减 60%~70%，库体积降约 250~300 MB**（含 VACUUM 回收）。

**执行策略**（一次性离线作业，非启动时自动跑）

```
对每个 session：
  1. SELECT seq, payload FROM session_event
     WHERE session_id = ? AND type = 'tool.call.completed'
       AND LENGTH(payload) > 8192
  2. 对每条：
     a. JSON.parse → 取 result
     b. 仅处理 result.kind === 'inline'（view/image 不动，语义特殊）
     c. 计算 sha256(text) —— 命中已有 artifact 则直接复用 artifactId（去重）
     d. 否则 artifacts.put({ sessionId, content: text, toolName, mimeType: 'text/plain' })
     e. 重写 payload：
        result: {
          kind: 'externalized',
          artifactId, summary, preview, totalBytes
        }
     f. UPDATE session_event SET payload = ? WHERE session_id = ? AND seq = ?
  3. 每处理完一个 session 提交一次（事务粒度 = session，避免长事务锁库）
  4. 全部完成后：PRAGMA wal_checkpoint(TRUNCATE); VACUUM;
```

**安全措施**

| 风险 | 措施 |
|---|---|
| 误改导致数据不可读 | 执行前自动 `VACUUM INTO 'shanhai.db.bak-<ts>'` 全量备份 |
| 中途失败 | 事务粒度为 session；已完成的 session 不受影响；脚本可断点续跑（跳过已是 `externalized` 的） |
| payload 格式异常 | `JSON.parse` 失败则**跳过不动**，计入日志，不中断 |
| 去重误伤 | 按 `sha256` 复用 artifactId 时，校验 `sessionId` 一致性（跨会话复用需确认 artifact 表允许） |
| 空间不够 | 先检查磁盘剩余 ≥ 库体积 × 2.5（约 1.1 GB）再开始 |

**预期效果**：库 429 MB → 约 **130~180 MB**；打开大会话的 IPC 传输量降 60%+。

**验证命令**

```bash
# 回填前后对比事件表体积
sqlite3 shanhai.db "SELECT type, COUNT(*), SUM(LENGTH(payload))/1048576||' MB' FROM session_event GROUP BY type ORDER BY 3 DESC LIMIT 5"
# 校验：所有 externalized 事件的 artifact 文件都存在
node scripts/verify-artifacts.mjs
```

---

### P2：冷热分层（解决"点开就卡"）

**目标**：回放不再从 `seq=0` 全量拉取。

**设计**：不改表结构，只改**回放语义**：

1. **尾部窗口默认**：`loadAndSeedSession` 首次只拉 `seq > (last_event_seq - N)`，N 取最近 ~30 轮对应的事件数（估算：`run.started` 的倒数第 30 条 seq）。
   - 需要新增一个轻量查询：`SELECT seq FROM session_event WHERE session_id=? AND type='run.started' ORDER BY seq DESC LIMIT 30`，取最小值作为起点。
2. **向上滚动加载更多**：用户滚到顶部时，按 `toSeq` 反向翻页（`seq < 窗口起点` 的最近 200 条）。
3. **写路径去事务化**：`append()` 用 `session.last_event_seq` 原子自增替代 `SELECT MAX(seq)`：
   ```sql
   UPDATE session SET last_event_seq = last_event_seq + 1 WHERE id = ?
   -- 再 INSERT，seq 取更新后的值（同一事务内）
   ```
   去掉 `SELECT MAX(seq)` 全索引扫描。

**实测依据**：Top 会话 `s-mwyam2hs-n7ulj8` 有 5,158 条事件，尾部窗口取 600 条即可覆盖最近对话 → **数据传输量降 88%**。

**风险**：默认窗口可能让用户看不到很久以前的对话 —— 用"向上滚动加载"补偿，且侧栏会话标题旁标注"更早内容可上滑加载"。

---

### P3：投影表（一劳永逸）

**目标**：打开会话复杂度从 O(事件数) → O(轮次)。

**新增表**（migration 019）

```sql
CREATE TABLE session_turn_projection (
  session_id  TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  run_id      TEXT NOT NULL,
  seq_start   INTEGER NOT NULL,
  seq_end     INTEGER NOT NULL,
  user_text   TEXT NOT NULL DEFAULT '',
  assistant_text TEXT NOT NULL DEFAULT '',
  reasoning   TEXT,
  tool_summary_json TEXT NOT NULL DEFAULT '[]',  -- [{name,status,argsSummary,artifactId?}]
  tokens_json TEXT NOT NULL DEFAULT '{}',
  at          TEXT NOT NULL,
  PRIMARY KEY (session_id, run_id)
) WITHOUT ROWID;
CREATE INDEX idx_turn_proj_time ON session_turn_projection(session_id, seq_start);
```

**维护方式**：在 `run.completed` 落库时同步 upsert 该行（`orchestrator.finalizeRun` 路径已有完整上下文）。

**回放方式**：`history.load` 新增 `mode: 'projection'`，一次 SQL 拉最近 30 轮：

```sql
SELECT * FROM session_turn_projection
 WHERE session_id = ? ORDER BY seq_start DESC LIMIT 30
```

**老数据回填**：一次性从 `session_event` 聚合生成（可与 P1 回填合并为同一个离线作业，一次遍历完成两件事）。

**验收**：打开 27.92 MB 那个会话，渲染时间 < 500ms（当前为秒级）。

---

### P4：知识库抽取（最后做）

**为什么放最后**：P1~P3 把单会话成本从 200M 降到几 M 之后，抽取作业才不会把机器拖垮。

**分层模型**

| 层 | 内容 | 存储 | UI 可见 |
|---|---|---|---|
| 原始事件流 | 完整审计、可重放 | `session_event`（冷存/压缩） | 否 |
| 投影 | 聊天记录数据源 | `session_turn_projection` | 是（默认） |
| 知识 | 结论/决策/踩坑/可执行片段 | `memory` + `memory_vec` | 检索命中时注入 |

**抽取规则**（明确排除噪声）

- **纳入**：`message.appended` 的 assistant 结论段、`user_choice` 的决策、含"结论/方案/注意/坑"的段落
- **排除**：`tool.call.*`（除被引用的代码片段）、`reasoning.delta`、`context.compacted`
- **去重**：同一事实多条命中则提升 `hit_count`，不新增行

**归档策略（替代"删除"）**

```
标记 session.status = 'archived' + 写 session_archive_meta
  (archived_at, knowledge_ids[], size_before_bytes, size_after_bytes)
```

- 侧栏默认过滤 `archived`（机制已存在：`listSummaries({ includeArchived: false })`）
- 设置页提供"归档"视图可查看/恢复
- **永不物理删除事件流**

---

## 4. 落地顺序与依赖

```
P0 artifact.read 打通  ──┐
                         ├──► P1 回填 + VACUUM ──► P3 投影表 ──► P4 知识库
P2 冷热分层（独立并行）──┘
   ▲
   └── 可独立先做（不改数据结构，风险最低）
```

| 阶段 | 依赖 | 预估工作量 | 预期收益 |
|---|---|---|---|
| P0 | 无 | 0.5~1 天 | 解锁外部化，新数据可用 |
| P2 | 无 | 1~2 天 | 打开会话传输量降 88% |
| P1 | P0 | 1 天（+ 离线跑数） | 库体积 429→~150 MB |
| P3 | P1 | 3~5 天 | 打开复杂度 O(n)→O(轮次) |
| P4 | P1,P3 | 2~3 天 | 跨会话复用 |

**建议起手**：P2 与 P0 可并行，且都无数据迁移风险；P1 等 P0 验收通过后再跑。

---

## 5. 回滚方案

| 阶段 | 回滚方式 |
|---|---|
| P0 | 纯代码回滚（revert 提交），无数据变更 |
| P2 | 纯代码回滚；`last_event_seq` 自增改造保留（语义等价） |
| P1 | **执行前全量备份 `shanhai.db.bak-<ts>`**；回滚 = 停应用 + 覆盖回 db 文件。回填是单向的（inline→externalized），必须靠备份回滚 |
| P3 | 新表可 `DROP TABLE`；投影模式有开关 `mode: 'events'` 可退回旧路径 |
| P4 | 归档只是 `status` 标记，改回 `idle` 即可恢复显示 |

---

## 6. 待确认事项

1. **P1 去重跨会话复用**：`artifact` 表当前按 `session_id` 组织文件路径（`filePath(sessionId, id, mime)`）。跨会话复用 artifactId 会导致文件落在第一个会话目录下 —— 需确认是否接受，或改为"同会话内去重"。
2. **`trace` 表 78,712 行**：占库体积另一半，但与本问题无关。是否需要单独评估清理策略（保留期）？
3. **P4 归档的判定**：按体积阈值？闲置天数？还是用户手动？建议"手动 + 建议提示"，避免误归档活跃会话。
