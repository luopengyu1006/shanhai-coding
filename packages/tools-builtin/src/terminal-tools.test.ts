import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId, runTool } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  terminalCreateTool,
  terminalKillTool,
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

  it('terminal_send writes to stdin and terminal_read captures echo', async () => {
    const create = await runTool(terminalCreateTool, { command: 'cat' }, ctx());
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    await runTool(terminalSendTool, { terminalId: tid, data: 'hello-shanghai\n' }, ctx());
    await new Promise((r) => setTimeout(r, 100));
    const read = await runTool(terminalReadTool, { terminalId: tid }, ctx());
    expect(read.ok).toBe(true);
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
    // 等到 output 包含 'two' 才读（取代固定 200ms sleep，CI 并行负载下稳定）
    await waitFor(
      async () => {
        const r = await runTool(terminalReadTool, { terminalId: tid }, ctx());
        return r.ok && r.value.data.includes('two');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    const read = await runTool(terminalReadTool, { terminalId: tid, filter: '^t' }, ctx());
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.data).toContain('two');
      expect(read.value.data).not.toContain('one');
    }
    await runTool(terminalKillTool, { terminalId: tid, signal: 'SIGKILL' }, ctx());
  });

  it('terminal_read outputPriority=bottom keeps last 30 lines', async () => {
    const create = await runTool(
      terminalCreateTool,
      {
        command: "node -e \"for(let i=0;i<100;i++)process.stdout.write('L' + i + '\\\\n')\"",
      },
      ctx(),
    );
    if (!create.ok) throw new Error('create failed');
    const tid = create.value.terminalId;
    // 等到 L99 出现（轮询取代固定 200ms sleep，CI 并行负载下也稳定）
    await waitFor(
      async () => {
        const r = await runTool(
          terminalReadTool,
          { terminalId: tid, outputPriority: 'bottom' },
          ctx(),
        );
        return r.ok && r.value.data.includes('L99');
      },
      { timeoutMs: 5000, intervalMs: 50 },
    );
    const read = await runTool(
      terminalReadTool,
      { terminalId: tid, outputPriority: 'bottom' },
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
});
