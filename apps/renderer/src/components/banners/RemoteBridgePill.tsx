// §remote-resident — 顶栏「飞书未连接」常驻提示。
//
//   背景：打包版没有可见控制台，桥未装配时只在 <dataDir>/remote.log 留一行，
//   用户看到的是「飞书不回消息 / 托盘没了 / 关窗直接退出」三个孤立现象。
//   这里把主进程的装配原因（status.issue）搬到主界面常驻显示。
//
//   设计约束（与 channel-status.tsx 同型）：
//     1) 纯展示：数据来自 shanhai.remoteSettings.status，组件自己轮询；
//     2) status.issue 为空（未启用 / 已装配）时不渲染，不打扰没配远程的用户；
//     3) 任何 invoke 失败静默 —— 提示组件本身不能成为新的故障源；
//     4) 取数（RemoteBridgePill）与展示（RemoteBridgeBadge）拆开 —— renderer 测试
//        环境是 node，没有 jsdom 定时器，展示层才能被静态渲染覆盖。

import type { RemoteStatusView } from '@shanhai/contracts';
import { type ReactNode, useEffect, useState } from 'react';
import { createWindowBridge } from '../../ipc/bridge.ts';

const CH_STATUS = 'shanhai.remoteSettings.status' as const;
/** 与设置页轮询同量级：状态变化是「小时级」事件，不需要更密。 */
const POLL_MS = 30_000;

/**
 * 从 status 视图推导提示文案：null = 不渲染。
 *   issue 只在「配置已启用但桥未装配」时由主进程填写；未启用 / 已装配都是 null，
 *   因此这个函数同时承担「不打扰没配远程的用户」的判定。
 */
export function remoteBridgeIssueOf(status: RemoteStatusView | null | undefined): string | null {
  const issue = status?.issue;
  return typeof issue === 'string' && issue.length > 0 ? issue : null;
}

/** 纯展示层：issue 为空不渲染；有值时 pill 的 title 带完整原因。 */
export function RemoteBridgeBadge({ issue }: { issue: string | null }): ReactNode | null {
  if (issue === null) return null;
  return (
    <span
      className="remote-bridge-pill"
      role="status"
      aria-live="polite"
      title={`飞书远程未启动：${issue}`}
      data-issue={issue}
      data-testid="zh-remote-bridge-pill"
    >
      飞书未连接
    </span>
  );
}

export function RemoteBridgePill(): ReactNode | null {
  const [issue, setIssue] = useState<string | null>(null);

  useEffect(() => {
    const api = createWindowBridge();
    if (!api) return undefined;
    let alive = true;
    const tick = async (): Promise<void> => {
      try {
        const env = await api.invoke(CH_STATUS, {}, '');
        if (!alive) return;
        setIssue(env.ok ? remoteBridgeIssueOf(env.result as RemoteStatusView | null) : null);
      } catch {
        // 状态查询失败不打扰用户（与设置页同策略）
      }
    };
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  return <RemoteBridgeBadge issue={issue} />;
}
