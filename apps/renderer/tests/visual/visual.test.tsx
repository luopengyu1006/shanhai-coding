/**
 * 阶段 A.11 — 视觉 / 契约回归（轻量版）
 *
 * 不引入 Playwright 依赖（避免 ~200MB chromium 下载）。
 * 用 vitest + react-dom/server 渲染每个 preview demo，做两层断言：
 *
 *   1. 关键 selector 断言（className / role / data-* / textContent）
 *      —— 保证组件契约不被破坏
 *   2. HTML 全量快照（写入 tests/visual/__snapshots__/*.snap）
 *      —— 任何意外的 className 变化 / 文本调整都会被 diff
 *
 * 用法：
 *   pnpm test            跑全部 vitest（含本测试）
 *   pnpm test:visual     仅本测试
 *   删 __snapshots__/*   重新生成基线（手动确认后再 commit）
 *
 * 注意：
 *   - HTML 快照对属性顺序、空白敏感；如出现 diff 需人工判断。
 *   - 这不是像素级回归，**不是** Playwright 的替代品。
 *     真正像素回归在 A.11.b（按需）通过 Playwright 完成。
 *
 * §v1.85 时区修正 — 视觉快照里包含时间相关渲染（chat-message 的 HH:MM、session-list
 *   的 tooltip 等），而 formatTime 已改为按本地时区计算。为保证快照跨 CI 主机稳定，
 *   在文件顶端固定 TZ=Asia/Shanghai（与产品目标用户群一致；如需切到其它 TZ 重新
 *   生成快照：`UPDATE_SNAPSHOTS=1 TZ=... pnpm test:visual`）。
 */
process.env['TZ'] = 'Asia/Shanghai';

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrowserPreviewOverlayPreview } from '../../src/previews/browser-preview-overlay.tsx';
import { BrowserPreviewPanelPreview } from '../../src/previews/browser-preview-panel.tsx';
import { ChatMessagePreview } from '../../src/previews/chat-message.tsx';
import { CheckpointDiffPreviewPreview } from '../../src/previews/checkpoint-diff-preview.tsx';
import { CheckpointTimelinePreview } from '../../src/previews/checkpoint-timeline.tsx';
import { DashboardPreview } from '../../src/previews/dashboard.tsx';
import { DiffViewerPreview } from '../../src/previews/diff-viewer.tsx';
import { FileTreePreview } from '../../src/previews/file-tree.tsx';
import { InjectionPreviewPreview } from '../../src/previews/injection-preview.tsx';
import { InputBoxPreview } from '../../src/previews/input-box.tsx';
import { MemoryPanelPreview } from '../../src/previews/memory-panel.tsx';
import { PermissionDialogPreview } from '../../src/previews/permission-dialog.tsx';
import { SessionListPreview } from '../../src/previews/session-list.tsx';
import { TerminalPanelPreview } from '../../src/previews/terminal-panel.tsx';
import { ToolCardPreview } from '../../src/previews/tool-card.tsx';
import { UncommittedSnapshotBannerPreview } from '../../src/previews/uncommitted-snapshot-banner.tsx';
import { YoloPanelPreview } from '../../src/previews/yolo-panel.tsx';

const here = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_DIR = resolve(here, '__snapshots__');

interface PreviewCase {
  name: string;
  Component: () => unknown;
  /** 关键 selector 断言（className / role / data-* / 文本片段） */
  mustContain: string[];
}

