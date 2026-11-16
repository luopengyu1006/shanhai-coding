// §remote-resident — 顶栏「飞书未连接」提示单测。
//
//   覆盖：
//     1) remoteBridgeIssueOf：issue 缺失 / 空串 / 有值 → null / null / 原文
//     2) RemoteBridgeBadge(issue=null) → 不渲染（不打扰没配远程的用户）
//     3) RemoteBridgeBadge(issue) → testid + data-issue + title 带完整原因
//     4) RemoteBridgePill 在没有 window.shanhai 的 node 环境 → 不渲染（effect 不执行）
//
//   测试技巧：renderer 测试环境是 node（无 jsdom / 定时器），所以取数层
//   （RemoteBridgePill 的 useEffect 轮询）不做运行期断言，展示层用静态渲染覆盖。

import type { RemoteStatusView } from '@shanhai/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RemoteBridgeBadge, RemoteBridgePill, remoteBridgeIssueOf } from './RemoteBridgePill.tsx';

const BASE: RemoteStatusView = {
  attached: false,
  running: false,
  connected: false,
  lastError: null,
  allowedUsers: 0,
  projects: 0,
  boundSessions: 0,
  pending: 0,
  issue: null,
};

describe('remoteBridgeIssueOf', () => {
  it('1) status 缺省 / issue=null / issue 空串 → null（不提示）', () => {
    expect(remoteBridgeIssueOf(null)).toBeNull();
    expect(remoteBridgeIssueOf(undefined)).toBeNull();
    expect(remoteBridgeIssueOf(BASE)).toBeNull();
    expect(remoteBridgeIssueOf({ ...BASE, issue: '' })).toBeNull();
  });

  it('2) 有 issue → 原样返回（主进程的装配原因不能被吞）', () => {
    const issue = '未找到 remote.json';
    expect(remoteBridgeIssueOf({ ...BASE, issue })).toBe(issue);
  });
});

describe('RemoteBridgeBadge', () => {
  it('3) issue=null → 不渲染', () => {
    expect(renderToStaticMarkup(<RemoteBridgeBadge issue={null} />)).toBe('');
  });

  it('4) 有 issue → pill + data-issue + title 带原因', () => {
    const issue = '未找到 remote.json';
    const html = renderToStaticMarkup(<RemoteBridgeBadge issue={issue} />);
    expect(html).toContain('data-testid="zh-remote-bridge-pill"');
    expect(html).toContain('飞书未连接');
    expect(html).toContain(`data-issue="${issue}"`);
    expect(html).toContain(`title="飞书远程未启动：${issue}"`);
    expect(html).toContain('role="status"');
  });
});

describe('RemoteBridgePill', () => {
  it('5) node 环境没有 window.shanhai → 不渲染（取数层静默降级）', () => {
    expect(renderToStaticMarkup(<RemoteBridgePill />)).toBe('');
  });
});
