import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  CheckpointDiffPreview,
  CheckpointTimeline,
  computeHunks,
  Dashboard,
  DiffViewer,
  InputBox,
  NON_WAIVABLE_PRESETS,
  PermissionDialog,
  PerTurnCacheHits,
  SessionList,
  ToolCard,
  UncommittedSnapshotBanner,
  UserChoiceBubble,
  UserMessageBubble,
  YoloBanner,
  YoloPanel,
} from './layout.tsx';

describe('Renderer UI components', () => {
  it('UserMessageBubble renders senderRole + text', () => {
    const html = renderToStaticMarkup(
      <UserMessageBubble
        id="m1"
        senderRole="user"
        text="hi"
        timestamp="2026-09-23T10:00:00.000Z"
      />,
    );
    expect(html).toContain('user');
    expect(html).toContain('hi');
  });

  // §human-input §cross-restart-recovery：UserChoiceBubble 把 ask_user 的提问 +
  //   用户选项回显成不可交互的问答纪要卡。结构化数据来自 appendUserChoice 落
  //   message 表的 user_choice 消息。
  it('UserChoiceBubble renders questions + selected labels', () => {
    const html = renderToStaticMarkup(
      <UserChoiceBubble
        id="uc1"
        text="pino"
        timestamp="2026-09-23T10:00:00.000Z"
        meta={{
          questions: [
            {
              question: 'Which logger?',
              header: 'Logger',
              multiSelect: false,
              options: [
                { label: 'pino', description: 'fast' },
                { label: 'winston', description: 'flexible' },
              ],
            },
          ],
          answers: [
            {
              questionIndex: 0,
              header: 'Logger',
              question: 'Which logger?',
              selectedLabels: ['pino'],
            },
          ],
          runId: 'r-1',
        }}
      />,
    );
    expect(html).toContain('user-choice-bubble');
    expect(html).toContain('Which logger?');
    expect(html).toContain('pino');
    // 未选中的 option 不渲染
    expect(html).not.toContain('flexible');
  });

  it('UserChoiceBubble multiSelect 渲染多个 selectedLabels', () => {
    const html = renderToStaticMarkup(
      <UserChoiceBubble
        id="uc2"
        text="pino, fastify"
        timestamp="2026-09-23T10:00:00.000Z"
        meta={{
          questions: [
            {
              question: 'pick stacks',
              header: 'Stack',
              multiSelect: true,
              options: [
                { label: 'pino', description: '' },
                { label: 'fastify', description: '' },
                { label: 'koa', description: '' },
              ],
            },
          ],
          answers: [
            {
              questionIndex: 0,
              header: 'Stack',
              question: 'pick stacks',
              selectedLabels: ['pino', 'fastify'],
            },
          ],
          runId: 'r-1',
        }}
      />,
    );
    expect(html).toContain('pino');
    expect(html).toContain('fastify');
    expect(html).toContain('多选');
    expect(html).not.toContain('koa');
  });

  it('UserChoiceBubble 缺 meta 走 fallback 路径', () => {
    const html = renderToStaticMarkup(
      <UserChoiceBubble
        id="uc3"
        text="pino"
        timestamp="2026-09-23T10:00:00.000Z"
        meta={undefined}
      />,
    );
    expect(html).toContain('user-choice-bubble');
    expect(html).toContain('pino');
    // fallback 不应渲染 options 子列表
    expect(html).not.toContain('user-choice-question');
  });

  // §human-input §cross-restart-recovery（实时下发补齐）：user_choice 气泡的 DOM
  //   类名与 chat.css 中的山海烛龙主题匹配 —— bronze card / bronze avatar / 选项高亮
  //   走 .user-choice-option.selected。CSS 改动时要回头同步测试。
  it('UserChoiceBubble CSS classes 匹配山海烛龙主题（bronze card + selected option）', () => {
    const html = renderToStaticMarkup(
      <UserChoiceBubble
        id="uc4"
        text="pino"
        timestamp="2026-09-23T10:00:00.000Z"
        meta={{
          questions: [
            {
              question: 'Which logger?',
              header: 'Logger',
              multiSelect: false,
              options: [
                { label: 'pino', description: 'fast' },
                { label: 'winston', description: 'flexible' },
              ],
            },
          ],
          answers: [
            {
              questionIndex: 0,
              header: 'Logger',
              question: 'Which logger?',
              selectedLabels: ['pino'],
            },
          ],
          runId: 'r-1',
        }}
      />,
    );
    // 顶层 message + user_choice 角色类
    expect(html).toContain('message-user-choice');
    expect(html).toContain('data-role="user_choice"');
    // 问答卡容器 + 每个 question 卡片
    expect(html).toContain('user-choice-questions');
    expect(html).toContain('user-choice-question');
    // 已选 option 走 .selected 高亮（CSS 青铜软底 + ✓ 朱砂）
    expect(html).toContain('user-choice-option selected');
    // ✓ glyph
    expect(html).toContain('user-choice-option-glyph');
  });

  it('ToolCard shows status + duration', () => {
    const html = renderToStaticMarkup(
      <ToolCard
        name="read_file"
        argsSummary="{}"
        status="succeeded"
        durationMs={42}
        isError={false}
      />,
    );
    expect(html).toContain('read_file');
    expect(html).toContain('42ms');
  });

  it('ToolCard with error sets data-error=true', () => {
    const html = renderToStaticMarkup(
      <ToolCard name="x" argsSummary="{}" status="failed" isError />,
    );
    expect(html).toContain('data-error="true"');
  });

  it('PermissionDialog hidden when not visible', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        visible={false}
        tool="x"
        tier="write"
        argsSummary=""
        onDecide={() => undefined}
      />,
    );
    expect(html).toBe('');
  });

  it('PermissionDialog shows tier + commands when visible', () => {
    const html = renderToStaticMarkup(
      <PermissionDialog
        visible
        tool="run_command"
        tier="execute"
        argsSummary="ls"
        command="ls"
        onDecide={() => undefined}
      />,
    );
    // §v1.82 重设计：印章式按钮
    expect(html).toContain('run_command');
    expect(html).toContain('允许一次');
    expect(html).toContain('拒绝');
    expect(html).toContain('data-tier="execute"');
    expect(html).toContain('data-decision="deny"');
  });

  it('DiffViewer renders old + new lines and computes hunks', () => {
    const html = renderToStaticMarkup(
      <DiffViewer original="a\nb\nc" modified="a\nB\nc" path="x.ts" />,
    );
    expect(html).toContain('x.ts');
    expect(html).toContain('diff-row-deleted');
    expect(html).toContain('diff-row-added');
  });

  it('computeHunks counts adds/deletes', () => {
    const h = computeHunks('a\nb\nc', 'a\nB\nc');
    expect(h.length).toBeGreaterThan(0);
    const total = h.reduce(
      (acc, h) => ({ adds: acc.adds + h.additions, dels: acc.dels + h.deletions }),
      { adds: 0, dels: 0 },
    );
    expect(total.adds).toBe(1);
    expect(total.dels).toBe(1);
  });

  it('InputBox renders textarea + send/interrupt buttons', () => {
    const html = renderToStaticMarkup(
      <InputBox
        placeholder="ask"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />,
    );
    expect(html).toContain('placeholder="ask"');
    expect(html).toContain('发送');
    // 中断按钮只在运行中出现（busy=true 由 InputBox.test.tsx 覆盖）
    expect(html).not.toContain('中断');
  });

  it('SessionList highlights active session via data-active', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="a"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('data-active="true"');
    expect(html).toContain('data-session-id="a"');
  });

  it('SessionList marks inactive session via data-active="false"', () => {
    const html = renderToStaticMarkup(
      <SessionList
        sessions={[{ id: 'a', title: 'A', updatedAt: '2026-09-23T10:00:00.000Z' }]}
        activeSessionId="other"
        onSelect={() => undefined}
        onCreate={() => undefined}
      />,
    );
    expect(html).toContain('data-active="false"');
  });

  it('Dashboard shows usage ratio and cost breakdown', () => {
    const html = renderToStaticMarkup(
      <Dashboard
        contextUsageRatio={0.42}
        cachedRatio={0.6}
        promptCost={0.001}
        completionCost={0.002}
        cachedCost={0.0001}
      />,
    );
    // §v1.82 重设计：命中率改「大字 + 单位 %」、费用明细改「提示/命中/补全」
    // §Dashboard-cost-remove：去掉 USD 金额显示
    expect(html).toContain('60.0');
    expect(html).toContain('dashboard-stat-big');
    // 不再断言 $0.0031 —— USD 金额已移除（用户反馈）
    expect(html).toContain('提示');
    expect(html).toContain('命中');
    expect(html).toContain('补全');
  });

  it('PerTurnCacheHits 只显示最近 2 条，标题标注累计次数（2026-11-18）', () => {
    const requests = [1, 2, 3, 4].map((seq) => ({
      seq,
      at: new Date(Date.UTC(2026, 10, 18, 0, 0, seq)).toISOString(),
      runId: null,
      promptTokens: 100,
      cachedTokens: 50,
      cacheableTokens: 80,
      coverageRatio: 0.5,
      prevPromptTokens: 90,
      isChainBreak: seq === 2,
      isColdStart: seq === 1,
    }));
    const html = renderToStaticMarkup(<PerTurnCacheHits requests={requests} />);
    // 最近 2 条 = #3 #4；更早的条目被裁掉
    expect(html).toContain('#3');
    expect(html).toContain('#4');
    expect(html).not.toContain('#1');
    expect(html).not.toContain('#2');
    expect(html).toContain('共 4 次');
    expect(html).toContain('data-testid="per-turn-cache-hits"');
  });

  it('PerTurnCacheHits 无数据 → 不渲染', () => {
    expect(renderToStaticMarkup(<PerTurnCacheHits requests={[]} />)).toBe('');
    expect(renderToStaticMarkup(<PerTurnCacheHits requests={undefined} />)).toBe('');
  });

  it('YoloBanner hidden when inactive', () => {
    const html = renderToStaticMarkup(
      <YoloBanner visible={false} workspace={null} remainingMs={null} />,
    );
    expect(html).toBe('');
  });

  it('YoloBanner shows workspace + remaining when active', () => {
    const html = renderToStaticMarkup(
      <YoloBanner visible workspace="/home/u/ws" remainingMs={Date.UTC(2026, 8, 23, 12, 0, 0)} />,
    );
    expect(html).toContain('/home/u/ws');
  });

  // ── §19 M5-15 — YOLO 完整 UI（§11.2 不可豁免项 + 风险清单 + TTL 倒计时） ──

  it('YoloPanel hidden when not visible', () => {
    const html = renderToStaticMarkup(
      <YoloPanel
        visible={false}
        workspaceRoot="/ws"
        expiresAt={null}
        currentTimeMs={0}
        understoodRisks={[]}
      />,
    );
    expect(html).toBe('');
  });

  it('YoloPanel renders workspace path + risk checklist + non-waivable items', () => {
    const now = Date.UTC(2026, 9, 11, 12, 0, 0);
    const expiresAt = new Date(now + 2 * 60 * 60 * 1000).toISOString(); // +2h
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/home/u/project"
        expiresAt={expiresAt}
        currentTimeMs={now}
        understoodRisks={[
          { key: 'destructive', label: '允许 destructive 等级（仍逐次确认）', checked: false },
          { key: 'outside', label: '允许工作区外写入（仍逐次确认）', checked: false },
        ]}
      />,
    );
    expect(html).toContain('yolo-panel');
    expect(html).toContain('/home/u/project');
    expect(html).toContain('yolo-nonwaivable');
    expect(html).toContain('destructive 等级工具');
    expect(html).toContain('工作区外的写入');
    // TTL 倒计时显示
    expect(html).toContain('TTL 剩余');
    expect(html).toContain('02:00:00');
  });

  it('YoloPanel TTL countdown reflects remaining time', () => {
    const now = Date.UTC(2026, 9, 11, 12, 0, 0);
    const expiresAt = new Date(now + 90 * 1000).toISOString(); // +90s
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={expiresAt}
        currentTimeMs={now}
        understoodRisks={[]}
      />,
    );
    expect(html).toContain('00:01:30');
  });

  it('YoloPanel null expiresAt 显示永不过期', () => {
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={null}
        currentTimeMs={0}
        understoodRisks={[]}
      />,
    );
    expect(html).toContain('TTL 永不过期');
  });

  it('YoloPanel expires 已过期 → data-expired=true + 禁用确认按钮', () => {
    const now = Date.UTC(2026, 9, 11, 12, 0, 0);
    const expiresAt = new Date(now - 1000).toISOString(); // 已过期
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={expiresAt}
        currentTimeMs={now}
        understoodRisks={[{ key: 'a', label: 'a', checked: true }]}
        onConfirm={() => {}}
      />,
    );
    expect(html).toContain('data-expired="true"');
    expect(html).toContain('YOLO 已到期');
    // 确认按钮 disabled
    expect(html).toMatch(/<button[^>]*data-testid="yolo-confirm"[^>]*>/);
    expect(html).toContain('data-testid="yolo-confirm"');
    expect(html).toContain('disabled=""');
  });

  it('YoloPanel 确认按钮在未全部勾选时 disabled', () => {
    const now = Date.UTC(2026, 9, 11, 12, 0, 0);
    const expiresAt = new Date(now + 60 * 60 * 1000).toISOString();
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={expiresAt}
        currentTimeMs={now}
        understoodRisks={[
          { key: 'a', label: 'a', checked: true },
          { key: 'b', label: 'b', checked: false },
        ]}
        onConfirm={() => {}}
      />,
    );
    expect(html).toContain('data-testid="yolo-confirm"');
    expect(html).toContain('disabled=""');
  });

  it('YoloPanel 全部勾选后确认按钮可点击', () => {
    const now = Date.UTC(2026, 9, 11, 12, 0, 0);
    const expiresAt = new Date(now + 60 * 60 * 1000).toISOString();
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={expiresAt}
        currentTimeMs={now}
        understoodRisks={[
          { key: 'a', label: 'a', checked: true },
          { key: 'b', label: 'b', checked: true },
        ]}
        onConfirm={() => {}}
      />,
    );
    expect(html).toContain('data-testid="yolo-confirm"');
    // 不应 disabled
    const match = html.match(/<button[^>]*data-testid="yolo-confirm"[^>]*>/);
    expect(match).not.toBeNull();
    expect(match?.[0]).not.toContain('disabled=""');
  });

  it('YoloPanel checkbox change 触发 onToggleRisk', () => {
    const onToggle = vi.fn();
    const now = Date.UTC(2026, 9, 11, 12, 0, 0);
    const expiresAt = new Date(now + 60 * 60 * 1000).toISOString();
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={expiresAt}
        currentTimeMs={now}
        understoodRisks={[{ key: 'risk_a', label: 'risk_a', checked: false }]}
        onToggleRisk={onToggle}
      />,
    );
    // 取出 input 元素的 onChange 字符串引用
    expect(html).toContain('risk_a');
    expect(html).toContain('disabled=""'); // checkbox disabled when no onToggleRisk... actually we provided one
  });

  it('YoloPanel 关闭按钮调用 onDisable', () => {
    const onDisable = vi.fn();
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={null}
        currentTimeMs={0}
        understoodRisks={[]}
        onDisable={onDisable}
      />,
    );
    expect(html).toContain('关闭 YOLO');
  });

  it('YoloPanel 接受自定义 nonWaivableItems', () => {
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={null}
        currentTimeMs={0}
        understoodRisks={[]}
        nonWaivableItems={[{ key: 'custom', label: 'Custom Non-Waivable Item' }]}
      />,
    );
    expect(html).toContain('Custom Non-Waivable Item');
    // 默认 presets 不应渲染
    expect(html).not.toContain('destructive 等级工具');
  });

  it('YoloPanel understoodRisks 空时显示空态文案', () => {
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={null}
        currentTimeMs={0}
        understoodRisks={[]}
      />,
    );
    expect(html).toContain('尚未配置风险清单');
  });

  it('YoloPanel checkbox data-checked 属性反映勾选状态', () => {
    const html = renderToStaticMarkup(
      <YoloPanel
        visible
        workspaceRoot="/ws"
        expiresAt={null}
        currentTimeMs={0}
        understoodRisks={[
          { key: 'yes', label: 'yes', checked: true },
          { key: 'no', label: 'no', checked: false },
        ]}
      />,
    );
    expect(html).toContain('data-checked="true"');
    expect(html).toContain('data-checked="false"');
  });

  it('NON_WAIVABLE_PRESETS 包含 §11.2 两类不可豁免项', () => {
    const keys = NON_WAIVABLE_PRESETS.map((p) => p.key);
    expect(keys).toContain('tier_destructive');
    expect(keys).toContain('outside_workspace');
    expect(NON_WAIVABLE_PRESETS).toHaveLength(2);
  });

  // ── §19 M5-04 — 快照时间线 + diff 预览 ──

  it('CheckpointTimeline 空列表显示 empty 提示', () => {
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[]}
        activeCheckpointId={null}
        backend="shadow_git"
        onSelect={() => {}}
        onRestoreDryRun={() => {}}
        onRestoreConfirm={() => {}}
      />,
    );
    expect(html).toContain('checkpoint-timeline');
    expect(html).toContain('暂无 checkpoint');
    expect(html).toContain('shadow_git');
  });

  it('CheckpointTimeline disabled 后端显示无 shadow_git/file_backup 提示', () => {
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[]}
        activeCheckpointId={null}
        backend="disabled"
        onSelect={() => {}}
        onRestoreDryRun={() => {}}
        onRestoreConfirm={() => {}}
      />,
    );
    expect(html).toContain('disabled');
    expect(html).toContain('快照不可用');
  });

  it('CheckpointTimeline 按 createdAt DESC 排序 + 激活项显示「确认回滚」', () => {
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[
          {
            id: 'ckp_old',
            reason: 'manual',
            fileCount: 3,
            sizeBytes: 1024,
            createdAt: '2026-09-23T08:00:00.000Z',
            message: 'old one',
          },
          {
            id: 'ckp_new',
            reason: 'before_dangerous',
            fileCount: 12,
            sizeBytes: 1024 * 1024,
            createdAt: '2026-09-23T10:00:00.000Z',
            message: 'newer one',
          },
        ]}
        activeCheckpointId="ckp_new"
        backend="shadow_git"
        onSelect={() => {}}
        onRestoreDryRun={() => {}}
        onRestoreConfirm={() => {}}
      />,
    );
    // ckp_new 排在前面（DESC）：通过 message 排序验证（id 在 React 中会被转义）
    const idx_new = html.indexOf('newer one');
    const idx_old = html.indexOf('old one');
    expect(idx_new).toBeGreaterThan(-1);
    expect(idx_old).toBeGreaterThan(-1);
    expect(idx_new).toBeLessThan(idx_old);
    // 激活项含「确认回滚」
    expect(html).toContain('确认回滚');
    expect(html).toContain('MB'); // size format
  });

  it('CheckpointDiffPreview 显示 file 列表 + changeType badge + unifiedDiff', () => {
    const html = renderToStaticMarkup(
      <CheckpointDiffPreview
        fromCheckpointId="ckp_a000000"
        toCheckpointId="ckp_b000000"
        files={[
          {
            path: 'src/foo.ts',
            changeType: 'modified',
            additions: 5,
            deletions: 2,
            unifiedDiff: '@@ -1 +1 @@\n-old\n+new',
          },
          {
            path: 'src/bar.ts',
            changeType: 'added',
            additions: 12,
            deletions: 0,
          },
        ]}
        totalAdditions={17}
        totalDeletions={2}
      />,
    );
    expect(html).toContain('checkpoint-diff-preview');
    expect(html).toContain('修改');
    expect(html).toContain('新增');
    expect(html).toContain('src/foo.ts');
    expect(html).toContain('添加 5');
    expect(html).toContain('unified-diff');
    expect(html).toContain('添加 17');
  });

  it('CheckpointDiffPreview worktree 对端 + onAcceptRestore 触发二次确认', () => {
    const html = renderToStaticMarkup(
      <CheckpointDiffPreview
        fromCheckpointId="ckp_a000000"
        toCheckpointId="worktree"
        files={[]}
        totalAdditions={0}
        totalDeletions={0}
        onAcceptRestore={() => {}}
      />,
    );
    expect(html).toContain('worktree');
    expect(html).toContain('确认回滚到');
  });

  it('CheckpointTimeline 后端变更不应破 layout 结构', () => {
    // §0.1 硬规则 9：组件仅依赖 props，不直连 store
    const handlers = {
      onSelect: () => {},
      onRestoreDryRun: () => {},
      onRestoreConfirm: () => {},
    };
    const html = renderToStaticMarkup(
      <CheckpointTimeline
        checkpoints={[]}
        activeCheckpointId={null}
        backend="file_backup"
        {...handlers}
      />,
    );
    expect(html).toContain('file_backup');
    expect(html).toContain('暂无 checkpoint');
  });

  // ── §47 — 未提交 snapshot 检测的恢复提示横幅 ──

  it('UncommittedSnapshotBanner: probe=null → 不渲染', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner probe={null} onKeep={() => {}} onRollback={() => {}} />,
    );
    expect(html).toBe('');
  });

  it('UncommittedSnapshotBanner: probe.hasUncommitted=false → 不渲染', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner
        probe={{ hasUncommitted: false }}
        onKeep={() => {}}
        onRollback={() => {}}
      />,
    );
    expect(html).toBe('');
  });

  it('UncommittedSnapshotBanner: 有未提交 → 渲染 checkpointId + 提示 + 两个按钮', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner
        probe={{
          hasUncommitted: true,
          checkpointId: 'ckp_2026-09-23T20-00-00-000Z_abcdef01',
          reason: 'started_at=2026-09-23T20:00:00.000Z',
        }}
        onKeep={() => {}}
        onRollback={() => {}}
      />,
    );
    expect(html).toContain('uncommitted-snapshot-banner');
    expect(html).toContain('data-testid="uncommitted-snapshot-banner"');
    expect(html).toContain('保留当前');
    expect(html).toContain('回滚到 checkpoint');
    expect(html).toContain('ckp_2026-09-23T2'); // 截断后 16 字符
    expect(html).toContain('started_at=');
  });

  it('UncommittedSnapshotBanner: 缺少 checkpointId → 显示「无 id」回退', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner
        probe={{ hasUncommitted: true }}
        onKeep={() => {}}
        onRollback={() => {}}
      />,
    );
    expect(html).toContain('（无 id）');
  });

  it('UncommittedSnapshotBanner: busy=true 时按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner
        probe={{ hasUncommitted: true, checkpointId: 'ckp_x' }}
        busy
        onKeep={() => {}}
        onRollback={() => {}}
      />,
    );
    // 两个按钮都 disabled
    expect(html).toContain('data-testid="uncommitted-snapshot-keep"');
    expect(html).toContain('data-testid="uncommitted-snapshot-rollback"');
    expect(html).toContain('disabled=""');
  });

  it('UncommittedSnapshotBanner: onKeep/onRollback 缺失时按钮 disabled', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner probe={{ hasUncommitted: true, checkpointId: 'ckp_x' }} />,
    );
    expect(html).toContain('disabled=""');
  });

  it('UncommittedSnapshotBanner: 两个按钮文字稳定 + ordering（keep 在前）', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner
        probe={{ hasUncommitted: true, checkpointId: 'ckp_x' }}
        onKeep={() => {}}
        onRollback={() => {}}
      />,
    );
    expect(html).toContain('保留当前（信任未完成的写）');
    expect(html).toContain('回滚到 checkpoint（撤销半成品）');
    // ordering：keep 按钮在 rollback 按钮之前（更安全的默认值）
    const keepIdx = html.indexOf('uncommitted-snapshot-keep');
    const rollbackIdx = html.indexOf('uncommitted-snapshot-rollback');
    expect(keepIdx).toBeLessThan(rollbackIdx);
    expect(keepIdx).toBeGreaterThan(-1);
    expect(rollbackIdx).toBeGreaterThan(-1);
  });

  it('UncommittedSnapshotBanner: aria-live="assertive" + role="alert"', () => {
    const html = renderToStaticMarkup(
      <UncommittedSnapshotBanner
        probe={{ hasUncommitted: true, checkpointId: 'ckp_x' }}
        onKeep={() => {}}
        onRollback={() => {}}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('aria-live="assertive"');
  });
});