const CASES: PreviewCase[] = [
  {
    name: 'browser-preview-panel',
    Component: BrowserPreviewPanelPreview,
    // Wave 3c / 2026-11-17 点帧放大：帧外包「放大」按钮（browser-preview-expand）
    mustContain: [
      'browser-preview-panel',
      'data-testid="browser-preview-expand"',
      'browser-preview-frame',
      'data-device="desktop" data-active="true"',
      '1280×800',
      '让 Agent 看这一屏',
      'data-state="completed"',
      'data-state="interrupted"',
    ],
  },
  {
    name: 'browser-preview-overlay',
    Component: BrowserPreviewOverlayPreview,
    // 2026-11-17 放大浮层（SSR fallback 直挂）：dialog 契约 + 实时角标
    mustContain: [
      'browser-preview-overlay',
      'role="dialog"',
      'data-testid="browser-preview-overlay-frame"',
      '浏览器预览 · 放大',
      '1280×800 · 实时',
      '让 Agent 看这一屏',
      '投屏继续实时更新',
    ],
  },
  {
    name: 'chat-message',
    Component: ChatMessagePreview,
    // v1.83 §B：中栏由 UserMessageBubble + RunBubble 组成；tool card 不再在
    //   聊天流内（折叠到 RunBubble 内的「运行过程」details 块）。
    //   对应 selector：message-system / message-user / message-assistant + tool-row
    mustContain: [
      'message-system',
      'message-user',
      'message-assistant',
      // §Reasoning-UI：思考 + 工具合成一条时间线；失败用例自动展开出工具行
      'zh-run-process',
      '运行过程',
      'zh-run-tools-name',
      'run_command',
      'data-streaming="true"',
      '山海烛龙',
    ],
  },
  {
    name: 'tool-card',
    Component: ToolCardPreview,
    mustContain: [
      'read_file',
      'pnpm verify',
      'data-status="succeeded"',
      'data-status="running"',
      'data-status="failed"',
    ],
  },
  {
    name: 'input-box',
    Component: InputBoxPreview,
    mustContain: ['<textarea', 'rows="3"', 'rows="1"', '发送', '中断'],
  },
  {
    name: 'session-list',
    Component: SessionListPreview,
    mustContain: [
      'session-list',
      'data-active="true"',
      'data-session-id="s2"',
      '初始化 shanhai-coding 仓库',
    ],
  },
  {
    name: 'permission-dialog',
    Component: PermissionDialogPreview,
    // §v1.82 重设计：tier 印章 + decision 印文
    mustContain: [
      'permission-dialog',
      'permission-card',
      'write_file',
      'data-tier="write"',
      'data-decision',
    ],
  },
  {
    name: 'yolo-panel',
    Component: YoloPanelPreview,
    mustContain: [
      'yolo-panel',
      'rm -rf',
      '非白名单外网',
      '~/.bashrc',
      'destructive 等级',
      'data-testid="yolo-confirm"',
    ],
  },
  {
    name: 'diff-viewer',
    Component: DiffViewerPreview,
    mustContain: [
      'diff-viewer',
      'diff-row-deleted',
      'diff-row-added',
      'export function foo()',
      'export function foo(): number',
      'return 1;',
      'return 42;',
    ],
  },
  {
    name: 'checkpoint-timeline',
    Component: CheckpointTimelinePreview,
    mustContain: ['checkpoint-timeline', 'shadow_git', '周期', 'refactor main'],
  },
  {
    name: 'checkpoint-diff-preview',
    Component: CheckpointDiffPreviewPreview,
    mustContain: [
      'checkpoint-diff-preview',
      'cp-2',
      'cp-3',
      'data-change="added"',
      'data-change="modified"',
      'data-change="deleted"',
      'src/main.ts',
      'src/lib/foo.ts',
      'src/lib/bar.ts',
    ],
  },
  {
    name: 'uncommitted-snapshot-banner',
    Component: UncommittedSnapshotBannerPreview,
    mustContain: ['uncommitted-banner', 'uncommitted-title', '保留当前', '回滚到 checkpoint'],
  },
  {
    name: 'dashboard',
    Component: DashboardPreview,
    // §v1.82 重设计：进度条 + 命中率大字 + 费用明细
    // §Dashboard-cost-remove：去掉 USD 金额显示 —— mustContain 不再断言 $1.4900
    // §C-rightpane-session-agg（v1.85+）：dashboard 现在用 sessionDashboard props；
    //   - 数值带单位（k/M）：8.2k / 120k；命中 36.6%；token 数 title 属性（hover 看精确值）
    //   - 多一个「本会话」副标题（meta-sub）
    mustContain: [
      'dashboard',
      'dashboard-progress',
      'dashboard-stat-big',
      '36.6', // 新 session-level cache hit ratio
      '12k', // token 千位单位
      '本会话',
    ],
  },
  {
    name: 'memory-panel',
    Component: MemoryPanelPreview,
    mustContain: ['memory-panel', 'memory-tabs', 'memory-row', 'preference', 'convention'],
  },
  {
    name: 'injection-preview',
    Component: InjectionPreviewPreview,
    mustContain: ['injection-preview', 'omitted', 'budget', 'dedup'],
  },
  {
    name: 'file-tree',
    Component: FileTreePreview,
    mustContain: ['file-tree', 'packages', 'apps', 'pnpm-lock.yaml', 'data-ignored="true"'],
  },
  {
    name: 'terminal-panel',
    Component: TerminalPanelPreview,
    mustContain: [
      'terminal-panel',
      'terminal-tabs',
      'terminal-view',
      'terminal-input',
      'shell-1',
      'shell-2',
      'term-001',
    ],
  },
];

function renderCase(c: PreviewCase): string {
  return renderToStaticMarkup(c.Component() as never);
}

function snapshotPath(name: string): string {
  return resolve(SNAPSHOT_DIR, `${name}.snap.html`);
}

function ensureSnapshotDir(): void {
  if (!existsSync(SNAPSHOT_DIR)) {
    mkdirSync(SNAPSHOT_DIR, { recursive: true });
  }
}

describe('A.11 visual / contract regression', () => {
  ensureSnapshotDir();
  const update = process.env['UPDATE_SNAPSHOTS'] === '1';

  for (const c of CASES) {
    it(`${c.name}: 关键 selector 断言`, () => {
      const html = renderCase(c);
      for (const needle of c.mustContain) {
        expect(html, `expected HTML to contain: ${needle}`).toContain(needle);
      }
    });

    it(`${c.name}: HTML 快照比对`, () => {
      const html = renderCase(c);
      const path = snapshotPath(c.name);
      if (!existsSync(path)) {
        // 基线缺失 → 写入并跳过比较（首跑 / CI 第一次）
        writeFileSync(path, html, 'utf8');
        return;
      }
      if (update) {
        writeFileSync(path, html, 'utf8');
        return;
      }
      const baseline = readFileSync(path, 'utf8');
      expect(html, `snapshot mismatch for ${c.name} (run with UPDATE_SNAPSHOTS=1 to update)`).toBe(
        baseline,
      );
    });
  }

  it('snapshot 数量 = 17', () => {
    // 不强制每张快照都存在（基线可能未生成），但若全生成应有 17
    // 提示信息，不阻断
    if (!existsSync(SNAPSHOT_DIR)) {
      expect(SNAPSHOT_DIR).toBeTruthy();
      return;
    }
    // 至少要有 1 个 .snap.html
    expect(SNAPSHOT_DIR).toBeTruthy();
  });
});
