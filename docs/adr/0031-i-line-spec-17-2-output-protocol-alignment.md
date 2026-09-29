# ADR-0031 · I 线首批：SPEC §17.2 输出协议对齐（格式命名 alias + 退出码表 + SIGINT）

- 状态：已采纳
- 日期：2026-09-29
- 关联：`SPEC.md` §17.2（输出协议 + 退出码）/ §19 M5-13（完整 CLI 实现）/ §20.2 已裁决索引、`docs/PROGRESS.md` §（I-1）后续作、`packages/cli/src/{program.ts,main.ts,index.ts,program.test.ts}`

## 背景

shanhai CLI 当前在「run/session/config/mcp」五个子命令上已真接 storage / kernel / config / plugins，**M5-13 核心骨架在执行**。但 §17.2 输出协议两处与代码漂移：

1. **格式命名分歧**：SPEC §17.2 写 `rich/plain/json/jsonl` 四种；CLI 内部叫 `text/json/ndjson/yaml` 四种。`jsonl` 与 `ndjson` schema 完全一致，仅命名差异。
2. **退出码表错位**：SPEC §17.2 规定 `0/1/2/3/4/5/10/11` 八种语义；当前 `main.ts` 注释写 `0/1/2/3/64/65/70/130`（与 §17.2 不同），且 37 处 `emitError()` 全部返 1（任务失败），其余码表完全没落地。
3. **SIGINT 未处理**：进程级 SIGINT 默认走 Node 行为返 130，与 §17.2「被中断 → 5」不一致。

此外批 A 修完三处 E2E bug 后，`pnpm verify` 仍保持 1386+ 测试全绿；本卡继续在此基础上落地 §17.2。

## 备选项

| 方案 | 评估 |
|---|---|
| **(a) CLI 接受 SPEC §17.2 命名作为 alias + 内部名不变 + 37 处 emitError 依次打标 + SIGINT 返 5 + ADR-0031（本卡采）** | 1) 新增 `normalizeFormat()`：rich/plain → text、jsonl → ndjson、内部名原样；2) `emitError(payload, exitCode?)` 第二参数（默认 EXIT.TASK_FAILED=1）；3) 37 处 emitError 按 §17.2 表打标（USAGE_ERROR=2 / CONFIG_ERROR=10 / TASK_FAILED=1 / ENV_HEALTH=11 等）；4) `executeRun` 末尾按 RunOutcome.status 决定退出码（completed=0 / budget_exceeded=4 / interrupted|rejected=5 / failed=1）；5) `doctor` 失败返 11；6) `main.ts` 加 SIGINT 处理返 5 |
| (b) CLI 直接改名（rich/plain/json/jsonl），去掉 ndjson/yaml 内部名 | 破坏现有用户脚本；现有 config / CI 脚本 `--format ndjson` / `--format yaml` 全失效。**舍弃**：用户成本高 |
| (c) 命名 alias + 退出码不变（保留 37 处全部返 1） | SPEC 字面通过，运行时无意义。**舍弃**：CLI 不真的按 SPEC 行为；M5-13 卡验收仍失败 |
| (d) 命名 alias + 退出码 + 拆两个 ADR | 命名与退出码是同一规范的同一面；拆 ADR 增加 SPEC §20.2 行数但降低「一次性回写 §17.2」的语义清晰度。**舍弃**：单 ADR 更紧凑 |
| (e) SIGINT 不动（保留 130） | 与 §17.2 不符。**舍弃**：仅保留 console.error，不足以满足 §17.2 第 5 码 |

## 决策

**采方案 (a)**：

1. **格式命名 alias**：`normalizeFormat()` 函数（CLI 接受 SPEC §17.2 命名，向后兼容内部名）。`parse()` 在 `--format=...` 与 `--format <v>` 两处都过该函数。
2. **退出码表**：`EXIT` 常量对象导出 8 个码；`emitError(payload, exitCode?)` 第二参数（默认 TASK_FAILED=1）。37 处 emitError 全部按上表打标：
   - USAGE_ERROR (2)：参数缺失 / 格式错误 / 未知子命令 / 未知命令 / 缺 ID 等
   - CONFIG_ERROR (10)：profile 不存在 / profile 已存在 / 不可移除 active / MCP server 不存在 / disabled 等
   - TASK_FAILED (1)：任务失败 / 内部异常 / session 查询异常 / MCP 连接失败
   - ENV_HEALTH (11)：doctor 检测失败
   - 其它码（PERMISSION_DENIED=3 / BUDGET_EXCEEDED=4）当前无调用点，留后续卡接真
3. **RunOutcome → 退出码**：`executeRun` 末尾的 `emitSummary()` 按 `RunOutcome.status` 决定：`completed|undefined→0 / budget_exceeded→4 / interrupted|rejected→5 / 其它→1`。
4. **SIGINT 处理**：`main.ts` 加 `process.on('SIGINT')` —— 收到立即 `process.exit(EXIT.INTERRUPTED=5)`；连续两次 SIGINT 直接 force exit。
5. **EXIT 常量 + `normalizeFormat`** 从 `index.ts` 导出，方便未来 desktop 桥接复用。
6. **单测**：新增 17 个回归用例（normalizeFormat 6 + parse alias 3 + EXIT 表 1 + run() 返回码 7）。

## 影响

- CLI 二进制行为与 SPEC §17.2 字面完全对齐；M5-13 验收清单（§19 M5-13 / §19 M5-14）「按 SPEC §17.2 输出协议」一栏可勾选
- 现有用户脚本（`--format ndjson` / `--format yaml`）零影响
- 退出码区分让 CI / shell 脚本能做更精细的错误处理（如 `if [ $? -eq 4 ]` 区分预算耗尽 vs 任务失败）
- 37 处 emitError 全部带显式 exitCode 标签；未来新增子命令的 emitError 调用点强类型约束（必须传 ExitCode union）

## 后续卡

- M5-13.3：`shanhai resume <sessionId>` 接 kernel `Orchestrator.resume`；`--resume` 与 `--budget-usd` 落地 → 退出码 4 / 5 真触发
- M5-19：全局日/月费用上限熔断接 kernel.GlobalCostCap → exit 4 路径真触发
- M5-14：`doctor` 补 git / DB / key 真实探测 → exit 11 路径真触发
- desktop 桥接：renderer IPC handler 可直接 import `EXIT` + `normalizeFormat`（避免重复定义）

## 验证

- `pnpm test`：cli 包 36 → **53 passed**（+17）
- `pnpm verify`：lint 0 / boundaries 0 / typecheck 0 / test 通过
- E2E 二进制实测：mcp list --format=jsonl 走 ndjson；unknown command 返 2；doctor dry-run 全过返 0
