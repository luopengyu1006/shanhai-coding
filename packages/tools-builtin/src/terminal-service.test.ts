// ADR-0094：TerminalService 单测 —— 流式 ANSI 清洗（跨 chunk）、增量锚点、
//   接管仲裁、releaseSession 回收。spawn 类用例走子进程 backend（new TerminalService(null)），
//   保证不依赖 node-pty ABI（CI / 本地无原生模块时全绿；PTY backend 由真机验收）。

import { asSessionId, type SessionId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { AnsiStreamFilter, TerminalService } from './terminal-service.ts';

const SID = asSessionId('terminal-service-test');

async function waitFor(cond: () => boolean, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timeout after ${timeoutMs}ms`);
}

describe('AnsiStreamFilter (streaming, cross-chunk safe)', () => {
  it('strips sequences fully contained in one chunk', () => {
    const f = new AnsiStreamFilter();
    expect(f.push('\u001b[31mred\u001b[0m')).toBe('red');
  });

  it('handles CSI sequence split across chunks', () => {
    const f = new AnsiStreamFilter();
    const a = f.push('x\u001b[3');
    const b = f.push('1mred');
    expect(a).toBe('x');
    expect(b).toBe('red');
  });

  it('handles ESC alone at chunk tail', () => {
    const f = new AnsiStreamFilter();
    expect(f.push('ab\u001b')).toBe('ab');
    expect(f.push('[Kcd')).toBe('cd');
  });

  it('handles CR at chunk tail followed by LF', () => {
    const f = new AnsiStreamFilter();
    expect(f.push('a\r')).toBe('a');
    expect(f.push('\nb')).toBe('\nb');
  });

  it('drops lone CR, keeps LF', () => {
    const f = new AnsiStreamFilter();
    expect(f.push('a\rb\nc')).toBe('ab\nc');
  });
});

describe('TerminalService (subprocess backend)', () => {
  it('create returns session-scoped info with backend kind', () => {
    const svc = new TerminalService(null);
    expect(svc.backendKind()).toBe('subprocess');
    const r = svc.create({ sessionId: SID, command: 'node -e "setInterval(()=>{},60000)"' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.terminalId).toBeTruthy();
      expect(r.value.owner).toBe('agent');
      expect(r.value.alive).toBe(true);
      expect((r.value.pid ?? 0) > 0).toBe(true);
    }
    svc.releaseSession(SID);
  });

  it('list is session-isolated', () => {
    const svc = new TerminalService(null);
    const sidA = asSessionId('iso-a') as SessionId;
    const sidB = asSessionId('iso-b') as SessionId;
    const a = svc.create({ sessionId: sidA, command: 'node -e "setInterval(()=>{},60000)"' });
    expect(a.ok).toBe(true);
    expect(svc.list(sidA).length).toBe(1);
    expect(svc.list(sidB).length).toBe(0);
    svc.releaseSession(sidA);
    expect(svc.list(sidA).length).toBe(0);
  });

  it('read increment advances anchor; from=start rewinds without consuming', async () => {
    const svc = new TerminalService(null);
    const r = svc.create({
      sessionId: SID,
      command: 'node -e "process.stdout.write(\u0027hello\n\u0027)"',
    });
    if (!r.ok) throw new Error('create failed');
    const tid = r.value.terminalId;
    // 先用 from=start 轮询等输出到达（不消费锚点），再单独验证增量语义
    await waitFor(() => {
      const probe = svc.read(SID, tid, { from: 'start' });
      return probe.ok && probe.value.data.includes('hello');
    });
    // 增量消费：锚点尚未推进 → 返回全部未读段并推进锚点
    const inc = svc.read(SID, tid);
    expect(inc.ok && inc.value.data).toContain('hello');
    expect(inc.ok && inc.value.remainingChars).toBe(0);
    // from=start 回看仍完整（不动锚点）
    const start = svc.read(SID, tid, { from: 'start' });
    expect(start.ok && start.value.data).toContain('hello');
    // 增量段此刻为空（锚点只在 increment 推进；start 不动它）
    const inc2 = svc.read(SID, tid);
    expect(inc2.ok && inc2.value.data).toBe('');
    svc.releaseSession(SID);
  });

  it('send is rejected (accepted=false) while owner=user', () => {
    const svc = new TerminalService(null);
    const r = svc.create({ sessionId: SID, command: 'node -e "setInterval(()=>{},60000)"' });
    if (!r.ok) throw new Error('create failed');
    const tid = r.value.terminalId;
    const take = svc.setOwner(SID, tid, 'user');
    expect(take.ok && take.value.owner).toBe('user');
    const rejected = svc.send(SID, tid, 'ls\n');
    expect(rejected.ok && rejected.value.accepted).toBe(false);
    expect(rejected.ok && (rejected.value as { reason?: string }).reason).toBe('user_controlled');
    // 交还恢复
    svc.setOwner(SID, tid, 'agent');
    const accepted = svc.send(SID, tid, 'x');
    expect(accepted.ok && accepted.value.accepted).toBe(true);
    svc.releaseSession(SID);
  });

  it('onOutput fans out raw chunks (with ANSI) and onState fires on exit', async () => {
    const svc = new TerminalService(null);
    const states: string[] = [];
    const offState = svc.onState((e) => states.push(e.terminal.owner));

    const r = svc.create({
      sessionId: SID,
      command: 'node -e "process.stdout.write(\u0027ok\n\u0027); process.exit(0)"',
    });
    if (!r.ok) throw new Error('create failed');
    const tid = r.value.terminalId;
    const received: string[] = [];
    const off = svc.onOutput((e) => {
      if (e.terminalId === tid) received.push(e.data);
    });
    await waitFor(() => {
      const st = svc.status(SID, tid);
      return st.ok && st.value.alive === false;
    });
    expect(received.join('')).toContain('ok');
    expect(states.length).toBeGreaterThan(0);
    off();
    offState();
    svc.releaseSession(SID);
  });

  it('snapshot returns tail of cleaned buffer on a line boundary', async () => {
    const svc = new TerminalService(null);
    const r = svc.create({
      sessionId: SID,
      command: 'node -e "process.stdout.write(\'a\\nbc\\n\')"',
    });
    if (!r.ok) throw new Error('create failed');
    const tid = r.value.terminalId;
    await waitFor(() => {
      const snap = svc.snapshot(SID, tid);
      return snap.ok && snap.value.data.includes('bc');
    });
    const tiny = svc.snapshot(SID, tid, 2);
    // 尾部 2 字符按行边界对齐：'bc\n' 的开头落在 'b' 之前的 \n → 返回 'bc'
    expect(tiny.ok && tiny.value.data).toBe('bc');
    svc.releaseSession(SID);
  });

  it('releaseSession kills alive terminals', async () => {
    const svc = new TerminalService(null);
    const r = svc.create({ sessionId: SID, command: 'node -e "setInterval(()=>{},60000)"' });
    if (!r.ok) throw new Error('create failed');
    const tid = r.value.terminalId;
    svc.releaseSession(SID);
    await waitFor(() => {
      const before = svc.status(SID, tid);
      return !before.ok;
    });
    // registry 已清：status 直接 not found
    const st = svc.status(SID, tid);
    expect(st.ok).toBe(false);
  });

  it('snapshot 保留原始 ANSI 序列（放大浮层历史排版修复）', async () => {
    const svc = new TerminalService(null);
    const r = svc.create({
      sessionId: SID,
      command: 'node -e "process.stdout.write(\'\\x1b[31mred\\x1b[0m\\nplain\\n\')"',
    });
    if (!r.ok) throw new Error('create failed');
    const tid = r.value.terminalId;
    await waitFor(() => {
      const snap = svc.snapshot(SID, tid);
      return snap.ok && snap.value.data.includes('plain');
    });
    // 清洗 buffer 会剥掉 ANSI；snapshot 现在返回 raw —— 颜色序列必须保留，
    //   xterm 重建后排版才正确（否则历史只剩裸文本叠行）。
    const snap = svc.snapshot(SID, tid);
    expect(snap.ok && snap.value.data).toContain('\x1b[31m');
    expect(snap.ok && snap.value.data).toContain('red');
    expect(snap.ok && snap.value.data).toContain('\x1b[0m');
    svc.releaseSession(SID);
  });

  it('releaseRun 清旧 run 的 agent 终端，保留同 run 与 owner=user 终端（run 级生命周期）', () => {
    const svc = new TerminalService(null);
    const cmd = 'node -e "setInterval(()=>{},60000)"';
    const a = svc.create({ sessionId: SID, command: cmd, runId: 'run-1' });
    const b = svc.create({ sessionId: SID, command: cmd, runId: 'run-1' });
    const c = svc.create({ sessionId: SID, command: cmd, runId: 'run-2' });
    if (!a.ok || !b.ok || !c.ok) throw new Error('create failed');
    // b 被用户接管：即便属于旧 run，也不该被清场误杀（用户责任物）
    svc.setOwner(SID, b.value.terminalId, 'user');

    // run-2 视角清场
    svc.releaseRun(SID, 'run-2');
    const ids = svc.list(SID).map((t) => t.terminalId);
    expect(ids).not.toContain(a.value.terminalId); // 旧 run + agent → 清掉
    expect(ids).toContain(b.value.terminalId); // 旧 run + owner=user → 保留
    expect(ids).toContain(c.value.terminalId); // 同 run → 不动
    // a 已从 registry 删除（read/send 会 not found，引导模型重建）
    expect(svc.status(SID, a.value.terminalId).ok).toBe(false);

    svc.releaseSession(SID);
  });
});
