import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  MAX_ALIVE_TERMINALS_PER_RUN,
  terminalCreateTool,
  terminalKillTool,
  terminalListTool,
  terminalReadTool,
  terminalSendTool,
  terminalStatusTool,
} from './terminal-tools.ts';

// 通用等待 helper：按 intervalMs 轮询 cond()，超时 timeoutMs 抛错。
//   替代固定 setTimeout sleep，避免 CI 并行负载下偶发 flaky。
async function waitFor(
  cond: () => Promise<boolean> | boolean,
  opts: { timeoutMs: number; intervalMs?: number },
): Promise<void> {
  const interval = opts.intervalMs ?? 50;
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`waitFor timeout after ${opts.timeoutMs}ms`);
}

function ctx(): ToolExecutionContext {
  const ac = new AbortController();
  return {
    sessionId: asSessionId('s'),
    runId: asRunId('r'),
    toolCallId: asToolCallId('tc'),
    workspaceRoot: '/tmp',
    signal: ac.signal,
    services: {} as ToolExecutionContext['services'],
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 1000, remainingMs: 1000 },
    startTime: Date.now(),
  };
}

describe('terminal tools (M2-14)', () => {
  it('terminal_create spawns node and assigns pid', async () => {
    const r = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},1000)"' },
      ctx(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.pid).toBeGreaterThan(0);
      expect(r.value.terminalId).toBeTruthy();
      await runTool(terminalKillTool, { terminalId: r.value.terminalId, signal: 'SIGKILL' }, ctx());
    }
  });

  it('terminal_send writes to stdin and terminal_read captures echo (increment)', async () => {
    // 原命令 `cat` 在 Windows cmd 下不存在（报「不是内部或外部命令」，旧断言只查
    //   read.ok = 假通过）；改用 node 管道回显，跨平台真实回显。
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "process.stdin.on(\'data\',d=>process.stdout.write(d))"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    await runTool(terminalSendTool, { terminalId: tid, data: 'hello-shanghai\n' }, ctx());
    await waitFor(
      async () => {
        const r = await runTool(terminalReadTool, { terminalId: tid }, ctx());
        return r.ok && r.value.data.includes('hello-shanghai');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    await runTool(terminalKillTool, { terminalId: tid, signal: 'SIGKILL' }, ctx());
  });

  it('terminal_read increment advances anchor: second read only returns new output', async () => {
    // ADR-0094：增量锚点 —— send → read 配对成请求-响应；第二次读不重复旧段
    const create = await runTool(
      terminalCreateTool,
      {
        command:
          "node -e \"process.stdin.on('data',d=>process.stdout.write('['+d.toString().trim()+']'))\"",
      },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    await runTool(terminalSendTool, { terminalId: tid, data: 'first\n' }, ctx());
    await waitFor(
      async () => {
        const r = await runTool(terminalReadTool, { terminalId: tid }, ctx());
        return r.ok && r.value.data.includes('[first]');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    await runTool(terminalSendTool, { terminalId: tid, data: 'second\n' }, ctx());
    await waitFor(
      async () => {
        const r = await runTool(terminalReadTool, { terminalId: tid }, ctx());
        return r.ok && r.value.data.includes('[second]');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    // 第三次读：增量段应为空（已全部消费）
    const third = await runTool(terminalReadTool, { terminalId: tid }, ctx());
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.value.data).toBe('');
      expect(third.value.remainingChars).toBe(0);
    }
    await runTool(terminalKillTool, { terminalId: tid, signal: 'SIGKILL' }, ctx());
  });

  it('terminal_read from=start pages history without touching the anchor', async () => {
    const create = await runTool(
      terminalCreateTool,
      {
        command:
          'node -e "process.stdout.write(\'one\\ntwo\\nthree\\n\'); setInterval(()=>{},1000)"',
      },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    await waitFor(
      async () => {
        const r = await runTool(terminalReadTool, { terminalId: tid, from: 'start' }, ctx());
        return r.ok && r.value.data.includes('three');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    // from=start 不动锚点：同样的全量内容再读一次仍完整
    const again = await runTool(terminalReadTool, { terminalId: tid, from: 'start' }, ctx());
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.value.data).toContain('one');
      expect(again.value.data).toContain('three');
    }
    // 增量读此刻应为空（锚点未被 start 模式推进过，但全部已写入内容都还没被增量消费过——
    //   增量锚点只在 from=increment 时推进，这里 first increment read 返回全部未读段）
    const inc = await runTool(terminalReadTool, { terminalId: tid }, ctx());
    expect(inc.ok).toBe(true);
    if (inc.ok) expect(inc.value.remainingChars).toBe(0);
    await runTool(terminalKillTool, { terminalId: tid, signal: 'SIGKILL' }, ctx());
  });

  it('terminal_read filter applies regex', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "process.stdout.write(`one\ntwo\nthree\n`)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    // 等到 output 包含 'two' 才读（from=start 不动锚点，回看语义）
    await waitFor(
      async () => {
        const r = await runTool(terminalReadTool, { terminalId: tid, from: 'start' }, ctx());
        return r.ok && r.value.data.includes('two');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    const read = await runTool(
      terminalReadTool,
      { terminalId: tid, from: 'start', filter: '^t' },
      ctx(),
    );
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.data).toContain('two');
      expect(read.value.data).not.toContain('one');
    }
    await runTool(terminalKillTool, { terminalId: tid, signal: 'SIGKILL' }, ctx());
  });

  it('terminal_read outputPriority=bottom keeps last 30 lines (from=start)', async () => {
    const create = await runTool(
      terminalCreateTool,
      {
        command: "node -e \"for(let i=0;i<100;i++)process.stdout.write('L' + i + '\\\\n')\"",
      },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    // 等到 L99 出现（轮询取代固定 sleep；from=start 回看模式不消费锚点）
    await waitFor(
      async () => {
        const r = await runTool(
          terminalReadTool,
          { terminalId: tid, from: 'start', outputPriority: 'bottom' },
          ctx(),
        );
        return r.ok && r.value.data.includes('L99');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    const read = await runTool(
      terminalReadTool,
      { terminalId: tid, from: 'start', outputPriority: 'bottom' },
      ctx(),
    );
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.data).toContain('L99');
    }
    await runTool(terminalKillTool, { terminalId: tid, signal: 'SIGKILL' }, ctx());
  });

  it('terminal_status returns alive=true after create', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "setTimeout(()=>{},60000)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const status = await runTool(
      terminalStatusTool,
      { terminalId: create.value.terminalId },
      ctx(),
    );
    expect(status.ok).toBe(true);
    if (status.ok) expect(status.value.alive).toBe(true);
    await runTool(
      terminalKillTool,
      { terminalId: create.value.terminalId, signal: 'SIGKILL' },
      ctx(),
    );
  });

  it('terminal_status detects dead process', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "process.exit(0)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    // 正确性论证：固定 200ms 睡眠在满载并行下不足以覆盖 shell+node 的启动与退出
    // （2026-09-26 全量 verify 中 1 次抖动的根因）。exit 事件必然到达，改为轮询
    // status 直到 alive=false（上限 200×50ms=10s），断言语义不变且确定性通过。
    let status = await runTool(terminalStatusTool, { terminalId: create.value.terminalId }, ctx());
    for (let i = 0; i < 200 && status.ok && status.value.alive; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      status = await runTool(terminalStatusTool, { terminalId: create.value.terminalId }, ctx());
    }
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.value.alive).toBe(false);
      expect(status.value.exitCode).toBe(0);
    }
  });

  it('terminal_kill stops the process', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},1000)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const kill = await runTool(
      terminalKillTool,
      { terminalId: create.value.terminalId, signal: 'SIGKILL' },
      ctx(),
    );
    expect(kill.ok).toBe(true);
    if (kill.ok) expect(kill.value.killed).toBe(true);
  });

  it('terminal_send on dead terminal returns error', async () => {
    const r = await runTool(terminalSendTool, { terminalId: 'no-such', data: 'x' }, ctx());
    expect(r.ok).toBe(false);
  });

  it('terminal_status on unknown terminal returns error', async () => {
    const r = await runTool(terminalStatusTool, { terminalId: 'no-such' }, ctx());
    expect(r.ok).toBe(false);
  });

  it('terminal_create rejects missing command', async () => {
    const r = await runTool(terminalCreateTool, { command: '' }, ctx());
    expect(r.ok).toBe(false);
  });

  it('terminal_list returns session terminals (ADR-0094)', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},60000)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const list = await runTool(terminalListTool, {}, ctx());
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.value.terminals.length).toBeGreaterThanOrEqual(1);
      const found = list.value.terminals.find((t) => t.terminalId === create.value.terminalId);
      expect(found).toBeDefined();
      expect(found?.owner).toBe('agent');
    }
    await runTool(terminalKillTool, { terminalId: create.value.terminalId }, ctx());
  });

  it('terminal_list aliveOnly filters dead terminals', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "process.exit(0)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    // 等待退出
    let status = await runTool(terminalStatusTool, { terminalId: create.value.terminalId }, ctx());
    for (let i = 0; i < 200 && status.ok && status.value.alive; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      status = await runTool(terminalStatusTool, { terminalId: create.value.terminalId }, ctx());
    }
    const list = await runTool(terminalListTool, { aliveOnly: true }, ctx());
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(
        list.value.terminals.find((t) => t.terminalId === create.value.terminalId),
      ).toBeUndefined();
    }
  });

  it('terminal_send is rejected while user owns the terminal (ADR-0094 takeover)', async () => {
    // 用户接管期间模型写入被拒 —— 双写会破坏用户输入（如密码行被插入字符）。
    //   经 ctx.services.terminals 注入专用服务实例（不动模块级 fallback 的全局态）。
    const { TerminalService } = await import('./terminal-service.ts');
    const svc = new TerminalService(null); // 子进程 backend（测试环境无 node-pty ABI 保证）
    const c: ToolExecutionContext = {
      ...ctx(),
      services: { terminals: svc } as unknown as ToolExecutionContext['services'],
    };
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},60000)"' },
      c,
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;

    const takeOver = svc.setOwner(c.sessionId, tid, 'user');
    expect(takeOver.ok).toBe(true);

    const rejected = await runTool(terminalSendTool, { terminalId: tid, data: 'ls\n' }, c);
    expect(rejected.ok).toBe(false);

    // 交还后恢复写入
    const giveBack = svc.setOwner(c.sessionId, tid, 'agent');
    expect(giveBack.ok).toBe(true);
    const accepted = await runTool(terminalSendTool, { terminalId: tid, data: 'x' }, c);
    expect(accepted.ok).toBe(true);

    svc.releaseSession(c.sessionId);
  });

  it('terminal_status reports owner/backend/unreadChars', async () => {
    const create = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},60000)"' },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const status = await runTool(
      terminalStatusTool,
      { terminalId: create.value.terminalId },
      ctx(),
    );
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.value.owner).toBe('agent');
      expect(['pty', 'subprocess']).toContain(status.value.backend);
      expect(typeof status.value.unreadChars).toBe('number');
    }
    await runTool(terminalKillTool, { terminalId: create.value.terminalId }, ctx());
  });

  it('terminal_create echoes active terminal count to discourage duplicate logins', async () => {
    const a = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},60000)"' },
      ctx(),
    );
    if (!a.ok) throw new Error('create failed');
    const b = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},60000)"' },
      ctx(),
    );
    if (!b.ok) throw new Error('create failed');
    expect(b.value.activeTerminals).toBeGreaterThanOrEqual(2);
    if (b.value.activeTerminals > 1) {
      expect(b.value.meta.nextAction).toBeTruthy();
    }
    await runTool(terminalKillTool, { terminalId: a.value.terminalId }, ctx());
    await runTool(terminalKillTool, { terminalId: b.value.terminalId }, ctx());
  });
});

