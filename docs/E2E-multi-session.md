# E2E 手动验证 · 多会话并行（PLAN P12）

> 本文档是 SPEC §0.5 DoD 第 3 条要求的人工 E2E 清单。
> **必须人工执行**：agent 在 headless 环境无法启动 Electron 应用。

## 前置

```bash
cd d:\Agent\deerflow-local-code\codeL
pnpm install
pnpm rebuild better-sqlite3   # 若 Node ABI 不匹配
pnpm dev
```

启动后会弹出 Electron 主窗口，DevTools 默认开启。

## 场景 E1 — 单会话切走不影响

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1 | 点击侧栏 `+ 新建` | 侧栏新增一条「新会话」 |
| 2 | 在中栏输入框发长消息（如"请详细解释 Python 装饰器 1000 字"） | 看到「正在生成」徽标在侧栏亮起 |
| 3 | 流式输出进行中，点击侧栏另一个会话 | 中栏切换，B 会话内容显示；A 的「正在生成」徽标仍亮 |
| 4 | 等待 A 完成 | 切回 A 会话，内容完整，无重复、无丢失 |
| 5 | 截图：`.screenshots/e1-multi-session.png` | 看到侧栏有多个会话，A 完整回复 + 徽标已熄灭 |

## 场景 E2 — 多会话并行运行

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1 | 创建 3 个会话（A / B / C），各发一条稍长的消息 | 三个徽标同时亮起 |
| 2 | 在三个会话之间来回切换 5 次 | 中栏切换流畅；侧栏徽标始终亮着 |
| 3 | 等所有完成 | 切回任一会话，看到完整回复 |
| 4 | 截图：`.screenshots/e2-parallel-3-sessions.png` | 侧栏三会话，A/B/C 回复完整 |

## 场景 E3 — P8 seq 守卫（不重复）

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1 | 启 DevTools，在 console 跑 `window.shanhai.test.seqDuplication()`（需 runtime 暴露） | 验证 reducer 拒绝重复 seq |
| 2 | 若无暴露方法，跳过此场景；记录 E2E 结果为「无 UI 触发，单元测试已覆盖」 | — |

> 备注：P8 seq 守卫主要防**网络抖动 / 重连**下的重复事件，单元测试已覆盖；UI 触发概率极低。
> E2E 不强制覆盖。

## 场景 E4 — P10 关窗 abort（用付费 API 时启用）

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1 | 配置付费 API Key（`pnpm dev` 前设置 env 或 settings panel） | — |
| 2 | 发一条长消息，进入流式 | 徽标亮起 |
| 3 | **立即**关窗（不点停止） | 主进程 stdout 出现 `[shanhai] before-quit aborted 1 run(s)` |
| 4 | 检查 LLM provider 计费 | 该 run 未完成后续 token（已发 prompt 仍计费） |
| 5 | 截图：`.screenshots/e4-before-quit-log.png` | 终端日志截图 |

> 没付费 API 时跳过此场景。

## 场景 E5 — P11 catch-up 分页（大事件量）

| 步骤 | 操作 | 预期 |
|---|---|---|
| 1 | 在某会话跑几百轮工具调用，生成 5000+ 事件 | — |
| 2 | 切换到其他会话再切回 | 首屏 1s 内可见，无卡顿 |
| 3 | 截图：`.screenshots/e5-paged-catchup.png` | 中栏显示完整内容 |

> 没实际大数据可跳过；E2E 主要验证功能正确性，分页性能可通过日志间接观察。

## 截图存放规范

```
.screenshots/
├── e1-multi-session.png
├── e2-parallel-3-sessions.png
├── e3-seq-guard.png          # 可选
├── e4-before-quit-log.png    # 可选（需付费 API）
└── e5-paged-catchup.png      # 可选
```

## 完成后

在 `docs/PROGRESS.md` 追加一行：

```
| <ISO8601> | P12 | e2e | done | E1 / E2 通过；截图存 .screenshots/ |
```

把截图路径写进 PROGRESS（SPEC §0.5 DoD 3）。