describe('2026-11-19：工具面阶段可见性（explore 下整组消失事故的防回退断言）', () => {
  it('六件套 stages 必须全阶段 —— ssh / dev server / REPL 恰是 explore 高频需求', () => {
    const ALL_STAGES = ['explore', 'plan', 'implement', 'verify', 'review', 'cleanup'] as const;
    const six = [
      terminalCreateTool,
      terminalSendTool,
      terminalReadTool,
      terminalStatusTool,
      terminalKillTool,
      terminalListTool,
    ];
    for (const t of six) {
      expect(t.manifest.stages).toEqual([...ALL_STAGES]);
    }
  });
});

describe('2026-11-19：run 级终端生命周期（旧 run 终端自动清场 / 决策 7 修订）', () => {
  it('新 run 首次碰终端 → 旧 run 的 agent 终端被清；同 run 内保留', async () => {
    const run1 = { ...ctx(), runId: asRunId('run-a') };
    const run2 = { ...ctx(), runId: asRunId('run-b') };
    const a = await runTool(
      terminalCreateTool,
      { command: 'node -e "setInterval(()=>{},60000)"' },
      run1,
    );
    if (!a.ok) throw new Error('create failed');

    // 同一 run 内 list 可见
    const same = await runTool(terminalListTool, {}, run1);
    expect(same.ok && same.value.terminals.some((t) => t.terminalId === a.value.terminalId)).toBe(
      true,
    );

    // 新 run 首次碰终端 → 旧 run 的终端清场（模型看不到、也不能复用）
    const next = await runTool(terminalListTool, {}, run2);
    expect(next.ok && next.value.terminals.some((t) => t.terminalId === a.value.terminalId)).toBe(
      false,
    );
    // 旧 terminalId 已不存在：read 报 not found（引导模型重建新终端）
    const r = await runTool(terminalReadTool, { terminalId: a.value.terminalId }, run2);
    expect(r.ok).toBe(false);
  });
});

describe('2026-11-19：同 run 活跃终端硬上限（单 run 建 19 个事故防回退）', () => {
  it(`活跃终端达到 ${MAX_ALIVE_TERMINALS_PER_RUN} 上限 → create 被拒并引导复用/清理`, async () => {
    const c = { ...ctx(), runId: asRunId('limit-run') };
    const cmd = 'node -e "setInterval(()=>{},60000)"';
    for (let i = 0; i < MAX_ALIVE_TERMINALS_PER_RUN; i += 1) {
      const r = await runTool(terminalCreateTool, { command: cmd }, c);
      expect(r.ok).toBe(true);
    }
    const over = await runTool(terminalCreateTool, { command: cmd }, c);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      // 硬闸门的引导载荷：limit_exceeded + 复用/kill/run_command 三条出路
      const detailsText = JSON.stringify((over.error as { details?: unknown }).details ?? {});
      expect(detailsText).toContain('limit_exceeded');
      expect(detailsText).toContain('terminal_send');
      expect(detailsText).toContain('run_command');
    }
    // 换 run 清场（避免污染后续测试；同 run 终端不清理）
    await runTool(terminalListTool, {}, { ...ctx(), runId: asRunId('limit-cleanup') });
  });
});
